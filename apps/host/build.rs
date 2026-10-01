fn main() {
    println!("cargo:rerun-if-env-changed=P2PLAY_BUILD_ID");

    let requested = std::env::var("P2PLAY_BUILD_ID").unwrap_or_default();
    let valid = !requested.is_empty()
        && requested.len() <= 128
        && requested
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "._-".contains(character));
    let build_id = if valid { requested.as_str() } else { "unknown" };
    println!("cargo:rustc-env=P2PLAY_BUILD_ID={build_id}");
}
