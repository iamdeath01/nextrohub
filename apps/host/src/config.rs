use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

pub const LAUNCH_STRATEGY_VERSION: u8 = 1;

/// Local-only launch information. `version` makes future strategy changes
/// explicit while old installations safely migrate to Custom EXE.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LaunchStrategy {
    #[serde(default = "default_launch_strategy_version")]
    pub version: u8,
    #[serde(flatten)]
    pub method: LaunchMethod,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LaunchMethod {
    CustomExe,
    SteamApp {
        app_id: String,
        #[serde(default)]
        launcher_exe: Option<PathBuf>,
    },
    EpicApp {
        namespace: String,
        catalog_item_id: String,
        app_name: String,
        #[serde(default)]
        launch_uri: Option<String>,
    },
}

impl Default for LaunchStrategy {
    fn default() -> Self {
        Self {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::CustomExe,
        }
    }
}

fn default_launch_strategy_version() -> u8 {
    LAUNCH_STRATEGY_VERSION
}

impl LaunchStrategy {
    pub fn validate(&self) -> Result<()> {
        if self.version != LAUNCH_STRATEGY_VERSION {
            bail!(
                "This game uses launch-strategy version {}, but this Host supports version {}. Update P2Playr Host.",
                self.version,
                LAUNCH_STRATEGY_VERSION
            );
        }
        match &self.method {
            LaunchMethod::CustomExe => Ok(()),
            LaunchMethod::SteamApp {
                app_id,
                launcher_exe,
            } => {
                if !valid_numeric_identity(app_id) {
                    bail!("Steam App ID must contain only digits");
                }
                if launcher_exe.as_deref().is_some_and(|path| {
                    !path
                        .file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case("steam.exe"))
                }) {
                    bail!("The Steam launcher must be the installed steam.exe");
                }
                Ok(())
            }
            LaunchMethod::EpicApp {
                namespace,
                catalog_item_id,
                app_name,
                launch_uri,
            } => {
                if !valid_launcher_identity(namespace)
                    || !valid_launcher_identity(catalog_item_id)
                    || !valid_launcher_identity(app_name)
                {
                    bail!("Epic launcher identity is invalid");
                }
                if launch_uri.as_deref().is_some_and(|uri| {
                    !valid_epic_shortcut_uri(uri, namespace, catalog_item_id, app_name)
                }) {
                    bail!("Epic launcher shortcut does not match the installed game identity");
                }
                Ok(())
            }
        }
    }
}

fn valid_numeric_identity(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_launcher_identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub fn valid_epic_shortcut_uri(
    value: &str,
    namespace: &str,
    catalog_item_id: &str,
    app_name: &str,
) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if url.scheme() != "com.epicgames.launcher"
        || url.host_str() != Some("apps")
        || ![
            format!("/{namespace}%3A{catalog_item_id}%3A{app_name}"),
            format!("/{app_name}"), // Epic's documented legacy Artifact ID-only form.
        ]
        .iter()
        .any(|expected| url.path().replace("%3a", "%3A") == *expected)
        || url.username() != ""
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let launch_action = pairs
        .iter()
        .any(|(key, value)| key == "action" && value == "launch");
    launch_action
        && (pairs.len() == 1
            || (pairs.len() == 2
                && pairs
                    .iter()
                    .any(|(key, value)| key == "silent" && value == "true")))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Installation {
    pub executable: PathBuf,
    pub title: String,
    /// Local-only arguments used when the host launches this installation.
    #[serde(default)]
    pub launch_args: Vec<String>,
    /// Optional exact process image used when a launcher starts the game separately.
    #[serde(default)]
    pub window_process: Option<String>,
    /// Versioned local launch method. Missing values in existing configs are
    /// treated as Custom EXE so pairing and launch arguments remain intact.
    #[serde(default)]
    pub launch_strategy: LaunchStrategy,
    /// Local discovered-library root used to verify the selected game image
    /// before invoking a store launcher. Never sent to the service.
    #[serde(default)]
    pub install_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub api_url: String,
    pub machine_id: String,
    pub agent_token: String,
    #[serde(default)]
    pub installations: BTreeMap<String, Installation>,
}

#[derive(Serialize, Deserialize)]
struct DiskConfig {
    api_url: String,
    machine_id: String,
    agent_token_dpapi: String,
    #[serde(default)]
    installations: BTreeMap<String, Installation>,
}

pub fn path() -> Result<PathBuf> {
    let dirs = ProjectDirs::from("com", "p2play", "P2PlayHost")
        .context("Could not locate a per-user configuration directory")?;
    Ok(dirs.config_dir().join("host.json"))
}

pub fn load() -> Result<Config> {
    let p = path()?;
    let bytes = fs::read(&p).with_context(|| {
        format!(
            "No pairing found at {}. Run `p2play-host pair` first.",
            p.display()
        )
    })?;
    let disk: DiskConfig =
        serde_json::from_slice(&bytes).context("Host configuration is invalid")?;
    let config = Config {
        api_url: disk.api_url,
        machine_id: disk.machine_id,
        agent_token: String::from_utf8(dpapi_unprotect(&STANDARD.decode(disk.agent_token_dpapi)?)?)
            .context("Pairing token is not valid UTF-8")?,
        installations: disk.installations,
    };
    if config.machine_id.is_empty() || config.agent_token.is_empty() {
        bail!("Host configuration has no machine credentials. Pair this PC again.");
    }
    Ok(config)
}

pub fn save(config: &Config) -> Result<()> {
    let p = path()?;
    let parent = p.parent().context("Configuration path has no parent")?;
    fs::create_dir_all(parent)?;
    let tmp = p.with_extension("json.tmp");
    let disk = DiskConfig {
        api_url: config.api_url.clone(),
        machine_id: config.machine_id.clone(),
        agent_token_dpapi: STANDARD.encode(dpapi_protect(config.agent_token.as_bytes())?),
        installations: config.installations.clone(),
    };
    fs::write(&tmp, serde_json::to_vec_pretty(&disk)?)?;
    fs::rename(tmp, p)?;
    Ok(())
}

fn dpapi_protect(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptProtectData(
            &mut input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        bail!(
            "Could not protect pairing token: {}",
            std::io::Error::last_os_error()
        );
    }
    let encrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe { LocalFree(output.pbData as _) };
    Ok(encrypted)
}

fn dpapi_unprotect(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptUnprotectData(
            &mut input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        bail!(
            "Could not read pairing token in this Windows account. Pair again: {}",
            std::io::Error::last_os_error()
        );
    }
    let decrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe { LocalFree(output.pbData as _) };
    Ok(decrypted)
}

pub fn validate_executable(path: &Path) -> Result<PathBuf> {
    let path = path
        .canonicalize()
        .with_context(|| format!("Game EXE not found: {}", path.display()))?;
    if path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("exe"))
        != Some(true)
    {
        bail!("Select a Windows .exe file");
    }
    if !path.is_file() {
        bail!("Game path is not a file");
    }
    Ok(path)
}

pub fn validate_steam_launcher(path: &Path) -> Result<PathBuf> {
    let path = validate_executable(path)?;
    if !path
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("steam.exe"))
        || !path
            .parent()
            .is_some_and(|parent| parent.join("steamapps").is_dir())
    {
        bail!("Steam launch must use steam.exe from an installed Steam client folder");
    }
    Ok(path)
}

pub fn validate_installation(installation: &Installation) -> Result<PathBuf> {
    installation.launch_strategy.validate()?;
    let executable = validate_executable(&installation.executable)?;
    match &installation.launch_strategy.method {
        LaunchMethod::CustomExe => Ok(executable),
        LaunchMethod::SteamApp { .. } => validate_store_installation(installation, &executable),
        LaunchMethod::EpicApp { .. } => validate_store_installation(installation, &executable),
    }
}

fn validate_store_installation(installation: &Installation, executable: &Path) -> Result<PathBuf> {
    if !installation.launch_args.is_empty() || installation.window_process.is_some() {
        bail!("Steam and Epic launch through their normal clients; clear Custom EXE arguments and process overrides");
    }
    if let LaunchMethod::SteamApp {
        launcher_exe: Some(launcher),
        ..
    } = &installation.launch_strategy.method
    {
        validate_steam_launcher(launcher)?;
    }
    let root = installation
        .install_root
        .as_ref()
        .context("This launcher title is missing its local installation folder")?
        .canonicalize()
        .context("The local launcher installation folder is missing")?;
    if !executable.starts_with(&root) {
        bail!("Choose the selected game's executable from inside its detected installation folder");
    }
    Ok(executable.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::{Installation, LaunchMethod, LaunchStrategy, LAUNCH_STRATEGY_VERSION};

    #[test]
    fn old_installation_records_migrate_to_custom_exe_without_losing_options() {
        let old = serde_json::json!({
            "executable": r"C:\Games\Resident Evil Requiem\re9.exe",
            "title": "Resident Evil Requiem",
            "launch_args": ["-windowed"],
            "window_process": "re9.exe"
        });
        let migrated: Installation = serde_json::from_value(old).unwrap();
        assert_eq!(migrated.title, "Resident Evil Requiem");
        assert_eq!(migrated.launch_args, ["-windowed"]);
        assert_eq!(migrated.window_process.as_deref(), Some("re9.exe"));
        assert_eq!(migrated.launch_strategy, LaunchStrategy::default());
    }

    #[test]
    fn launch_strategy_is_versioned_and_validates_store_identity() {
        let steam = LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::SteamApp {
                app_id: "230410".into(),
                launcher_exe: None,
            },
        };
        assert!(steam.validate().is_ok());
        assert!(LaunchStrategy {
            method: LaunchMethod::SteamApp {
                app_id: "230410?run=anything".into(),
                launcher_exe: None,
            },
            ..steam.clone()
        }
        .validate()
        .is_err());
        assert!(LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION + 1,
            ..steam
        }
        .validate()
        .is_err());
    }

    #[test]
    fn epic_identity_allows_only_safe_installed_launcher_names() {
        let identity = |app_name: &str| LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::EpicApp {
                namespace: "ns".into(),
                catalog_item_id: "item".into(),
                app_name: app_name.into(),
                launch_uri: None,
            },
        };
        assert!(identity("Example_001-abc").validate().is_ok());
        assert!(identity("../other").validate().is_err());
        assert!(identity("").validate().is_err());
    }

    #[test]
    fn epic_shortcut_uri_must_match_installed_identity_and_action() {
        assert!(super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/ns%3Aitem%3AExample_001?action=launch&silent=true",
            "ns",
            "item",
            "Example_001"
        ));
        assert!(!super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/other%3Aitem%3AExample_001?action=launch&silent=true",
            "ns",
            "item",
            "Example_001"
        ));
        assert!(!super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/ns%3Aitem%3AExample_001?action=launch&silent=true&url=https://bad",
            "ns",
            "item",
            "Example_001"
        ));
        assert!(super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/Example_001?action=launch&silent=true",
            "ns",
            "item",
            "Example_001"
        ));
        assert!(super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/ns%3aitem%3aExample_001?action=launch",
            "ns",
            "item",
            "Example_001"
        ));
        assert!(!super::valid_epic_shortcut_uri(
            "com.epicgames.launcher://apps/ns%3Aitem%3AExample_001?action=launch&silent=false",
            "ns",
            "item",
            "Example_001"
        ));
    }

    #[test]
    fn steam_launcher_must_be_from_a_client_root_with_steamapps() {
        let root = std::env::temp_dir().join(format!("p2play-steam-{}", std::process::id()));
        let install = root.join("localsteam");
        std::fs::create_dir_all(install.join("steamapps")).unwrap();
        let launcher = install.join("steam.exe");
        std::fs::write(&launcher, b"stub").unwrap();
        assert!(super::validate_steam_launcher(&launcher).is_ok());
        let impostor = root.join("steam.exe");
        std::fs::write(&impostor, b"stub").unwrap();
        assert!(super::validate_steam_launcher(&impostor).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
