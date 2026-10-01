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
