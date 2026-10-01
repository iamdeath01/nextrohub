//! Reversible, identified-game display settings. Unknown games use window capture
//! without guessing at their configuration format.
use anyhow::{Context, Result};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

pub struct DisplayProfileGuard {
    path: PathBuf,
    original: BTreeMap<String, String>,
    applied: BTreeMap<String, String>,
}

fn rewrite_game_options(
    text: &str,
    replacements: &BTreeMap<String, String>,
    expected: Option<&BTreeMap<String, String>>,
) -> (String, BTreeMap<String, String>) {
    let mut in_options = false;
    let mut original = BTreeMap::new();
    let mut output = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        let trimmed = body.trim().trim_start_matches('\u{feff}');
        if trimmed.starts_with('[') {
            in_options = trimmed.eq_ignore_ascii_case("[GameOption]");
        }
        if in_options {
            if let Some((key, value)) = trimmed.split_once('=') {
                if let Some(next) = replacements.get(key) {
                    if expected
                        .map(|values| values.get(key).map(String::as_str) == Some(value))
                        .unwrap_or(true)
                    {
                        original.insert(key.to_owned(), value.to_owned());
                        output.push_str(key);
                        output.push('=');
                        output.push_str(next);
                        output.push_str(&line[body.len()..]);
                        continue;
                    }
                }
            }
        }
        output.push_str(line);
    }
    (output, original)
}

fn replace_file(path: &Path, text: &str) -> Result<()> {
    let temporary = path.with_extension("p2playr-display.tmp");
    fs::write(&temporary, text.as_bytes()).context("Cannot prepare the game's display settings")?;
    fs::rename(&temporary, path).context("Cannot apply the game's display settings")?;
    Ok(())
}

impl DisplayProfileGuard {
    pub fn prepare(executable: &Path) -> Result<Option<Self>> {
        if !executable
            .file_name()
            .map(|s| s.to_string_lossy().eq_ignore_ascii_case("re9.exe"))
            .unwrap_or(false)
        {
            return Ok(None);
        }
        let path = executable
            .parent()
            .context("Game has no folder")?
            .join("config.ini");
        if !path.is_file() {
            return Ok(None);
        }
        let text = fs::read_to_string(&path).context("Cannot read RE9 display settings")?;
        let (width, height) = crate::game::capture_dimensions(
            unsafe { GetSystemMetrics(SM_CXSCREEN) } - 24,
            unsafe { GetSystemMetrics(SM_CYSCREEN) } - 64,
        );
        let applied = BTreeMap::from([
            ("Resolution".into(), format!("{width}x{height}")),
            ("WindowMode".into(), "Normal".into()),
        ]);
        let (updated, original) = rewrite_game_options(&text, &applied, None);
        anyhow::ensure!(original.len() == applied.len(), "RE9 configuration lacks the expected Resolution and WindowMode keys; no settings changed");
        let backup_dir = crate::config::path()?
            .parent()
            .context("No host config folder")?
            .join("display-backups");
        fs::create_dir_all(&backup_dir)?;
        let backup = backup_dir.join(format!("re9-{}.ini", uuid::Uuid::new_v4()));
        fs::write(&backup, text.as_bytes()).context("Cannot back up RE9 display settings")?;
        replace_file(&path, &updated)?;
        eprintln!(
            "RE9 display profile: windowed {width}x{height}; original settings saved locally"
        );
        Ok(Some(Self {
            path,
            original,
            applied,
        }))
    }
}

impl Drop for DisplayProfileGuard {
    fn drop(&mut self) {
        // Restore only values we still own. Keep unrelated changes and any value
        // the host or game changed during the session.
        match fs::read_to_string(&self.path) {
            Ok(current) => {
                let (restored, changed) =
                    rewrite_game_options(&current, &self.original, Some(&self.applied));
                if !changed.is_empty() {
                    if let Err(error) = replace_file(&self.path, &restored) {
                        eprintln!("Could not restore game display settings; backup is retained: {error:#}");
                    }
                }
            }
            Err(error) => {
                eprintln!("Could not read game display settings for restoration: {error}")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_changes_only_identified_section_and_preserves_other_settings() {
        let source = "[GameOption]\r\nResolution=2560x1440\r\nWindowMode=FullScreen\r\nVolume=80\r\n[Other]\r\nResolution=12\r\n";
        let changes = BTreeMap::from([
            ("Resolution".into(), "1920x1080".into()),
            ("WindowMode".into(), "Normal".into()),
        ]);
        let (updated, old) = rewrite_game_options(source, &changes, None);
        assert!(updated.contains("Volume=80\r\n[Other]\r\nResolution=12"));
        assert!(updated.contains("Resolution=1920x1080\r\nWindowMode=Normal"));
        assert_eq!(
            rewrite_game_options(&updated, &old, Some(&changes)).0,
            source
        );
        let user_changed = updated.replace("WindowMode=Normal", "WindowMode=Borderless");
        let restored = rewrite_game_options(&user_changed, &old, Some(&changes)).0;
        assert!(restored.contains("WindowMode=Borderless"));
        assert!(restored.contains("Resolution=2560x1440"));
    }
}
