//! Read-only discovery of installed Steam and Epic games.
//!
//! Discovery never publishes or launches a title. A host must choose the
//! executable used to identify/capture the actual game process.

use crate::config::{LaunchMethod, LaunchStrategy, LAUNCH_STRATEGY_VERSION};
use serde_json::Value;
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedGame {
    pub store: &'static str,
    pub title: String,
    pub install_dir: PathBuf,
    /// A safe manifest-provided or uniquely identified game executable.
    pub suggested_exe: Option<PathBuf>,
    pub launch_strategy: LaunchStrategy,
}

pub fn discover_games() -> Vec<DetectedGame> {
    let mut games = Vec::new();
    games.extend(discover_steam());
    games.extend(discover_epic());
    games.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    deduplicate_detected_games(&mut games);
    games
}

fn deduplicate_detected_games(games: &mut Vec<DetectedGame>) {
    let mut seen = BTreeSet::new();
    games.retain(|game| {
        let store_identity = match &game.launch_strategy.method {
            LaunchMethod::SteamApp { app_id, .. } => format!("steam:{app_id}"),
            LaunchMethod::EpicApp {
                namespace,
                catalog_item_id,
                app_name,
                ..
            } => format!("epic:{namespace}:{catalog_item_id}:{app_name}"),
            LaunchMethod::CustomExe => format!("{}:{}", game.store, game.title),
        }
        .to_lowercase();
        let install_path = normalized_install_path(&game.install_dir);
        seen.insert((game.store.to_lowercase(), store_identity, install_path))
    });
}

fn normalized_install_path(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical
        .to_string_lossy()
        .replace('/', "\\")
        .to_lowercase()
}

fn discover_steam() -> Vec<DetectedGame> {
    let mut roots = BTreeSet::new();
    if let Some(program_files) = env::var_os("ProgramFiles(x86)") {
        roots.insert(PathBuf::from(program_files).join("Steam"));
    }
    if let Some(program_files) = env::var_os("ProgramFiles") {
        roots.insert(PathBuf::from(program_files).join("Steam"));
    }
    if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
        roots.insert(PathBuf::from(local_app_data).join("Steam"));
    }
    // Steam is frequently installed outside Program Files (including on
    // secondary drives). Registry discovery is read-only and complements the
    // standard locations above.
    for key in steam_registry_keys() {
        for value in ["SteamPath", "InstallPath"] {
            if let Some(path) = registry_string(key, value) {
                roots.insert(PathBuf::from(path));
            }
        }
        if let Some(exe) = registry_string(key, "SteamExe") {
            if let Some(parent) = Path::new(&exe).parent() {
                roots.insert(parent.to_path_buf());
            }
        }
    }

    let launcher_exe = steam_launcher_exe();

    let mut libraries = BTreeSet::new();
    for root in roots {
        let library_file = root.join("steamapps/libraryfolders.vdf");
        if root.join("steamapps").is_dir() {
            libraries.insert(root.clone());
        }
        if let Ok(contents) = fs::read_to_string(library_file) {
            for (key, value) in vdf_pairs(&contents) {
                if key.eq_ignore_ascii_case("path") {
                    let path = PathBuf::from(value.replace("\\\\", "\\"));
                    if path.join("steamapps").is_dir() {
                        libraries.insert(path);
                    }
                }
            }
        }
    }

    let mut games = Vec::new();
    for library in libraries {
        let apps_dir = library.join("steamapps");
        let Ok(entries) = fs::read_dir(apps_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !name.starts_with("appmanifest_") || !name.ends_with(".acf") {
                continue;
            }
            let Ok(contents) = fs::read_to_string(&path) else {
                continue;
            };
            let pairs = vdf_pairs(&contents);
            let app_id = steam_app_id(name, &pairs);
            let title = pairs
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("name"))
                .map(|(_, value)| value.clone());
            let install_dir = pairs
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("installdir"))
                .map(|(_, value)| value.clone());
            let (Some(title), Some(install_dir), Some(app_id)) = (title, install_dir, app_id)
            else {
                continue;
            };
            let install_dir = library.join("steamapps/common").join(install_dir);
            if install_dir.is_dir() && is_discoverable_game("Steam", &title, &app_id) {
                let suggested_exe = suggested_steam_exe(&app_id, &install_dir)
                    .or_else(|| unique_plausible_exe(&install_dir));
                games.push(DetectedGame {
                    store: "Steam",
                    title,
                    install_dir,
                    suggested_exe,
                    launch_strategy: LaunchStrategy {
                        version: LAUNCH_STRATEGY_VERSION,
                        method: LaunchMethod::SteamApp {
                            app_id,
                            launcher_exe: launcher_exe.clone(),
                        },
                    },
                });
            }
        }
    }
    games
}

fn discover_epic() -> Vec<DetectedGame> {
    let Some(program_data) = env::var_os("PROGRAMDATA") else {
        return Vec::new();
    };
    let manifests = PathBuf::from(program_data)
        .join("Epic")
        .join("EpicGamesLauncher")
        .join("Data")
        .join("Manifests");
    let Ok(entries) = fs::read_dir(manifests) else {
        return Vec::new();
    };

    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.extension()?.to_str()?.eq_ignore_ascii_case("item") {
                return None;
            }
            let data: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
            let title = data
                .get("DisplayName")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())?
                .to_owned();
            let app_name = data
                .get("AppName")
                .and_then(Value::as_str)
                .filter(|name| is_valid_epic_identity(name))?
                .to_owned();
            let namespace = data
                .get("CatalogNamespace")
                .and_then(Value::as_str)
                .filter(|name| is_valid_epic_identity(name))?
                .to_owned();
            let catalog_item_id = data
                .get("CatalogItemId")
                .and_then(Value::as_str)
                .filter(|name| is_valid_epic_identity(name))?
                .to_owned();
            let install_dir = PathBuf::from(data.get("InstallLocation")?.as_str()?);
            if !install_dir.is_dir() || !is_discoverable_game("Epic Games", &title, "") {
                return None;
            }
            let suggested_exe = data
                .get("LaunchExecutable")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|exe| {
                    let exe = Path::new(exe);
                    if exe.is_absolute() {
                        exe.to_path_buf()
                    } else {
                        install_dir.join(exe)
                    }
                })
                .filter(|exe| exe.is_file() && is_under(exe, &install_dir))
                .or_else(|| unique_plausible_exe(&install_dir));
            Some(DetectedGame {
                store: "Epic Games",
                title,
                install_dir,
                suggested_exe,
                launch_strategy: LaunchStrategy {
                    version: LAUNCH_STRATEGY_VERSION,
                    method: LaunchMethod::EpicApp {
                        launch_uri: epic_shortcut_uri(&namespace, &catalog_item_id, &app_name),
                        namespace,
                        catalog_item_id,
                        app_name,
                    },
                },
            })
        })
        .collect()
}

fn is_discoverable_game(store: &str, title: &str, app_id: &str) -> bool {
    let title = title.trim().to_ascii_lowercase();
    if title.contains("valorant") || title.contains("fortnite") {
        return false;
    }
    if store.eq_ignore_ascii_case("steam")
        && (app_id == "230410"
            || app_id == "228980"
            || title.contains("warframe")
            || title.contains("steamworks common redistributables"))
    {
        return false;
    }
    true
}

fn suggested_steam_exe(app_id: &str, install_dir: &Path) -> Option<PathBuf> {
    if app_id != "1222670" {
        return None;
    }
    let candidate = install_dir.join("Game").join("Bin").join("TS4_x64.exe");
    (candidate.is_file() && is_under(&candidate, install_dir)).then_some(candidate)
}

fn unique_plausible_exe(install_dir: &Path) -> Option<PathBuf> {
    let canonical_root = install_dir.canonicalize().ok()?;
    let mut pending = vec![(canonical_root.clone(), 0usize)];
    let mut candidate = None;
    while let Some((directory, depth)) = pending.pop() {
        let entries = fs::read_dir(&directory).ok()?;
        let mut entries = entries.flatten().collect::<Vec<_>>();
        entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_ascii_lowercase());
        for entry in entries {
            let file_type = entry.file_type().ok()?;
            let path = entry.path();
            if file_type.is_dir() {
                if depth < 3 {
                    pending.push((path, depth + 1));
                }
                continue;
            }
            if !file_type.is_file()
                || !path
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
                || is_non_game_executable(&path)
                || !is_under(&path, &canonical_root)
            {
                continue;
            }
            if candidate.is_some() {
                return None;
            }
            candidate = Some(path);
        }
    }
    candidate
}

fn is_non_game_executable(path: &Path) -> bool {
    let Some(name) = path.file_stem().and_then(|name| name.to_str()) else {
        return true;
    };
    let name = name.to_ascii_lowercase();
    [
        "crash",
        "uninstall",
        "unins",
        "installer",
        "setup",
        "launcher",
        "bootstrap",
        "support",
        "crashpad",
        "updater",
        "redist",
    ]
    .iter()
    .any(|marker| name.contains(marker))
}

fn is_under(path: &Path, root: &Path) -> bool {
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    path.starts_with(root)
}

fn is_numeric_id(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn steam_app_id(filename: &str, pairs: &[(String, String)]) -> Option<String> {
    let filename_id = filename
        .strip_prefix("appmanifest_")?
        .strip_suffix(".acf")?;
    if !is_numeric_id(filename_id) {
        return None;
    }
    match pairs
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("appid"))
        .map(|(_, value)| value.as_str())
    {
        Some(manifest_id) if manifest_id == filename_id && is_numeric_id(manifest_id) => {
            Some(manifest_id.to_owned())
        }
        Some(_) => None,
        None => Some(filename_id.to_owned()),
    }
}

fn is_valid_epic_identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn registry_string(key: &str, value: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_SZ,
    };
    let (hive, subkey): (HKEY, &str) = if let Some(subkey) = key.strip_prefix("HKCU\\") {
        (HKEY_CURRENT_USER, subkey)
    } else if let Some(subkey) = key.strip_prefix("HKLM\\") {
        (HKEY_LOCAL_MACHINE, subkey)
    } else {
        return None;
    };
    let subkey: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let value_name: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let mut opened = std::ptr::null_mut();
    if unsafe { RegOpenKeyExW(hive, subkey.as_ptr(), 0, KEY_READ, &mut opened) } != 0 {
        return None;
    }
    let mut kind = 0;
    let mut byte_count = 0;
    let query_size = unsafe {
        RegQueryValueExW(
            opened,
            value_name.as_ptr(),
            std::ptr::null(),
            &mut kind,
            std::ptr::null_mut(),
            &mut byte_count,
        )
    };
    if query_size != 0 || kind != REG_SZ || byte_count < 2 || byte_count > 65536 {
        unsafe { RegCloseKey(opened) };
        return None;
    }
    let mut bytes = vec![0u8; byte_count as usize];
    let read_result = unsafe {
        RegQueryValueExW(
            opened,
            value_name.as_ptr(),
            std::ptr::null(),
            &mut kind,
            bytes.as_mut_ptr(),
            &mut byte_count,
        )
    };
    unsafe { RegCloseKey(opened) };
    if read_result != 0 || kind != REG_SZ || byte_count < 2 || byte_count > bytes.len() as u32 {
        return None;
    }
    let text = bytes[..byte_count as usize]
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .take_while(|unit| *unit != 0)
        .collect::<Vec<_>>();
    let value = String::from_utf16(&text).ok()?;
    (!value.trim().is_empty()).then_some(value)
}

fn steam_registry_keys() -> [&'static str; 3] {
    [
        r"HKCU\Software\Valve\Steam",
        r"HKLM\Software\Valve\Steam",
        r"HKLM\Software\WOW6432Node\Valve\Steam",
    ]
}

fn steam_launcher_exe() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for key in steam_registry_keys() {
        if let Some(path) = registry_string(key, "SteamExe") {
            candidates.push(PathBuf::from(path));
        }
        for value in ["SteamPath", "InstallPath"] {
            if let Some(path) = registry_string(key, value) {
                candidates.push(PathBuf::from(path).join("steam.exe"));
            }
        }
    }
    if let Some(program_files) = env::var_os("ProgramFiles(x86)") {
        candidates.push(PathBuf::from(program_files).join("Steam/steam.exe"));
    }
    if let Some(program_files) = env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(program_files).join("Steam/steam.exe"));
    }
    if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app_data).join("Steam/steam.exe"));
    }
    candidates.into_iter().find_map(|path| {
        if !path
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("steam.exe"))
            || !path.is_file()
            || !path
                .parent()
                .is_some_and(|parent| parent.join("steamapps").is_dir())
        {
            return None;
        }
        path.canonicalize().ok()
    })
}

fn epic_shortcut_uri(namespace: &str, catalog_item_id: &str, app_name: &str) -> Option<String> {
    let mut roots = Vec::new();
    if let Some(program_data) = env::var_os("PROGRAMDATA") {
        roots.push(PathBuf::from(program_data));
    }
    if let Some(app_data) = env::var_os("APPDATA") {
        roots.push(PathBuf::from(app_data));
    }
    for root in roots {
        let shortcuts = root
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Epic Games");
        let Ok(entries) = fs::read_dir(shortcuts) else {
            continue;
        };
        for entry in entries.flatten().take(256) {
            let path = entry.path();
            if !path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("url"))
            {
                continue;
            }
            let Ok(contents) = fs::read_to_string(path) else {
                continue;
            };
            for line in contents.lines() {
                let Some((key, uri)) = line.split_once('=') else {
                    continue;
                };
                if key.trim().eq_ignore_ascii_case("URL")
                    && crate::config::valid_epic_shortcut_uri(
                        uri.trim(),
                        namespace,
                        catalog_item_id,
                        app_name,
                    )
                {
                    return Some(uri.trim().to_owned());
                }
            }
        }
    }
    None
}

fn vdf_pairs(input: &str) -> Vec<(String, String)> {
    let tokens = vdf_tokens(input);
    tokens
        .windows(2)
        .filter_map(|pair| {
            let (key, value) = (&pair[0], &pair[1]);
            if key != "{" && key != "}" && value != "{" && value != "}" {
                Some((key.clone(), value.clone()))
            } else {
                None
            }
        })
        .collect()
}

fn vdf_tokens(input: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut chars = input.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            '{' | '}' => result.push(character.to_string()),
            '/' if chars.peek() == Some(&'/') => {
                chars.next();
                for next in chars.by_ref() {
                    if next == '\n' {
                        break;
                    }
                }
            }
            '"' => {
                let mut token = String::new();
                while let Some(next) = chars.next() {
                    match next {
                        '"' => break,
                        '\\' => match chars.next() {
                            Some(escaped) => token.push(escaped),
                            None => break,
                        },
                        _ => token.push(next),
                    }
                }
                result.push(token);
            }
            whitespace if whitespace.is_whitespace() => {}
            _ => {
                let mut token = String::from(character);
                while let Some(next) = chars.peek() {
                    if next.is_whitespace() || *next == '{' || *next == '}' {
                        break;
                    }
                    token.push(chars.next().expect("peeked token character"));
                }
                result.push(token);
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{
        deduplicate_detected_games, is_discoverable_game, is_numeric_id, is_under,
        is_valid_epic_identity, steam_app_id, suggested_steam_exe, unique_plausible_exe, vdf_pairs,
        DetectedGame,
    };
    use crate::config::{LaunchMethod, LaunchStrategy, LAUNCH_STRATEGY_VERSION};
    use std::path::{Path, PathBuf};

    #[test]
    fn steam_vdf_parser_reads_nested_paths_and_install_dirs() {
        let parsed = vdf_pairs(
            r#"
            "libraryfolders" {
              "0" { "path" "C:\\Steam" }
            }
            "AppState" { "name" "A \\"quoted\\" title" "installdir" "Example Game" }
            "#,
        );
        assert!(parsed
            .iter()
            .any(|(key, value)| key == "path" && value == r"C:\Steam"));
        assert!(parsed
            .iter()
            .any(|(key, value)| key == "installdir" && value == "Example Game"));
    }

    #[test]
    fn exe_must_resolve_inside_the_detected_game_folder() {
        let root = std::env::temp_dir().join(format!("p2play-discovery-{}", std::process::id()));
        let game = root.join("Game");
        std::fs::create_dir_all(&game).unwrap();
        let exe = game.join("game.exe");
        std::fs::write(&exe, b"test").unwrap();
        assert!(is_under(&exe, &game));
        assert!(!is_under(&exe, Path::new("C:\\not-a-game-folder")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn launcher_identities_are_retained_only_when_valid() {
        assert!(is_numeric_id("230410"));
        assert!(!is_numeric_id("230410?run"));
        assert!(is_valid_epic_identity("ExampleApp_01-x"));
        assert!(!is_valid_epic_identity("../ExampleApp"));
    }

    #[test]
    fn known_online_and_runtime_entries_are_excluded_without_excluding_other_steam_games() {
        assert!(!is_discoverable_game("Steam", "Warframe", "230410"));
        assert!(!is_discoverable_game("Steam", "Different title", "230410"));
        assert!(!is_discoverable_game(
            "Steam",
            "Steamworks Common Redistributables",
            "228980"
        ));
        assert!(!is_discoverable_game("Steam", "VALORANT", "999"));
        assert!(!is_discoverable_game("Epic Games", "Fortnite", ""));
        assert!(is_discoverable_game(
            "Steam",
            "A game not on the deny list",
            "999"
        ));
    }

    #[test]
    fn sims_four_suggestion_requires_the_expected_exe_inside_its_install_root() {
        let root =
            std::env::temp_dir().join(format!("p2playr-sims-suggestion-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Game/Bin")).unwrap();
        assert_eq!(suggested_steam_exe("1222670", &root), None);

        let expected = root.join("Game/Bin/TS4_x64.exe");
        std::fs::write(&expected, b"test").unwrap();
        assert_eq!(suggested_steam_exe("1222670", &root), Some(expected));
        assert_eq!(suggested_steam_exe("570", &root), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn generic_exe_suggestion_is_unique_bounded_and_skips_support_programs() {
        let root =
            std::env::temp_dir().join(format!("p2playr-exe-heuristic-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let game_exe = root.join("Binaries/GameClient.exe");
        let deep_exe = root.join("a/b/c/d/too_deep.exe");
        std::fs::create_dir_all(game_exe.parent().unwrap()).unwrap();
        std::fs::create_dir_all(deep_exe.parent().unwrap()).unwrap();
        std::fs::write(&game_exe, b"game").unwrap();
        std::fs::write(root.join("crash_reporter.exe"), b"support").unwrap();
        std::fs::write(root.join("setup.exe"), b"installer").unwrap();
        std::fs::write(&deep_exe, b"too deep").unwrap();

        assert_eq!(
            unique_plausible_exe(&root),
            Some(game_exe.canonicalize().unwrap())
        );
        let second_game_exe = root.join("Bin/AnotherGame.exe");
        std::fs::create_dir_all(second_game_exe.parent().unwrap()).unwrap();
        std::fs::write(second_game_exe, b"game").unwrap();
        assert_eq!(unique_plausible_exe(&root), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn steam_manifest_app_identity_must_match_its_installed_manifest_filename() {
        let correct = vec![("appid".to_owned(), "230410".to_owned())];
        assert_eq!(
            steam_app_id("appmanifest_230410.acf", &correct).as_deref(),
            Some("230410")
        );
        let mismatched = vec![("appid".to_owned(), "570".to_owned())];
        assert_eq!(steam_app_id("appmanifest_230410.acf", &mismatched), None);
        assert_eq!(steam_app_id("appmanifest_../../x.acf", &[]), None);
    }

    #[test]
    fn duplicate_store_games_ignore_path_case_and_separator_spelling() {
        let root = std::env::temp_dir()
            .join(format!("p2playr-dedup-probe-{}", std::process::id()))
            .join("Warframe");
        let variant = PathBuf::from(
            root.to_string_lossy()
                .replace('\\', "/")
                .to_ascii_uppercase(),
        );
        let game = |install_dir: PathBuf, app_id: &str| DetectedGame {
            store: "Steam",
            title: "Warframe".into(),
            install_dir,
            suggested_exe: None,
            launch_strategy: LaunchStrategy {
                version: LAUNCH_STRATEGY_VERSION,
                method: LaunchMethod::SteamApp {
                    app_id: app_id.into(),
                    launcher_exe: None,
                },
            },
        };
        let mut games = vec![
            game(root.clone(), "230410"),
            game(variant, "230410"),
            game(root.with_file_name("Warframe copy"), "230410"),
            game(root, "570"),
        ];

        deduplicate_detected_games(&mut games);

        assert_eq!(games.len(), 3);
        assert!(games.iter().any(|game| {
            matches!(&game.launch_strategy.method, LaunchMethod::SteamApp { app_id, .. } if app_id == "230410")
                && game.install_dir.ends_with("Warframe copy")
        }));
        assert!(games.iter().any(|game| {
            matches!(&game.launch_strategy.method, LaunchMethod::SteamApp { app_id, .. } if app_id == "570")
        }));
    }
}
