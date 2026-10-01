//! Read-only discovery of installed Steam and Epic games.
//!
//! Discovery never publishes or launches a title. A host must choose a local
//! executable. A blank catalog ID creates a private owner installation.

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
    /// Epic's manifest may identify a launchable EXE; Steam does not provide
    /// a safe general mapping from app ID to the real game executable.
    pub suggested_exe: Option<PathBuf>,
}

pub fn discover_games() -> Vec<DetectedGame> {
    let mut games = Vec::new();
    games.extend(discover_steam());
    games.extend(discover_epic());
    games.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    games.dedup_by(|a, b| a.install_dir == b.install_dir);
    games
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
            let title = pairs
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("name"))
                .map(|(_, value)| value.clone());
            let install_dir = pairs
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("installdir"))
                .map(|(_, value)| value.clone());
            let (Some(title), Some(install_dir)) = (title, install_dir) else {
                continue;
            };
            let install_dir = library.join("steamapps/common").join(install_dir);
            if install_dir.is_dir() {
                games.push(DetectedGame {
                    store: "Steam",
                    title,
                    install_dir,
                    suggested_exe: None,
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
            let install_dir = PathBuf::from(data.get("InstallLocation")?.as_str()?);
            if !install_dir.is_dir() {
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
                .filter(|exe| exe.is_file() && is_under(exe, &install_dir));
            Some(DetectedGame {
                store: "Epic Games",
                title,
                install_dir,
                suggested_exe,
            })
        })
        .collect()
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
    use super::{is_under, vdf_pairs};
    use std::path::Path;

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
}
