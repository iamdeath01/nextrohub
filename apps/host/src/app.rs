use crate::config::{self, Config, Installation, LaunchStrategy};
use crate::game::GameProcess;
use crate::media::{ffmpeg_executable, Media, StreamProfile};
use crate::relay;
use crate::rtc::{Envelope, IceServer, RtcSession};
use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{json, Value};
use std::io::Read;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use url::Url;
use webrtc::api::media_engine::{MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

const HOST_PROTOCOL_MAJOR: u32 = 1;
const PAIRING_EXCHANGE_URL: &str = "https://p2playr.com/host/pairing-codes/exchange";
const HOST_BUILD_ID: &str = match option_env!("P2PLAY_BUILD_ID") {
    Some(value) => value,
    None => "unknown",
};

fn host_build_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn protocol_mismatch_message(api_major: u64) -> Option<String> {
    (api_major != HOST_PROTOCOL_MAJOR as u64).then(|| format!(
        "Host protocol {} is incompatible with API protocol {api_major}. Update the host or service before starting a session.",
        HOST_PROTOCOL_MAJOR
    ))
}

#[derive(Parser)]
#[command(name = "P2PlayrHost", version, about = "P2Playr Windows host agent")]
struct Cli {
    #[command(subcommand)]
    command: CommandLine,
}

#[derive(Subcommand)]
enum CommandLine {
    /// Pair this PC with a machine created on the host dashboard.
    Connect {
        #[arg(long)]
        api: String,
        #[arg(long)]
        machine_id: String,
        #[arg(long)]
        token: String,
    },
    /// Approve a local executable for a rights-cleared game listing.
    AddGame {
        #[arg(long)]
        game_id: String,
        #[arg(long)]
        exe: PathBuf,
        #[arg(long)]
        title: Option<String>,
        /// Repeat for each local launcher argument, e.g. --launch-arg=--launch-product=valorant.
        #[arg(long = "launch-arg", action = clap::ArgAction::Append, allow_hyphen_values = true)]
        launch_args: Vec<String>,
        /// Optional game window process image for launchers that hand off to a separate process.
        #[arg(long)]
        window_process: Option<String>,
    },
    /// Start hosting until Ctrl+C or STOP HOSTING in the dashboard.
    Serve {
        /// Private shutdown channel used only by the native GUI supervisor.
        #[arg(long, hide = true)]
        supervised: bool,
    },
    /// Immediately make this host unavailable to new sessions.
    Off,
    /// Check local NVIDIA/FFmpeg prerequisites.
    Doctor,
    /// Test local game launch, game-window NVENC capture, and process-only audio.
    TestGame {
        #[arg(long)]
        exe: PathBuf,
        /// Repeat for each argument required by this game's launcher.
        #[arg(long = "launch-arg", action = clap::ArgAction::Append, allow_hyphen_values = true)]
        launch_args: Vec<String>,
        /// Optional game window process image for launchers that hand off to a separate process.
        #[arg(long)]
        window_process: Option<String>,
        /// Launch an owner-approved personal game with the signed-in Windows profile.
        #[arg(long, default_value_t = false)]
        trusted_profile: bool,
        /// Select the local stream mode to exercise (phone or pc).
        #[arg(long, default_value = "pc", value_parser = ["phone", "pc"])]
        stream_profile: String,
        /// Keep the actual game and encoders running for this many seconds.
        #[arg(long, default_value_t = 15, value_parser = clap::value_parser!(u64).range(5..=600))]
        duration_seconds: u64,
    },
    /// Show locally mapped installations (only on this PC).
    List,
    /// Exercise the real selected game's production WebRTC/input path in a loopback browser.
    TestStream {
        #[arg(long)]
        exe: PathBuf,
        #[arg(long = "launch-arg", action = clap::ArgAction::Append, allow_hyphen_values = true)]
        launch_args: Vec<String>,
        #[arg(long)]
        window_process: Option<String>,
        #[arg(long, default_value_t = false)]
        trusted_profile: bool,
        #[arg(long, default_value = "phone", value_parser = ["phone", "pc"])]
        stream_profile: String,
        #[arg(long, default_value_t = 8765)]
        port: u16,
        #[arg(long, default_value_t = 180, value_parser = clap::value_parser!(u64).range(30..=600))]
        seconds: u64,
        #[arg(long, default_value = "webrtc", value_parser = ["webrtc", "relay"])]
        transport: String,
    },
}

struct Active {
    id: String,
    game: GameProcess,
    rtc: Option<RtcSession>,
    relay: Option<tokio::task::JoinHandle<()>>,
    ice_servers: Vec<IceServer>,
    pending_ice: Vec<Value>,
}

struct PendingLaunch {
    id: String,
    cancel: Arc<AtomicBool>,
}

struct LaunchCompletion {
    id: String,
    title: String,
    ice_servers: Vec<IceServer>,
    result: Result<GameProcess>,
}

fn launch_slot_occupied(active: bool, pending: Option<&PendingLaunch>) -> bool {
    active || pending.is_some()
}

#[derive(Debug, PartialEq, Eq)]
enum LaunchCompletionDisposition {
    Activate,
    DropCancelled,
    IgnoreStale,
}

fn launch_completion_disposition(
    pending: Option<&PendingLaunch>,
    completion_id: &str,
) -> LaunchCompletionDisposition {
    let Some(pending) = pending.filter(|pending| pending.id == completion_id) else {
        return LaunchCompletionDisposition::IgnoreStale;
    };
    if pending.is_cancelled() {
        LaunchCompletionDisposition::DropCancelled
    } else {
        LaunchCompletionDisposition::Activate
    }
}

impl PendingLaunch {
    fn new(id: String) -> Self {
        Self {
            id,
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    fn request_cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }
}

pub async fn run() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        CommandLine::Connect {
            api,
            machine_id,
            token,
        } => connect(api, machine_id, token).await,
        CommandLine::AddGame {
            game_id,
            exe,
            title,
            launch_args,
            window_process,
        } => add_game(game_id, exe, title, launch_args, window_process)
            .await
            .map(|_| ()),
        CommandLine::Serve { supervised } => serve(supervised).await,
        CommandLine::Off => off().await,
        CommandLine::Doctor => doctor(),
        CommandLine::TestGame {
            exe,
            launch_args,
            window_process,
            trusted_profile,
            stream_profile,
            duration_seconds,
        } => {
            test_game_for(
                exe,
                launch_args,
                window_process,
                LaunchStrategy::default(),
                None,
                trusted_profile,
                stream_profile,
                duration_seconds,
            )
            .await
        }
        CommandLine::List => list(),
        CommandLine::TestStream {
            exe,
            launch_args,
            window_process,
            trusted_profile,
            stream_profile,
            port,
            seconds,
            transport,
        } => {
            let window_process = validate_window_process(window_process)?;
            crate::local_stream::run(
                exe,
                launch_args,
                window_process,
                trusted_profile,
                stream_profile,
                port,
                seconds,
                transport,
            )
            .await
        }
    }
}

fn api_url(api: &str, path: &str) -> Result<String> {
    let base = Url::parse(api).context("API must be an http:// or https:// URL")?;
    if !matches!(base.scheme(), "http" | "https")
        || base.query().is_some()
        || base.fragment().is_some()
    {
        bail!("API URL must be an http(s) base URL without query or fragment");
    }
    Ok(format!("{}{}", api.trim_end_matches('/'), path))
}

fn ws_url(config: &Config) -> Result<Url> {
    let mut url = Url::parse(&api_url(&config.api_url, "/ws/host")?)?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("Could not create WebSocket URL"))?;
    url.query_pairs_mut()
        .append_pair("machineId", &config.machine_id);
    Ok(url)
}

fn http_client() -> Result<Client> {
    Ok(Client::builder().timeout(Duration::from_secs(15)).build()?)
}

fn pairing_http_client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

pub(crate) async fn connect(api: String, machine_id: String, token: String) -> Result<()> {
    if machine_id.trim().is_empty() || token.trim().is_empty() {
        bail!("Machine ID and token are required");
    }
    let client = http_client()?;
    let hardware = hardware();
    let response = client
        .patch(api_url(&api, &format!("/host/machines/{machine_id}"))?)
        .bearer_auth(&token)
        .json(&json!({
            "gpu": hardware.gpu,
            "cpu": hardware.cpu,
            "ramGb": hardware.ram_gb,
            "hostBuildVersion": host_build_version(),
            "hostBuildId": HOST_BUILD_ID,
            "protocolMajor": HOST_PROTOCOL_MAJOR,
        }))
        .send()
        .await?
        .error_for_status()
        .context("Pairing failed. Check the machine ID, token, and API address.")?;
    let _: Value = response.json().await?;
    let prior = config::load().ok();
    let installations = prior
        .filter(|old| old.machine_id == machine_id)
        .map(|old| old.installations)
        .unwrap_or_default();
    config::save(&Config {
        api_url: api.trim_end_matches('/').into(),
        machine_id,
        agent_token: token,
        installations,
    })?;
    println!("PC paired. Use `P2PlayrHost add-game`, then `P2PlayrHost serve`.");
    Ok(())
}

/// Returns true for any URI dispatched through our registered protocol so
/// malformed links get a safe pairing error instead of being parsed as CLI.
pub(crate) fn is_pairing_uri_argument(argument: &str) -> bool {
    argument
        .get(.."p2playr:".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("p2playr:"))
}

pub(crate) async fn pair_from_uri(uri: &str) -> Result<()> {
    let code = parse_pairing_uri(uri)?;
    pair_from_code(&code).await
}

pub(crate) async fn pair_from_code(code: &str) -> Result<()> {
    validate_pairing_code(code)?;
    let response = pairing_http_client()?
        .post(PAIRING_EXCHANGE_URL)
        .json(&json!({ "code": code }))
        .send()
        .await
        .context("Could not contact P2Playr to connect this PC")?;
    let response = response.error_for_status().context(
        "This pairing link expired or was already used. Create a new link from the host dashboard.",
    )?;
    let payload: Value = response
        .json()
        .await
        .context("P2Playr returned an invalid pairing response")?;
    save_host_identity(&payload)?;
    println!("This PC is connected to your P2Playr account.");
    Ok(())
}

// Passwords and registration stay in the user's browser. Only this app receives
// the one-time device polling secret, then a DPAPI-protected host credential.
pub(crate) async fn sign_in_pc(open_browser: impl Fn(String) + Send) -> Result<String> {
    let client = pairing_http_client()?;
    let name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Gaming PC".into());
    let mut request = client.post("https://p2playr.com/host/signin/start").json(&json!({"name": name}));
    if let Ok(existing) = config::load() {
        request = client.post("https://p2playr.com/host/signin/start")
            .bearer_auth(&existing.agent_token).json(&json!({"name": name, "machineId": existing.machine_id}));
    }
    let started: Value = request.send().await?.error_for_status()?.json().await?;
    let poll_token = started.get("pollToken").and_then(Value::as_str).context("Invalid sign-in response")?;
    validate_pairing_code(poll_token)?;
    let browser_url = started.get("browserUrl").and_then(Value::as_str).context("Missing sign-in link")?;
    let parsed = Url::parse(browser_url)?;
    anyhow::ensure!(parsed.scheme() == "https" && parsed.host_str() == Some("p2playr.com") && parsed.path() == "/host/signin", "Invalid sign-in website");
    open_browser(browser_url.to_owned());
    let deadline = std::time::Instant::now() + Duration::from_secs(300);
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let response = match client.post("https://p2playr.com/host/signin/poll").json(&json!({"pollToken": poll_token})).send().await {
            Ok(response) => response,
            Err(_) => continue,
        };
        if response.status() == reqwest::StatusCode::ACCEPTED || response.status().is_server_error() || response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS { continue; }
        if !response.status().is_success() {
            let body: Value = response.json().await.unwrap_or_default();
            bail!("{}", body.get("error").and_then(Value::as_str).unwrap_or("Sign-in expired. Click Sign in and try again."));
        }
        let payload: Value = response.json().await?;
        save_host_identity(&payload)?;
        let account = payload.pointer("/account/email").and_then(Value::as_str).unwrap_or("your account");
        return Ok(format!("Connected to {account}. Choose a game to share and start hosting."));
    }
    bail!("Sign-in expired. Click Sign in to try again.")
}

fn save_host_identity(payload: &Value) -> Result<()> {
    let machine_id = payload
        .get("machineId")
        .and_then(Value::as_str)
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .context("P2Playr returned an invalid machine identity")?
        .to_owned();
    let token = payload
        .get("agentToken")
        .and_then(Value::as_str)
        .filter(|token| token.len() >= 32 && token.len() <= 512)
        .context("P2Playr returned an invalid host credential")?
        .to_owned();
    let api = payload
        .get("apiUrl")
        .and_then(Value::as_str)
        .context("P2Playr returned no API origin")?;
    let api = validate_pair_api_origin(api)?;
    let prior = config::load().ok();
    let installations = prior
        .filter(|old| old.machine_id == machine_id)
        .map(|old| old.installations)
        .unwrap_or_default();
    config::save(&Config {
        api_url: api,
        machine_id,
        agent_token: token,
        installations,
    })?;
    Ok(())
}

fn parse_pairing_uri(uri: &str) -> Result<String> {
    let parsed = Url::parse(uri).context("This P2Playr pairing link is invalid")?;
    if parsed.scheme() != "p2playr"
        || parsed.host_str() != Some("pair")
        || parsed.path() != ""
        || parsed.username() != ""
        || parsed.password().is_some()
        || parsed.port().is_some()
        || parsed.fragment().is_some()
    {
        bail!("This P2Playr pairing link is invalid");
    }
    let pairs: Vec<_> = parsed.query_pairs().collect();
    if pairs.len() != 1 || pairs[0].0 != "code" {
        bail!("This P2Playr pairing link is invalid");
    }
    let code = pairs[0].1.as_ref();
    validate_pairing_code(code).context("This P2Playr pairing link is invalid")?;
    Ok(code.to_owned())
}

fn validate_pairing_code(code: &str) -> Result<()> {
    if !(32..=256).contains(&code.len())
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        bail!("Pairing code is invalid");
    }
    Ok(())
}

fn validate_pair_api_origin(origin: &str) -> Result<String> {
    let parsed = Url::parse(origin).context("P2Playr returned an invalid API origin")?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        bail!("P2Playr returned an invalid API origin");
    }
    if parsed.scheme() == "https"
        && parsed
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("p2playr.com"))
        && parsed.port_or_known_default() == Some(443)
    {
        return Ok("https://p2playr.com".into());
    }
    #[cfg(debug_assertions)]
    if parsed.scheme() == "http"
        && parsed.port().is_some()
        && parsed.host().is_some_and(|host| {
            matches!(host, url::Host::Domain(name) if name.eq_ignore_ascii_case("localhost"))
                || matches!(host, url::Host::Ipv4(address) if address.is_loopback())
                || matches!(host, url::Host::Ipv6(address) if address.is_loopback())
        })
    {
        return Ok(parsed.origin().ascii_serialization());
    }
    bail!("P2Playr returned an unsupported API origin")
}

pub(crate) async fn add_game(
    game_id: String,
    exe: PathBuf,
    title: Option<String>,
    launch_args: Vec<String>,
    window_process: Option<String>,
) -> Result<String> {
    add_game_with_strategy(
        game_id,
        exe,
        title,
        launch_args,
        window_process,
        LaunchStrategy::default(),
        None,
    )
    .await
}

pub(crate) async fn add_game_with_strategy(
    game_id: String,
    exe: PathBuf,
    title: Option<String>,
    launch_args: Vec<String>,
    window_process: Option<String>,
    launch_strategy: LaunchStrategy,
    install_root: Option<PathBuf>,
) -> Result<String> {
    let executable = config::validate_executable(&exe)?;
    let window_process = validate_window_process(window_process)?;
    launch_strategy.validate()?;
    let mut config = config::load()?;
    let title = title.unwrap_or_else(|| {
        executable
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    });
    let client = http_client()?;
    let response: Value = client
        .post(api_url(
            &config.api_url,
            &format!("/host/machines/{}/installations", config.machine_id),
        )?)
        .bearer_auth(&config.agent_token)
        .json(&json!({
            "gameId": game_id, "type": "executable", "controllerSupported": false,
            "keyboardSupported": false, "mouseSupported": false, "enabled": false,
        }))
        .send()
        .await?
        .error_for_status()
        .context("Game registration failed. The game must be rights-cleared and approved.")?
        .json()
        .await?;
    let installation_id = response
        .pointer("/installation/id")
        .or_else(|| response.get("id"))
        .and_then(Value::as_str)
        .context("API did not return an installation ID")?;
    let installation = Installation {
        executable,
        title,
        launch_args,
        window_process,
        launch_strategy,
        install_root,
    };
    config::validate_installation(&installation)?;
    config
        .installations
        .insert(installation_id.to_owned(), installation);
    config::save(&config)?;
    println!("Game approved locally as installation {installation_id}.");
    Ok(installation_id.to_owned())
}

/// Local paths never leave this PC. A discovered game starts as a disabled,
/// private owner installation; capture must pass before it can be selected.
pub(crate) async fn add_personal_game_with_strategy(
    exe: PathBuf,
    title: Option<String>,
    launch_args: Vec<String>,
    window_process: Option<String>,
    launch_strategy: LaunchStrategy,
    install_root: Option<PathBuf>,
) -> Result<String> {
    let executable = config::validate_executable(&exe)?;
    let window_process = validate_window_process(window_process)?;
    launch_strategy.validate()?;
    let title = title
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            executable
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    let mut config = config::load()?;
    let response: Value = http_client()?
        .post(api_url(
            &config.api_url,
            &format!("/host/machines/{}/personal-games", config.machine_id),
        )?)
        .bearer_auth(&config.agent_token)
        .json(&json!({"title":title,"type":"executable","offlinePlayable":true}))
        .send()
        .await?
        .error_for_status()
        .context("Private game import could not be registered")?
        .json()
        .await?;
    let id = response
        .pointer("/installation/id")
        .and_then(Value::as_str)
        .context("API did not return a private installation ID")?
        .to_owned();
    let installation = Installation {
        executable,
        title,
        launch_args,
        window_process,
        launch_strategy,
        install_root,
    };
    config::validate_installation(&installation)?;
    config.installations.insert(id.clone(), installation);
    config::save(&config)?;
    Ok(id)
}

pub(crate) async fn enable_tested_game(installation_id: String) -> Result<()> {
    let config = config::load()?;
    anyhow::ensure!(
        config.installations.contains_key(&installation_id),
        "Tested game is not mapped on this PC"
    );
    http_client()?
        .patch(api_url(
            &config.api_url,
            &format!("/host/installations/{installation_id}"),
        )?)
        .bearer_auth(&config.agent_token)
        .json(
            &json!({"enabled":true,"controllerSupported":vigem_client::Client::connect().is_ok(),
            "keyboardSupported":true,"mouseSupported":true}),
        )
        .send()
        .await?
        .error_for_status()
        .context("Game passed capture, but enabling its listing needs a connection to P2Playr")?;
    Ok(())
}

/// Explicitly publish a locally mapped, already tested installation.
/// The API verifies machine ownership and that the installation is eligible.
pub(crate) async fn publish_tested_game(installation_id: String) -> Result<()> {
    let config = config::load()?;
    let installation = config
        .installations
        .get(&installation_id)
        .context("Game is not mapped on this PC")?;
    config::validate_installation(installation)
        .context("Game is no longer available at its saved location")?;

    let response = http_client()?
        .post(api_url(
            &config.api_url,
            &format!("/host/installations/{installation_id}/publish"),
        )?)
        .bearer_auth(&config.agent_token)
        .send()
        .await
        .context("Could not reach P2Playr to share this game")?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| body.trim().to_owned());
        let detail = if detail.is_empty() {
            "P2Playr rejected the sharing request".to_owned()
        } else {
            detail.chars().take(400).collect()
        };
        bail!("Could not share this game (HTTP {status}): {detail}");
    }
    Ok(())
}

/// Run the local capture test and return whether the API identified this as a
/// personal game. Personal games need the explicit publish request after they
/// are enabled; catalog games are already community-listed.
pub(crate) async fn test_installation(installation_id: String) -> Result<bool> {
    let config = config::load()?;
    let game = config
        .installations
        .get(&installation_id)
        .context("Game is not mapped on this PC")?
        .clone();
    config::validate_installation(&game)?;
    let metadata: Value = http_client()?
        .get(api_url(
            &config.api_url,
            &format!("/host/installations/{installation_id}"),
        )?)
        .bearer_auth(&config.agent_token)
        .send()
        .await?
        .error_for_status()
        .context("Cannot confirm this installation's private/public launch permissions")?
        .json()
        .await?;
    let trusted = metadata
        .pointer("/installation/game/personalOnly")
        .and_then(Value::as_bool)
        .context("API did not confirm the game's launch permissions")?;
    test_game(
        game.executable,
        game.launch_args,
        game.window_process,
        game.launch_strategy,
        game.install_root,
        trusted,
        "pc".into(),
    )
    .await?;
    Ok(trusted)
}

pub(crate) async fn off() -> Result<()> {
    let config = config::load()?;
    let client = http_client()?;
    set_hosting(&client, &config, false).await?;
    println!("Hosting disabled. Any active session will stop.");
    Ok(())
}

fn list() -> Result<()> {
    let config = config::load()?;
    println!("Machine {}", config.machine_id);
    for (id, installation) in config.installations {
        println!(
            "{}  {}  {}",
            id,
            installation.title,
            installation.executable.display()
        );
    }
    Ok(())
}

fn validate_window_process(process: Option<String>) -> Result<Option<String>> {
    let Some(process) = process else {
        return Ok(None);
    };
    let leaf = PathBuf::from(process.trim())
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .context(
            "Window process must be an executable name, such as VALORANT-Win64-Shipping.exe",
        )?;
    if !leaf.to_ascii_lowercase().ends_with(".exe")
        || leaf
            .chars()
            .any(|ch| ch == '/' || ch == '\\' || ch.is_control())
    {
        bail!("Window process must be a Windows .exe name, such as VALORANT-Win64-Shipping.exe");
    }
    Ok(Some(leaf))
}

// Only the authenticated signalling server can approve use of the host profile.
// Community publication is explicit host consent, separate from owner-only play.
fn host_profile_approved(payload: &Value) -> bool {
    payload.get("personalOnly").and_then(Value::as_bool) == Some(true)
        || payload.get("hostApprovedProfile").and_then(Value::as_bool) == Some(true)
}

#[cfg(test)]
mod tests {
    #[test]
    fn host_profile_requires_explicit_owner_or_community_approval() {
        assert!(!super::host_profile_approved(&serde_json::json!({})));
        assert!(!super::host_profile_approved(
            &serde_json::json!({"personalOnly": false, "hostApprovedProfile": false})
        ));
        assert!(!super::host_profile_approved(
            &serde_json::json!({"hostApprovedProfile": "true"})
        ));
        assert!(super::host_profile_approved(
            &serde_json::json!({"personalOnly": true})
        ));
        assert!(super::host_profile_approved(
            &serde_json::json!({"personalOnly": false, "hostApprovedProfile": true})
        ));
    }
    use super::{
        doctor_requires_ffmpeg_install, launch_completion_disposition, launch_slot_occupied,
        parse_pairing_uri, protocol_mismatch_message, spawn_supervisor_stdin_listener,
        validate_pair_api_origin, validate_window_process, wait_for_supervised_shutdown, Cli,
        CommandLine, LaunchCompletionDisposition, PendingLaunch, HOST_PROTOCOL_MAJOR,
    };
    use clap::Parser;
    use std::io;
    use std::time::{Duration, Instant};
    use tokio::sync::watch;

    #[test]
    fn manual_serve_stays_unsupervised_and_gui_flag_is_hidden_input() {
        let manual = Cli::try_parse_from(["P2PlayrHost", "serve"]).unwrap();
        assert!(matches!(
            manual.command,
            CommandLine::Serve { supervised: false }
        ));
        let supervised = Cli::try_parse_from(["P2PlayrHost", "serve", "--supervised"]).unwrap();
        assert!(matches!(
            supervised.command,
            CommandLine::Serve { supervised: true }
        ));
    }

    #[tokio::test]
    async fn supervised_stdin_signal_wakes_serve_shutdown_waiter() {
        let (signal, mut shutdown) = watch::channel(false);
        spawn_supervisor_stdin_listener(std::io::Cursor::new(b"\n".to_vec()), signal).unwrap();
        let waiter = tokio::spawn(async move {
            wait_for_supervised_shutdown(&mut shutdown).await;
            *shutdown.borrow()
        });
        assert!(tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap());
    }

    #[tokio::test]
    async fn supervised_stdin_eof_also_requests_shutdown() {
        let (signal, mut shutdown) = watch::channel(false);
        spawn_supervisor_stdin_listener(std::io::Cursor::new(Vec::<u8>::new()), signal).unwrap();
        let waiter = tokio::spawn(async move {
            wait_for_supervised_shutdown(&mut shutdown).await;
            *shutdown.borrow()
        });
        assert!(tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap());
    }

    struct BlockingSupervisorPipe {
        entered: std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    }

    impl io::Read for BlockingSupervisorPipe {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let _ = self.entered.send(());
            match self.release.recv() {
                Ok(()) if !buffer.is_empty() => {
                    buffer[0] = b'\n';
                    Ok(1)
                }
                _ => Ok(0),
            }
        }
    }

    #[test]
    fn api_stop_does_not_wait_for_supervisor_pipe_to_close() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let (release_pipe, blocked_read) = std::sync::mpsc::channel();
        let (reader_entered, entered_read) = std::sync::mpsc::channel();
        let (shutdown, _shutdown_state) = watch::channel(false);
        spawn_supervisor_stdin_listener(
            BlockingSupervisorPipe {
                entered: reader_entered,
                release: blocked_read,
            },
            shutdown,
        )
        .unwrap();
        entered_read
            .recv_timeout(Duration::from_secs(1))
            .expect("dedicated pipe reader should be waiting for supervisor input");

        // Simulate an external/API stop returning the serve task while its GUI
        // pipe is still open. Runtime shutdown must not join the blocked reader.
        let (api_stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let serve_task = runtime.spawn(async move {
            let _ = stopped.await;
        });
        api_stop.send(()).unwrap();
        runtime.block_on(serve_task).unwrap();
        let shutdown_started = Instant::now();
        drop(runtime);
        assert!(shutdown_started.elapsed() < Duration::from_secs(1));

        // Release the detached reader so the test itself leaves no live thread.
        drop(release_pipe);
    }

    #[test]
    fn protocol_major_one_is_compatible_and_mismatch_is_readable() {
        assert_eq!(protocol_mismatch_message(HOST_PROTOCOL_MAJOR as u64), None);
        assert!(protocol_mismatch_message(2)
            .unwrap()
            .contains("Update the host or service"));
    }

    #[test]
    fn window_process_accepts_exe_names_and_paths() {
        assert_eq!(
            validate_window_process(Some("VALORANT-Win64-Shipping.exe".into())).unwrap(),
            Some("VALORANT-Win64-Shipping.exe".into())
        );
        assert_eq!(
            validate_window_process(Some(r"C:\Games\Example\game.exe".into())).unwrap(),
            Some("game.exe".into())
        );
        assert!(validate_window_process(Some("not-an-exe.txt".into())).is_err());
    }

    #[test]
    fn pairing_uri_accepts_only_one_short_lived_opaque_code() {
        assert_eq!(
            parse_pairing_uri(&format!("p2playr://pair?code={}", "A".repeat(43))).unwrap(),
            "A".repeat(43)
        );
        assert!(parse_pairing_uri("p2playr://pair?code=short").is_err());
        assert!(
            parse_pairing_uri(&format!("p2playr://pair?code={}&other=x", "A".repeat(43))).is_err()
        );
        assert!(parse_pairing_uri(&format!("p2playr://pair?code={}%2F", "A".repeat(42))).is_err());
        assert!(parse_pairing_uri(&format!("p2playr://other?code={}", "A".repeat(43))).is_err());
    }

    #[test]
    fn pairing_api_origin_is_fixed_to_p2playr_in_release() {
        assert_eq!(
            validate_pair_api_origin("https://p2playr.com/").unwrap(),
            "https://p2playr.com"
        );
        assert!(validate_pair_api_origin("https://evil.example").is_err());
        assert!(validate_pair_api_origin("https://p2playr.com.evil.example").is_err());
        assert!(validate_pair_api_origin("http://p2playr.com").is_err());
        assert!(validate_pair_api_origin("https://p2playr.com:444").is_err());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn pairing_api_origin_allows_only_loopback_http_for_local_development() {
        assert_eq!(
            validate_pair_api_origin("http://127.0.0.1:3100").unwrap(),
            "http://127.0.0.1:3100"
        );
        assert!(validate_pair_api_origin("http://192.168.1.2:3100").is_err());
    }

    #[test]
    fn cancelled_launch_keeps_the_single_launch_slot_until_acknowledged() {
        let pending = PendingLaunch::new("session-one".into());
        assert!(launch_slot_occupied(false, Some(&pending)));
        assert_eq!(
            launch_completion_disposition(Some(&pending), "session-one"),
            LaunchCompletionDisposition::Activate
        );
        pending.request_cancel();
        assert!(pending.is_cancelled());
        // A delayed worker result must be discarded, and the slot remains
        // occupied until that exact result acknowledges the cancellation.
        assert_eq!(
            launch_completion_disposition(Some(&pending), "session-one"),
            LaunchCompletionDisposition::DropCancelled
        );
        assert_eq!(
            launch_completion_disposition(Some(&pending), "session-two"),
            LaunchCompletionDisposition::IgnoreStale
        );
        assert!(launch_slot_occupied(false, Some(&pending)));
        assert!(launch_slot_occupied(true, None));
        assert!(!launch_slot_occupied(false, None));
    }

    #[test]
    fn only_missing_or_incomplete_ffmpeg_requests_video_component_install() {
        assert!(doctor_requires_ffmpeg_install("FFmpeg not found at path"));
        assert!(doctor_requires_ffmpeg_install(
            "FFmpeg is missing the gfxcapture filter"
        ));
        assert!(doctor_requires_ffmpeg_install("FFmpeg is missing libopus"));
        assert!(!doctor_requires_ffmpeg_install(
            "NVENC H.264 self-test failed"
        ));
        assert!(!doctor_requires_ffmpeg_install("Host API unavailable"));
    }
}

pub(crate) fn doctor() -> Result<()> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let hardware = hardware();
    println!("GPU: {}", hardware.gpu);
    println!("CPU: {}", hardware.cpu);
    println!("Memory: {} GB", hardware.ram_gb);
    let ffmpeg = ffmpeg_executable();
    let filters = Command::new(&ffmpeg)
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-hide_banner", "-filters"])
        .output()
        .with_context(|| format!("FFmpeg not found at {}. Install a Windows build with gfxcapture, h264_nvenc, and libopus.", ffmpeg.display()))?;
    let filters = String::from_utf8_lossy(&filters.stdout);
    if !filters
        .lines()
        .any(|line| line.split_whitespace().any(|part| part == "gfxcapture"))
    {
        bail!("FFmpeg is missing the gfxcapture Windows Graphics Capture filter. Install a compatible Windows FFmpeg build.");
    }
    println!("Window-scoped Windows Graphics Capture: ready");
    let encoders = Command::new(&ffmpeg)
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-hide_banner", "-encoders"])
        .output()?;
    anyhow::ensure!(String::from_utf8_lossy(&encoders.stdout).lines().any(|line|
        line.split_whitespace().any(|part| part == "libopus")),
        "FFmpeg is missing libopus. Install a Windows FFmpeg build with gfxcapture, h264_nvenc, and libopus.");
    println!("Opus game audio: ready");
    let status = Command::new(&ffmpeg)
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-hide_banner", "-loglevel", "error",
            "-init_hw_device", "d3d11va=p2play_gpu:,vendor_id=0x10de",
            "-filter_hw_device", "p2play_gpu", "-filter_complex",
            "color=c=black:s=1280x720:r=1,format=bgra,hwupload[p2play_video]",
            "-map", "[p2play_video]", "-frames:v", "1", "-c:v", "h264_nvenc", "-profile:v", "baseline", "-f", "null", "-"])
        .status()
        .with_context(|| format!("FFmpeg not found at {}. Put ffmpeg.exe next to P2PlayrHost.exe or install an FFmpeg build with gfxcapture, h264_nvenc, and libopus.", ffmpeg.display()))?;
    if !status.success() {
        bail!("NVENC H.264/D3D11 self-test failed. Update the NVIDIA driver and use an FFmpeg build with D3D11 and h264_nvenc.");
    }
    println!("GPU capture / NVENC H.264: ready");
    match vigem_client::Client::connect() {
        Ok(_) => println!("ViGEmBus virtual gamepad: ready"),
        Err(_) => {
            println!("ViGEmBus virtual gamepad: unavailable (limited keyboard fallback works)")
        }
    }
    println!("Per-process audio and window capture are checked when a game launches.");
    Ok(())
}

pub(crate) fn doctor_requires_ffmpeg_install(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    message.contains("ffmpeg not found")
        || message.contains("ffmpeg is missing the gfxcapture")
        || message.contains("ffmpeg is missing libopus")
}

pub(crate) async fn test_game(
    exe: PathBuf,
    launch_args: Vec<String>,
    window_process: Option<String>,
    launch_strategy: LaunchStrategy,
    install_root: Option<PathBuf>,
    trusted_profile: bool,
    stream_profile: String,
) -> Result<()> {
    test_game_for(
        exe,
        launch_args,
        window_process,
        launch_strategy,
        install_root,
        trusted_profile,
        stream_profile,
        15,
    )
    .await
}

async fn test_game_for(
    exe: PathBuf,
    launch_args: Vec<String>,
    window_process: Option<String>,
    launch_strategy: LaunchStrategy,
    install_root: Option<PathBuf>,
    trusted_profile: bool,
    stream_profile: String,
    duration_seconds: u64,
) -> Result<()> {
    let exe = config::validate_executable(&exe)?;
    let window_process = validate_window_process(window_process)?;
    launch_strategy.validate()?;
    if let Some(root) = &install_root {
        let root = root.canonicalize()?;
        anyhow::ensure!(
            exe.starts_with(&root),
            "Selected game executable must be inside the detected game folder"
        );
    }
    doctor()?;
    let game = tokio::task::spawn_blocking(move || {
        GameProcess::launch(
            &exe,
            &launch_args,
            window_process.as_deref(),
            &launch_strategy,
            install_root.as_deref(),
            "local-test",
            trusted_profile,
        )
    })
    .await??;
    let (width, height) = game.client_size().unwrap_or_default();
    println!(
        "Launched PID {}, captured game PID {}, {:?}, HWND 0x{:x}, client area {}×{}",
        game.launched_pid(),
        game.window_process_id(),
        game.window_title(),
        game.hwnd as usize,
        width,
        height
    );
    let video_track = Arc::new(TrackLocalStaticRTP::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.into(),
            clock_rate: 90_000,
            ..Default::default()
        },
        "test-video".into(),
        "test".into(),
    ));
    let audio_track = Arc::new(TrackLocalStaticRTP::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_OPUS.into(),
            clock_rate: 48_000,
            channels: 2,
            ..Default::default()
        },
        "test-audio".into(),
        "test".into(),
    ));
    let profile = StreamProfile::from_wire(Some(&stream_profile));
    let media = Media::start(
        "local-test",
        game.hwnd as usize,
        game.pid(),
        video_track,
        audio_track,
        profile,
    )
    .await?;
    // Large games can expose their window several seconds before the first
    // rendered frame. Wait for actual packets instead of failing at five seconds.
    let minimum = tokio::time::Instant::now() + Duration::from_secs(duration_seconds);
    let deadline = minimum + Duration::from_secs(25);
    loop {
        let (video, audio) = media.packet_counts();
        if (video > 0 && audio > 0 && tokio::time::Instant::now() >= minimum)
            || tokio::time::Instant::now() >= deadline
            || !game.alive()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let (video, audio) = media.packet_counts();
    drop(media);
    drop(game);
    println!(
        "Captured {video} game-window H.264 RTP packets and {audio} process-only Opus RTP packets"
    );
    if video == 0 || audio == 0 {
        bail!("Capture test failed: both video and audio must produce RTP");
    }
    Ok(())
}

struct Hardware {
    gpu: String,
    cpu: String,
    ram_gb: u32,
}

fn hardware() -> Hardware {
    use std::os::windows::process::CommandExt;

    let gpu = Command::new("nvidia-smi")
        .creation_flags(0x08000000)
        .args(["--query-gpu=name", "--format=csv,noheader"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|text| text.lines().next().map(str::to_owned))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "NVIDIA GPU not detected".into());
    let cpu = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_else(|_| "Windows PC".into());
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let ram_gb = if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 {
        (status.ullTotalPhys / (1024 * 1024 * 1024)).max(1) as u32
    } else {
        0
    };
    Hardware { gpu, cpu, ram_gb }
}

async fn set_hosting(client: &Client, config: &Config, enabled: bool) -> Result<()> {
    let response = client
        .patch(api_url(
            &config.api_url,
            &format!("/host/machines/{}", config.machine_id),
        )?)
        .bearer_auth(&config.agent_token)
        .json(&json!({"hostingEnabled": enabled,
            "hostBuildVersion": host_build_version(), "hostBuildId": HOST_BUILD_ID,
            "protocolMajor": HOST_PROTOCOL_MAJOR}))
        .send()
        .await?;
    checked_api_response(response).await?;
    Ok(())
}

struct HeartbeatStatus {
    signaling_connected: bool,
    session_active: Option<bool>,
}

async fn heartbeat(
    client: &Client,
    config: &Config,
    session_id: Option<&str>,
) -> Result<HeartbeatStatus> {
    let response = client
        .post(api_url(
            &config.api_url,
            &format!("/host/machines/{}/heartbeat", config.machine_id),
        )?)
        .bearer_auth(&config.agent_token)
        .json(&json!({"sessionId": session_id,
            "hostBuildVersion": host_build_version(), "hostBuildId": HOST_BUILD_ID,
            "protocolMajor": HOST_PROTOCOL_MAJOR}))
        .send()
        .await?;
    let response: Value = checked_api_response(response).await?.json().await?;
    if let Some(api_major) = response.get("protocolMajor").and_then(Value::as_u64) {
        if let Some(message) = protocol_mismatch_message(api_major) {
            bail!("{message}");
        }
    }
    Ok(HeartbeatStatus {
        signaling_connected: response
            .get("signalingConnected")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        session_active: response.get("sessionActive").and_then(Value::as_bool),
    })
}

async fn checked_api_response(response: reqwest::Response) -> Result<reqwest::Response> {
    if response.status() == reqwest::StatusCode::CONFLICT {
        let body = response.json::<Value>().await.unwrap_or(Value::Null);
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Host and API protocol versions are incompatible. Update P2PlayrHost.");
        bail!("{message}");
    }
    Ok(response.error_for_status()?)
}

async fn hosting_enabled(client: &Client, config: &Config) -> Result<bool> {
    let response: Value = client
        .get(api_url(
            &config.api_url,
            &format!("/host/machines/{}/agent-status", config.machine_id),
        )?)
        .bearer_auth(&config.agent_token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    response
        .get("hostingEnabled")
        .and_then(Value::as_bool)
        .context("API did not return the host availability state")
}

fn permanent_api_error(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<reqwest::Error>()
        .and_then(reqwest::Error::status)
        .is_some_and(|status| status.is_client_error() && status.as_u16() != 429)
}

async fn retry_or_stop(delay: &mut u64, shutdown: &mut watch::Receiver<bool>) -> bool {
    let stopped = tokio::select! {
        _ = tokio::signal::ctrl_c() => true,
        _ = wait_for_supervised_shutdown(shutdown) => true,
        _ = tokio::time::sleep(Duration::from_secs(*delay)) => false,
    };
    *delay = (*delay * 2).min(30);
    stopped
}

async fn wait_for_supervised_shutdown(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() {
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}

fn spawn_supervisor_stdin_listener<R>(mut stdin: R, shutdown: watch::Sender<bool>) -> Result<()>
where
    R: Read + Send + 'static,
{
    std::thread::Builder::new()
        .name("p2play-supervisor-pipe".into())
        .spawn(move || {
            let mut signal = [0u8; 1];
            // Data or EOF means the GUI supervisor is closing. This read runs
            // on a detached OS thread, so API shutdown can end Tokio without
            // waiting for the GUI to close the pipe.
            let _ = stdin.read(&mut signal);
            let _ = shutdown.send(true);
        })
        .context("Could not start the local supervisor-pipe listener")?;
    Ok(())
}

enum ServeExit {
    Stopped,
    Disconnected,
}

pub(crate) async fn serve(supervised: bool) -> Result<()> {
    let (shutdown_tx, mut shutdown) = watch::channel(false);
    if supervised {
        spawn_supervisor_stdin_listener(std::io::stdin(), shutdown_tx.clone())?;
    }
    // Keep the sender alive for ordinary CLI serve, where no local supervisor
    // exists and the shutdown watch must remain pending until Ctrl+C/server stop.
    let _shutdown_guard = shutdown_tx;
    let config = config::load()?;
    if config.installations.is_empty() {
        bail!("No approved local game. Use `add-game` before serving.");
    }
    for (id, game) in &config.installations {
        config::validate_installation(game)
            .with_context(|| format!("Installation {id} is missing"))?;
    }
    doctor()?;
    println!(
        "Host version {} · build {} · protocol {}",
        host_build_version(),
        HOST_BUILD_ID,
        HOST_PROTOCOL_MAJOR
    );
    let client = http_client()?;
    let mut delay = 2;
    loop {
        let enabled = tokio::select! {
            result = set_hosting(&client, &config, true) => Some(result),
            _ = wait_for_supervised_shutdown(&mut shutdown) => None,
        };
        let Some(enabled) = enabled else {
            let _ = set_hosting(&client, &config, false).await;
            return Ok(());
        };
        match enabled {
            Ok(()) => break,
            Err(error) if permanent_api_error(&error) => return Err(error),
            Err(error) => eprintln!("Could not enable hosting yet: {error:#}"),
        }
        if retry_or_stop(&mut delay, &mut shutdown).await {
            let _ = set_hosting(&client, &config, false).await;
            return Ok(());
        }
    }
    let _idle_sleep_prevention = match crate::power::SystemSleepRequest::acquire() {
        Ok(request) => Some(request),
        Err(error) => {
            eprintln!(
                "Could not request Windows to keep this PC awake while hosting: {error:#}. Hosting will continue; check Windows power-request support."
            );
            None
        }
    };
    println!("Hosting enabled. Press Ctrl+C or use STOP HOSTING in the dashboard.");
    delay = 2;
    loop {
        match serve_connected(&client, &config, shutdown.clone()).await {
            Ok(ServeExit::Stopped) => break,
            Ok(ServeExit::Disconnected) => {
                eprintln!("Host connection interrupted; checking availability before reconnecting")
            }
            Err(error) => eprintln!("Host connection failed: {error:#}"),
        }
        if *shutdown.borrow() {
            break;
        }
        let availability = tokio::select! {
            result = hosting_enabled(&client, &config) => Some(result),
            _ = wait_for_supervised_shutdown(&mut shutdown) => None,
        };
        let Some(availability) = availability else {
            break;
        };
        match availability {
            Ok(false) => {
                println!("Hosting was disabled in the dashboard.");
                break;
            }
            Ok(true) => {}
            Err(error) if permanent_api_error(&error) => return Err(error),
            Err(error) => eprintln!("Could not check host availability yet: {error:#}"),
        }
        if retry_or_stop(&mut delay, &mut shutdown).await {
            break;
        }
    }
    if let Err(error) = set_hosting(&client, &config, false).await {
        eprintln!("Could not confirm hosting is disabled: {error:#}");
    }
    Ok(())
}

async fn serve_connected(
    client: &Client,
    config: &Config,
    mut shutdown: watch::Receiver<bool>,
) -> Result<ServeExit> {
    let url = ws_url(config)?;
    let mut request = url.as_str().into_client_request()?;
    request.headers_mut().insert(
        "Authorization",
        format!("Bearer {}", config.agent_token).parse()?,
    );
    let connection = tokio::select! {
        result = tokio_tungstenite::connect_async(request) => Some(result),
        _ = wait_for_supervised_shutdown(&mut shutdown) => None,
    };
    let Some(connection) = connection else {
        return Ok(ServeExit::Stopped);
    };
    let (websocket, _) = connection.context("Could not connect host signalling")?;
    let (mut write, mut read) = websocket.split();
    let (outgoing, mut outgoing_rx) = mpsc::unbounded_channel::<Envelope>();
    let writer = tokio::spawn(async move {
        while let Some(message) = outgoing_rx.recv().await {
            if let Ok(text) = serde_json::to_string(&message) {
                if write.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        }
    });
    let (stop_tx, mut stop_rx) = mpsc::unbounded_channel::<String>();
    let (launch_tx, mut launch_rx) = mpsc::unbounded_channel::<LaunchCompletion>();
    let mut active: Option<Active> = None;
    let mut launching: Option<PendingLaunch> = None;
    let mut beat = tokio::time::interval(Duration::from_secs(5));
    let mut missed_heartbeats = 0u8;
    let mut missing_signaling_heartbeats = 0u8;
    let exit = loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                if active.is_some() { finish_session(client, config, &outgoing, &mut active, "host_stop").await; }
                break ServeExit::Stopped;
            }
            _ = wait_for_supervised_shutdown(&mut shutdown) => {
                if active.is_some() { finish_session(client, config, &outgoing, &mut active, "host_stop").await; }
                break ServeExit::Stopped;
            }
            Some(reason) = stop_rx.recv() => {
                if reason == "stop_hosting" { break ServeExit::Stopped; }
                finish_session(client, config, &outgoing, &mut active, &reason).await;
            }
            Some(completion) = launch_rx.recv() => {
                match launch_completion_disposition(launching.as_ref(), &completion.id) {
                    LaunchCompletionDisposition::IgnoreStale => {
                        drop(completion.result);
                        continue;
                    }
                    LaunchCompletionDisposition::DropCancelled => {
                        let _ = launching.take();
                        // A game that appeared after its reservation ended is
                        // closed by dropping its exact process handle; launcher
                        // processes are never tracked or terminated.
                        drop(completion.result);
                        continue;
                    }
                    LaunchCompletionDisposition::Activate => {
                        let _ = launching.take();
                    }
                }
                match completion.result {
                    Ok(game) if active.is_none() => {
                        println!("Game {} started for session {}", completion.title, completion.id);
                        active = Some(Active {
                            id: completion.id.clone(),
                            game,
                            rtc: None,
                            relay: None,
                            ice_servers: completion.ice_servers,
                            pending_ice: Vec::new(),
                        });
                        let _ = outgoing.send(Envelope::status(&completion.id, "game_launched"));
                    }
                    Ok(game) => {
                        drop(game);
                        eprintln!("Session {} launch finished after another game session became active", completion.id);
                        let _ = outgoing.send(Envelope::stop(&completion.id, "host_fault"));
                        let _ = end_http(client, config, &completion.id, "host_fault").await;
                    }
                    Err(error) => {
                        eprintln!("Session {} failure_code=game_launch_failed error={error:#}", completion.id);
                        let _ = outgoing.send(Envelope::stop(&completion.id, "host_fault"));
                        let _ = end_http(client, config, &completion.id, "host_fault").await;
                    }
                }
            }
            _ = beat.tick() => {
                let heartbeat_session_id = active
                    .as_ref()
                    .map(|session| session.id.as_str())
                    .or_else(|| launching.as_ref().map(|pending| pending.id.as_str()));
                let heartbeat_result = tokio::select! {
                    result = heartbeat(client, config, heartbeat_session_id) => result,
                    _ = wait_for_supervised_shutdown(&mut shutdown) => {
                        if active.is_some() { finish_session(client, config, &outgoing, &mut active, "host_stop").await; }
                        break ServeExit::Stopped;
                    }
                };
                match heartbeat_result {
                    Ok(status) => {
                        missed_heartbeats = 0;
                        if status.session_active == Some(false) && active.is_some() {
                            finish_session(client, config, &outgoing, &mut active, "completed").await;
                        } else if status.session_active == Some(false) {
                            if let Some(pending) = launching.as_ref().filter(|pending| !pending.is_cancelled()) {
                                pending.request_cancel();
                                let id = pending.id.clone();
                                let _ = outgoing.send(Envelope::stop(&id, "completed"));
                                let _ = end_http(client, config, &id, "completed").await;
                            }
                        }
                        if status.signaling_connected {
                            missing_signaling_heartbeats = 0;
                        } else {
                            missing_signaling_heartbeats = missing_signaling_heartbeats.saturating_add(1);
                            if missing_signaling_heartbeats >= 2 && active.is_none() {
                                eprintln!("Signaling moved to another server instance; reconnecting");
                                break ServeExit::Disconnected;
                            }
                        }
                    }
                    Err(error) => {
                        missed_heartbeats = missed_heartbeats.saturating_add(1);
                        eprintln!("Heartbeat failed ({missed_heartbeats}/3): {error:#}");
                        if missed_heartbeats >= 3 {
                            fail_active_session(client, config, &outgoing, &mut active, "heartbeat_timeout",
                                &format!("three consecutive heartbeat failures; last error: {error:#}")).await;
                            break ServeExit::Disconnected;
                        }
                    }
                }
                if let Some((id, exit_code)) = active.as_ref().and_then(|session| {
                    (!session.game.alive()).then(|| (session.id.clone(), session.game.exit_code()))
                }) {
                    eprintln!("Session {id} failure_code=game_process_exited process_exit_code={exit_code:?}");
                    finish_session(client, config, &outgoing, &mut active, "host_fault").await;
                }
            }
            received = read.next() => {
                match received {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<Envelope>(&text) {
                            Ok(message) => handle_message(client, config, message, &outgoing, &stop_tx, &launch_tx, &mut active, &mut launching).await,
                            Err(error) => eprintln!("Invalid signalling message: {error}"),
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        fail_active_session(client, config, &outgoing, &mut active, "signaling_closed",
                            "host signaling WebSocket closed or failed").await;
                        break ServeExit::Disconnected;
                    }
                    _ => {}
                }
            }
        }
    };
    writer.abort();
    if let Some(pending) = &launching {
        pending.request_cancel();
        let reason = match &exit {
            ServeExit::Stopped => "host_stop",
            ServeExit::Disconnected => "host_fault",
        };
        if let Err(error) = end_http(client, config, &pending.id, reason).await {
            eprintln!(
                "Session {} cancellation failed to reach the API: {error:#}",
                pending.id
            );
        }
    }
    // Do not reconnect and accept a replacement session while an earlier
    // store client may still finish launching its game. The cancellable watcher
    // closes only a newly observed exact game process, then reports completion.
    if let Some(pending) = launching.take() {
        while let Some(completion) = launch_rx.recv().await {
            let matches_pending = completion.id == pending.id;
            drop(completion.result);
            if matches_pending {
                break;
            }
        }
    }
    Ok(exit)
}

async fn handle_message(
    client: &Client,
    config: &Config,
    message: Envelope,
    outgoing: &mpsc::UnboundedSender<Envelope>,
    stop_tx: &mpsc::UnboundedSender<String>,
    launch_tx: &mpsc::UnboundedSender<LaunchCompletion>,
    active: &mut Option<Active>,
    launching: &mut Option<PendingLaunch>,
) {
    match message.kind.as_str() {
        "session_start" => {
            let Some(id) = message.session_id else { return };
            if let Some(api_major) = message
                .payload
                .get("apiProtocolMajor")
                .and_then(Value::as_u64)
            {
                if let Some(reason) = protocol_mismatch_message(api_major) {
                    eprintln!("Rejecting session {id}: {reason}");
                    let _ = outgoing.send(Envelope::stop(&id, "connection_failed"));
                    let _ = end_http(client, config, &id, "connection_failed").await;
                    return;
                }
            }
            if launch_slot_occupied(active.is_some(), launching.as_ref()) {
                eprintln!("Session {id} failure_code=session_already_active");
                let _ = outgoing.send(Envelope::stop(&id, "host_fault"));
                return;
            }
            let Some(installation_id) = message
                .payload
                .get("installationId")
                .and_then(Value::as_str)
            else {
                eprintln!("Session {id} failure_code=missing_installation_id");
                let _ = outgoing.send(Envelope::stop(&id, "host_fault"));
                return;
            };
            let Some(installation) = config.installations.get(installation_id) else {
                eprintln!("Session {id} failure_code=unknown_installation installation_id={installation_id}");
                let _ = outgoing.send(Envelope::stop(&id, "host_fault"));
                return;
            };
            let _ = outgoing.send(Envelope::status(&id, "host_connected"));
            let executable = installation.executable.clone();
            let launch_args = installation.launch_args.clone();
            let window_process = installation.window_process.clone();
            let launch_strategy = installation.launch_strategy.clone();
            let install_root = installation.install_root.clone();
            let game_id = id.clone();
            let game_title = installation.title.clone();
            let ice_servers = message
                .payload
                .get("iceServers")
                .and_then(|value| serde_json::from_value::<Vec<IceServer>>(value.clone()).ok())
                .unwrap_or_default();
            let trusted_profile = host_profile_approved(&message.payload);
            let pending = PendingLaunch::new(id.clone());
            let cancel = pending.cancel.clone();
            *launching = Some(pending);
            let launch_tx = launch_tx.clone();
            tokio::spawn(async move {
                let result = tokio::task::spawn_blocking(move || {
                    GameProcess::launch_cancellable(
                        &executable,
                        &launch_args,
                        window_process.as_deref(),
                        &launch_strategy,
                        install_root.as_deref(),
                        &game_id,
                        trusted_profile,
                        cancel.as_ref(),
                    )
                })
                .await
                .map_err(|error| anyhow::anyhow!("game launch task failed: {error}"))
                .and_then(|result| result);
                let _ = launch_tx.send(LaunchCompletion {
                    id,
                    title: game_title,
                    ice_servers,
                    result,
                });
            });
        }
        "offer" => {
            let Some(session) = active.as_mut() else {
                return;
            };
            if message.session_id.as_deref() != Some(&session.id)
                || session.rtc.is_some()
                || session.relay.is_some()
            {
                return;
            }
            let Some(sdp) = message.payload.get("sdp").and_then(Value::as_str) else {
                return;
            };
            let profile = StreamProfile::from_wire(
                message.payload.get("streamProfile").and_then(Value::as_str),
            );
            let result = RtcSession::answer(
                &session.id,
                sdp.to_owned(),
                &session.ice_servers,
                session.game.pid(),
                session.game.hwnd,
                profile,
                outgoing.clone(),
                stop_tx.clone(),
                false,
            )
            .await;
            match result {
                Ok((peer, answer)) => {
                    let _ =
                        outgoing.send(Envelope::new("answer", &session.id, json!({"sdp": answer})));
                    for candidate in session.pending_ice.drain(..) {
                        let _ = peer.add_ice(&candidate).await;
                    }
                    session.rtc = Some(peer);
                }
                Err(error) => {
                    eprintln!("WebRTC/capture setup failed: {error:#}");
                    let _ = outgoing.send(Envelope::new(
                        "transport_failed",
                        &session.id,
                        json!({"reason": "rtc_setup_failed"}),
                    ));
                }
            }
        }
        "relay_start" => {
            let Some(session) = active.as_mut() else {
                return;
            };
            if message.session_id.as_deref() != Some(&session.id) || session.relay.is_some() {
                return;
            }
            if let Some(peer) = session.rtc.take() {
                peer.stop().await;
            }
            let config = config.clone();
            let id = session.id.clone();
            let pid = session.game.pid();
            let hwnd = session.game.hwnd as usize;
            let profile = StreamProfile::from_wire(
                message.payload.get("streamProfile").and_then(Value::as_str),
            );
            let outgoing = outgoing.clone();
            let stop = stop_tx.clone();
            session.relay = Some(tokio::spawn(async move {
                if let Err(error) = relay::stream(
                    config,
                    id.clone(),
                    pid,
                    hwnd,
                    profile,
                    outgoing,
                    stop.clone(),
                )
                .await
                {
                    eprintln!("Session {id} failure_code=relay_stream_failed error={error:#}");
                    let _ = stop.send("host_fault".into());
                }
            }));
        }
        "ice" => {
            let Some(session) = active.as_mut() else {
                return;
            };
            if message.session_id.as_deref() != Some(&session.id) {
                return;
            }
            if let Some(peer) = &session.rtc {
                if let Err(error) = peer.add_ice(&message.payload).await {
                    eprintln!("WebRTC {}: remote ICE rejected: {error:#}", session.id);
                }
            } else if session.pending_ice.len() < 64 {
                session.pending_ice.push(message.payload);
            }
        }
        "stop" => {
            if let Some(session) = active.as_ref() {
                if message.session_id.as_deref() == Some(&session.id) {
                    finish_session(client, config, outgoing, active, "completed").await;
                }
            } else if let Some(pending) =
                launching.as_ref().filter(|pending| !pending.is_cancelled())
            {
                if message.session_id.as_deref() == Some(&pending.id) {
                    pending.request_cancel();
                    let id = pending.id.clone();
                    let _ = outgoing.send(Envelope::stop(&id, "completed"));
                    let _ = end_http(client, config, &id, "completed").await;
                }
            }
        }
        "stop_hosting" => {
            if active.is_some() {
                finish_session(client, config, outgoing, active, "host_stop").await;
            }
            if let Some(pending) = launching.as_ref().filter(|pending| !pending.is_cancelled()) {
                pending.request_cancel();
                let id = pending.id.clone();
                let _ = outgoing.send(Envelope::stop(&id, "host_stop"));
                let _ = end_http(client, config, &id, "host_stop").await;
            }
            // The current receive loop will exit after a local stop flag. The
            // control plane has already disabled reservations for this PC.
            let _ = stop_tx.send("stop_hosting".into());
        }
        _ => {}
    }
}

async fn finish_session(
    client: &Client,
    config: &Config,
    outgoing: &mpsc::UnboundedSender<Envelope>,
    active: &mut Option<Active>,
    reason: &str,
) {
    if let Some(mut session) = active.take() {
        if let Some(relay) = session.relay.take() {
            relay.abort();
        }
        if let Some(peer) = session.rtc.take() {
            peer.stop().await;
        }
        drop(session.game); // closes job object and kills the entire process tree
        let _ = outgoing.send(Envelope::stop(&session.id, reason));
        let _ = end_http(client, config, &session.id, reason).await;
        println!("Session {} ended ({reason})", session.id);
    }
}

async fn fail_active_session(
    client: &Client,
    config: &Config,
    outgoing: &mpsc::UnboundedSender<Envelope>,
    active: &mut Option<Active>,
    failure_code: &str,
    details: &str,
) {
    let Some(id) = active.as_ref().map(|session| session.id.clone()) else {
        eprintln!("Host failure_code={failure_code} details={details}");
        return;
    };
    eprintln!("Session {id} failure_code={failure_code} details={details}");
    // Keep the public session reason stable so refunds and billing retain their
    // established behavior; the specific cause stays in the host timeline.
    finish_session(client, config, outgoing, active, "host_fault").await;
}

async fn end_http(client: &Client, config: &Config, id: &str, reason: &str) -> Result<()> {
    client
        .post(api_url(&config.api_url, &format!("/sessions/{id}/end"))?)
        .bearer_auth(&config.agent_token)
        .json(&json!({"reason": reason}))
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}
