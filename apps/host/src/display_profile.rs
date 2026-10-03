//! Reversible, identified-game display settings. Unknown games use window capture
//! without guessing at their configuration format.
use anyhow::{Context, Result};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

use crate::config::{LaunchMethod, LaunchStrategy};

pub struct DisplayProfileGuard {
    path: PathBuf,
    original: BTreeMap<String, String>,
    applied: BTreeMap<String, String>,
    kind: DisplayProfileKind,
}

#[derive(Clone, Copy)]
enum DisplayProfileKind {
    Re9,
    Pragmata,
    Sims4,
}

// PRAGMATA stores its display mode twice, in separate sections. Changing only
// GraphicsOption leaves RenderConfig free to restore native borderless 1800p.
fn rewrite_pragmata_options(
    text: &str,
    replacements: &BTreeMap<String, String>,
    expected: Option<&BTreeMap<String, String>>,
) -> Option<(String, BTreeMap<String, String>)> {
    let mut section = String::new();
    let mut counts = BTreeMap::<String, usize>::new();
    let mut original = BTreeMap::new();
    let mut output = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        let trimmed = body.trim().trim_start_matches('\u{feff}');
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed[1..trimmed.len() - 1].to_owned();
        }
        if let Some((key, value)) = trimmed.split_once('=') {
            let qualified = format!("{section}/{key}");
            if let Some(next) = replacements.get(&qualified) {
                *counts.entry(qualified.clone()).or_default() += 1;
                if expected
                    .map(|values| {
                        values
                            .get(&qualified)
                            .is_some_and(|owned| pragmata_setting_matches(&qualified, value, owned))
                    })
                    .unwrap_or(true)
                {
                    original.insert(qualified, value.to_owned());
                    output.push_str(key);
                    output.push('=');
                    output.push_str(next);
                    output.push_str(&line[body.len()..]);
                    continue;
                }
            }
        }
        output.push_str(line);
    }
    if replacements.keys().any(|key| counts.get(key) != Some(&1)) {
        return None;
    }
    Some((output, original))
}

fn pragmata_setting_matches(key: &str, value: &str, owned: &str) -> bool {
    if value == owned {
        return true;
    }
    if key != "RenderConfig/NormalWindowResolution" {
        return false;
    }
    let parse = |text: &str| -> Option<(u32, u32)> {
        let (width, height) = text
            .trim()
            .strip_prefix('(')?
            .strip_suffix(')')?
            .split_once(',')?;
        let width = width.trim().parse::<f64>().ok()?;
        let height = height.trim().parse::<f64>().ok()?;
        (width.is_finite()
            && height.is_finite()
            && width >= 0.0
            && height >= 0.0
            && width <= 16384.0
            && height <= 16384.0
            && width.fract() == 0.0
            && height.fract() == 0.0)
            .then_some((width as u32, height as u32))
    };
    parse(value)
        .zip(parse(owned))
        .is_some_and(|(value, owned)| value == owned)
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

fn rewrite_sims4_options(
    text: &str,
    replacements: &BTreeMap<String, String>,
    expected: Option<&BTreeMap<String, String>>,
) -> Option<(String, BTreeMap<String, String>)> {
    let relevant = replacements
        .keys()
        .chain(expected.into_iter().flat_map(|values| values.keys()))
        .cloned()
        .collect::<BTreeSet<_>>();
    let mut values = BTreeMap::new();
    let mut counts = BTreeMap::<String, usize>::new();
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        let Some((key, value)) = body.split_once('=') else {
            continue;
        };
        let key = key
            .trim()
            .trim_start_matches('\u{feff}')
            .to_ascii_lowercase();
        if relevant.contains(&key) {
            *counts.entry(key.clone()).or_default() += 1;
            values.entry(key).or_insert_with(|| value.trim().to_owned());
        }
    }
    if relevant.iter().any(|key| counts.get(key) != Some(&1))
        || expected.is_some_and(|expected| {
            expected
                .iter()
                .any(|(key, value)| values.get(key) != Some(value))
        })
    {
        return None;
    }

    let mut original = BTreeMap::new();
    let mut output = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        let ending = &line[body.len()..];
        let Some(equal_index) = body.find('=') else {
            output.push_str(line);
            continue;
        };
        let key = body[..equal_index]
            .trim()
            .trim_start_matches('\u{feff}')
            .to_ascii_lowercase();
        let Some(next) = replacements.get(&key) else {
            output.push_str(line);
            continue;
        };
        let value = &body[equal_index + 1..];
        let value_start = value.len() - value.trim_start().len();
        let value_end = value.trim_end().len();
        if value_start > value_end {
            return None;
        }
        let old_value = values.get(&key)?.clone();
        original.insert(key, old_value);
        output.push_str(&body[..=equal_index]);
        output.push_str(&value[..value_start]);
        output.push_str(next);
        output.push_str(&value[value_end..]);
        output.push_str(ending);
    }
    (original.len() == replacements.len()).then_some((output, original))
}

fn replace_file(path: &Path, text: &str) -> Result<()> {
    let temporary = path.with_extension("p2playr-display.tmp");
    fs::write(&temporary, text.as_bytes()).context("Cannot prepare the game's display settings")?;
    fs::rename(&temporary, path).context("Cannot apply the game's display settings")?;
    Ok(())
}

impl DisplayProfileGuard {
    pub(crate) fn is_sims4_target(
        executable: &Path,
        launch_strategy: &LaunchStrategy,
        install_root: Option<&Path>,
    ) -> bool {
        let LaunchMethod::SteamApp { app_id, .. } = &launch_strategy.method else {
            return false;
        };
        if app_id != "1222670"
            || !executable
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("TS4_x64.exe"))
        {
            return false;
        }
        let Some(root) = install_root.and_then(|root| root.canonicalize().ok()) else {
            return false;
        };
        let Some(executable) = executable.canonicalize().ok() else {
            return false;
        };
        let Some(expected_executable) = root
            .join("Game")
            .join("Bin")
            .join("TS4_x64.exe")
            .canonicalize()
            .ok()
        else {
            return false;
        };
        executable.is_file() && executable.starts_with(&root) && executable == expected_executable
    }

    pub fn prepare(
        executable: &Path,
        launch_strategy: &LaunchStrategy,
        install_root: Option<&Path>,
        sims4_already_running: bool,
    ) -> Result<Option<Self>> {
        if executable
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("PRAGMATA.exe"))
        {
            let path = executable
                .parent()
                .context("Game has no folder")?
                .join("config.ini");
            if !path.is_file() {
                return Ok(None);
            }
            let text =
                fs::read_to_string(&path).context("Cannot read PRAGMATA display settings")?;
            let (width, height) = crate::game::capture_dimensions(
                unsafe { GetSystemMetrics(SM_CXSCREEN) } - 24,
                unsafe { GetSystemMetrics(SM_CYSCREEN) } - 64,
            );
            let applied = BTreeMap::from([
                (
                    "GraphicsOption/Resolution".into(),
                    format!("{width}x{height}"),
                ),
                ("GraphicsOption/WindowMode".into(), "Normal".into()),
                ("RenderConfig/WindowMode".into(), "Normal".into()),
                ("RenderConfig/FullScreenMode".into(), "false".into()),
                (
                    "RenderConfig/NormalWindowResolution".into(),
                    format!("({width:.6},{height:.6})"),
                ),
            ]);
            let Some((updated, original)) = rewrite_pragmata_options(&text, &applied, None) else {
                eprintln!("PRAGMATA display profile: unrecognized configuration; using native window capture");
                return Ok(None);
            };
            save_backup("pragmata", &text)?;
            replace_file(&path, &updated)?;
            eprintln!("PRAGMATA display profile: windowed {width}x{height}; original settings saved locally");
            return Ok(Some(Self {
                path,
                original,
                applied,
                kind: DisplayProfileKind::Pragmata,
            }));
        }
        if executable
            .file_name()
            .map(|s| s.to_string_lossy().eq_ignore_ascii_case("re9.exe"))
            .unwrap_or(false)
        {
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
            save_backup("re9", &text)?;
            replace_file(&path, &updated)?;
            eprintln!(
                "RE9 display profile: windowed {width}x{height}; original settings saved locally"
            );
            return Ok(Some(Self {
                path,
                original,
                applied,
                kind: DisplayProfileKind::Re9,
            }));
        }

        if !Self::is_sims4_target(executable, launch_strategy, install_root) {
            return Ok(None);
        }
        anyhow::ensure!(
            !sims4_already_running,
            "The Sims 4 is already running; its display settings were not changed"
        );
        let Some(user_dirs) = directories::UserDirs::new() else {
            return Ok(None);
        };
        let Some(documents) = user_dirs.document_dir() else {
            return Ok(None);
        };
        let path = documents
            .join("Electronic Arts")
            .join("The Sims 4")
            .join("Options.ini");
        if !path.is_file() {
            return Ok(None);
        }
        prepare_sims4_file(path, display_backup_dir()?, false)
    }
}

fn save_backup(prefix: &str, text: &str) -> Result<()> {
    let backup_dir = display_backup_dir()?;
    save_backup_to(&backup_dir, prefix, text)
}

fn display_backup_dir() -> Result<PathBuf> {
    Ok(crate::config::path()?
        .parent()
        .context("No host config folder")?
        .join("display-backups"))
}

fn save_backup_to(backup_dir: &Path, prefix: &str, text: &str) -> Result<()> {
    fs::create_dir_all(&backup_dir)?;
    let backup = backup_dir.join(format!("{prefix}-{}.ini", uuid::Uuid::new_v4()));
    fs::write(&backup, text.as_bytes()).context("Cannot back up game display settings")
}

fn prepare_sims4_file(
    path: PathBuf,
    backup_dir: PathBuf,
    already_running: bool,
) -> Result<Option<DisplayProfileGuard>> {
    anyhow::ensure!(
        !already_running,
        "The Sims 4 is already running; its display settings were not changed"
    );
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).context("Cannot read Sims 4 display settings")?;
    let expected = BTreeMap::from([
        ("fullscreen".into(), "1".into()),
        ("windowedfullscreen".into(), "0".into()),
    ]);
    let applied = BTreeMap::from([("windowedfullscreen".into(), "1".into())]);
    let Some((updated, original)) = rewrite_sims4_options(&text, &applied, Some(&expected)) else {
        return Ok(None);
    };
    if updated == text {
        return Ok(None);
    }
    save_backup_to(&backup_dir, "sims4", &text)?;
    replace_file(&path, &updated)?;
    eprintln!("Sims 4 display profile: windowed fullscreen; original settings saved locally");
    Ok(Some(DisplayProfileGuard {
        path,
        original,
        applied,
        kind: DisplayProfileKind::Sims4,
    }))
}

impl Drop for DisplayProfileGuard {
    fn drop(&mut self) {
        // Restore only values we still own. Keep unrelated changes and any value
        // the host or game changed during the session.
        match fs::read_to_string(&self.path) {
            Ok(current) => {
                let (restored, changed) = match self.kind {
                    DisplayProfileKind::Re9 => {
                        rewrite_game_options(&current, &self.original, Some(&self.applied))
                    }
                    DisplayProfileKind::Sims4 => {
                        rewrite_sims4_options(&current, &self.original, Some(&self.applied))
                            .unwrap_or_else(|| (current.clone(), BTreeMap::new()))
                    }
                    DisplayProfileKind::Pragmata => {
                        rewrite_pragmata_options(&current, &self.original, Some(&self.applied))
                            .unwrap_or_else(|| (current.clone(), BTreeMap::new()))
                    }
                };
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
    use crate::config::LAUNCH_STRATEGY_VERSION;

    #[test]
    fn pragmata_profile_changes_both_sections_and_restores_game_formatted_owned_values() {
        let source = "[RenderConfig]\r\nWindowMode=Borderless\r\nNormalWindowResolution=(0.000000,0.000000)\r\nFullScreenMode=false\r\n[GraphicsOption]\r\nResolution=2880x1800\r\nWindowMode=Borderless\r\nTextureQuality=HIGHEST_3\r\n[Other]\r\nWindowMode=Untouched\r\n";
        let changes = BTreeMap::from([
            ("RenderConfig/WindowMode".into(), "Normal".into()),
            (
                "RenderConfig/NormalWindowResolution".into(),
                "(1920.000000,1080.000000)".into(),
            ),
            ("RenderConfig/FullScreenMode".into(), "false".into()),
            ("GraphicsOption/Resolution".into(), "1920x1080".into()),
            ("GraphicsOption/WindowMode".into(), "Normal".into()),
        ]);
        let (updated, original) = rewrite_pragmata_options(source, &changes, None).unwrap();
        assert_eq!(original.len(), changes.len());
        assert!(updated.contains("TextureQuality=HIGHEST_3\r\n[Other]\r\nWindowMode=Untouched"));
        assert_eq!(
            rewrite_pragmata_options(&updated, &original, Some(&changes))
                .unwrap()
                .0,
            source
        );
        let game_reformatted = updated.replace("(1920.000000,1080.000000)", "(1920,1080)");
        assert_eq!(
            rewrite_pragmata_options(&game_reformatted, &original, Some(&changes))
                .unwrap()
                .0,
            source
        );
        let user_changed = updated.replace("Resolution=1920x1080", "Resolution=1280x720");
        let restored = rewrite_pragmata_options(&user_changed, &original, Some(&changes))
            .unwrap()
            .0;
        assert!(restored.contains("Resolution=1280x720"));
        assert!(
            restored.contains("[GraphicsOption]\r\nResolution=1280x720\r\nWindowMode=Borderless")
        );
        assert!(rewrite_pragmata_options(
            &format!("{source}[GraphicsOption]\r\nResolution=1x1\r\n"),
            &changes,
            None
        )
        .is_none());
        assert!(rewrite_pragmata_options(
            "[GraphicsOption]\nWindowMode=Borderless\n",
            &changes,
            None
        )
        .is_none());
    }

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

    #[test]
    fn sims4_ini_rewrite_handles_spacing_and_preserves_unrelated_display_settings() {
        let source = "\u{feff}[options]\r\nResolutionHeight = 1200\r\nResolutionWidth = 1920\r\nFullscreen = 1\r\nWindowedFullscreen = 0\r\nVolume = 80\r\n";
        let expected = BTreeMap::from([
            ("fullscreen".into(), "1".into()),
            ("windowedfullscreen".into(), "0".into()),
        ]);
        let applied = BTreeMap::from([("windowedfullscreen".into(), "1".into())]);

        let (updated, original) = rewrite_sims4_options(source, &applied, Some(&expected)).unwrap();

        assert_eq!(
            original,
            BTreeMap::from([("windowedfullscreen".into(), "0".into())])
        );
        assert!(updated.contains("ResolutionHeight = 1200\r\nResolutionWidth = 1920"));
        assert!(updated.contains("Fullscreen = 1\r\nWindowedFullscreen = 1\r\nVolume = 80"));
        assert_eq!(
            rewrite_sims4_options(&updated, &original, Some(&applied))
                .unwrap()
                .0,
            source
        );
    }

    #[test]
    fn sims4_ini_rewrite_rejects_duplicate_missing_or_unexpected_mode_keys() {
        let applied = BTreeMap::from([("windowedfullscreen".into(), "1".into())]);
        let expected = BTreeMap::from([
            ("fullscreen".into(), "1".into()),
            ("windowedfullscreen".into(), "0".into()),
        ]);
        let duplicate = "fullscreen=1\nwindowedfullscreen=0\nFullscreen=1\n";
        let missing = "fullscreen=1\n";
        let different_mode = "fullscreen=0\nwindowedfullscreen=0\n";

        assert!(rewrite_sims4_options(duplicate, &applied, Some(&expected)).is_none());
        assert!(rewrite_sims4_options(missing, &applied, Some(&expected)).is_none());
        assert!(rewrite_sims4_options(different_mode, &applied, Some(&expected)).is_none());
    }

    #[test]
    fn sims4_target_requires_steam_identity_and_the_expected_canonical_exe() {
        let base = test_dir("sims4-target");
        let install_root = base.join("The Sims 4");
        let exe = install_root.join("Game/Bin/TS4_x64.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"test").unwrap();
        let strategy = LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::SteamApp {
                app_id: "1222670".into(),
                launcher_exe: None,
            },
        };
        let wrong_app = LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::SteamApp {
                app_id: "570".into(),
                launcher_exe: None,
            },
        };
        let custom = LaunchStrategy::default();

        assert!(DisplayProfileGuard::is_sims4_target(
            &exe,
            &strategy,
            Some(&install_root)
        ));
        assert!(!DisplayProfileGuard::is_sims4_target(
            &exe,
            &wrong_app,
            Some(&install_root)
        ));
        assert!(!DisplayProfileGuard::is_sims4_target(
            &exe,
            &custom,
            Some(&install_root)
        ));
        assert!(!DisplayProfileGuard::is_sims4_target(&exe, &strategy, None));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sims4_guard_refuses_running_game_and_restores_only_values_it_still_owns() {
        let base = test_dir("sims4-guard");
        let path = base.join("Documents/Electronic Arts/The Sims 4/Options.ini");
        let backups = base.join("backups");
        let source = "[options]\r\nresolutionheight = 1200\r\nresolutionwidth = 1920\r\nfullscreen = 1\r\nwindowedfullscreen = 0\r\nvolume = 80\r\n";
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, source).unwrap();

        assert!(prepare_sims4_file(path.clone(), backups.clone(), true).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), source);
        assert!(!backups.exists());

        let guard = prepare_sims4_file(path.clone(), backups.clone(), false)
            .unwrap()
            .unwrap();
        let profiled = std::fs::read_to_string(&path).unwrap();
        assert!(profiled.contains("windowedfullscreen = 1"));
        assert!(profiled.contains("resolutionheight = 1200\r\nresolutionwidth = 1920"));
        assert_eq!(std::fs::read_dir(&backups).unwrap().count(), 1);
        std::fs::write(&path, profiled.replace("volume = 80", "volume = 77")).unwrap();
        drop(guard);
        let restored = std::fs::read_to_string(&path).unwrap();
        assert!(restored.contains("windowedfullscreen = 0"));
        assert!(restored.contains("volume = 77"));

        let guard = prepare_sims4_file(path.clone(), backups, false)
            .unwrap()
            .unwrap();
        let profiled = std::fs::read_to_string(&path).unwrap();
        std::fs::write(
            &path,
            profiled.replace("windowedfullscreen = 1", "windowedfullscreen = 2"),
        )
        .unwrap();
        drop(guard);
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("windowedfullscreen = 2"));
        std::fs::remove_dir_all(base).unwrap();
    }

    fn test_dir(label: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("p2playr-{label}-{}-{nonce}", std::process::id()))
    }
}
