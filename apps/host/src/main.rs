#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod app;
#[cfg(windows)]
mod audio;
#[cfg(windows)]
mod camera_motion;
#[cfg(windows)]
mod config;
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod discovery;
#[cfg(windows)]
mod display_profile;
#[cfg(windows)]
mod game;
#[cfg(windows)]
mod input;
#[cfg(windows)]
mod local_stream;
#[cfg(windows)]
mod media;
#[cfg(windows)]
mod power;
#[cfg(windows)]
mod relay;
#[cfg(windows)]
mod stream_quality;
#[cfg(windows)]
mod rtc;
#[cfg(windows)]
mod window_target;

#[cfg(windows)]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    install_dtls_diagnostic_logger();
    prepare_standard_handles();
    unsafe {
        windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
            windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        );
    }
    if std::env::args_os().len() == 1 {
        return tokio::task::block_in_place(|| desktop::run(tokio::runtime::Handle::current()));
    }
    let mut arguments = std::env::args_os().skip(1);
    if let Some(argument) = arguments.next() {
        if arguments.next().is_none() {
            if let Some(uri) = argument.to_str() {
                if app::is_pairing_uri_argument(uri) {
                    return match app::pair_from_uri(uri).await {
                        Ok(()) => tokio::task::block_in_place(|| {
                            desktop::run(tokio::runtime::Handle::current())
                        }),
                        Err(error) => {
                            show_pairing_error(&format!("Could not connect this PC. Create a fresh pairing link in the dashboard and try again.\n\n{error:#}"));
                            Err(error)
                        }
                    };
                }
            }
        }
    }
    app::run().await
}

#[cfg(windows)]
const DTLS_LOG_TARGET: &str = "webrtc::peer_connection::peer_connection_internal";
#[cfg(windows)]
const DTLS_LOG_PREFIX: &str = "Failed to start manager dtls:";

#[cfg(windows)]
struct DtlsDiagnosticLogger;

#[cfg(windows)]
static DTLS_DIAGNOSTIC_LOGGER: DtlsDiagnosticLogger = DtlsDiagnosticLogger;

#[cfg(windows)]
impl log::Log for DtlsDiagnosticLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.target() == DTLS_LOG_TARGET && metadata.level() == log::Level::Warn
    }

    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let message = record.args().to_string();
        let Some(detail) = filtered_dtls_detail(record.target(), record.level(), &message) else {
            return;
        };
        let class = classify_dtls_error(detail);
        let safe_detail = sanitize_dtls_detail(detail);
        eprintln!("WebRTC DTLS start error class={class} detail=\"{safe_detail}\"");
    }

    fn flush(&self) {}
}

#[cfg(windows)]
fn filtered_dtls_detail<'a>(target: &str, level: log::Level, message: &'a str) -> Option<&'a str> {
    if target != DTLS_LOG_TARGET || level != log::Level::Warn {
        return None;
    }
    message.strip_prefix(DTLS_LOG_PREFIX).map(str::trim)
}

#[cfg(windows)]
fn install_dtls_diagnostic_logger() {
    if log::set_logger(&DTLS_DIAGNOSTIC_LOGGER).is_ok() {
        // Only this pinned warning is surfaced by the logger below. All other
        // targets and levels remain filtered, so SDP and ICE credentials never
        // enter the host log through the log facade.
        log::set_max_level(log::LevelFilter::Warn);
    }
}

#[cfg(windows)]
fn classify_dtls_error(detail: &str) -> &'static str {
    let detail = safe_error_prefix(detail).to_ascii_lowercase();
    if detail.contains("timeout")
        || detail.contains("timed out")
        || detail.contains("deadline exceeded")
    {
        "io_timeout"
    } else if detail.contains("certificate") || detail.contains("fingerprint") {
        "certificate_verification"
    } else if detail.contains("srtp") || detail.contains("protection profile") {
        "srtp_negotiation"
    } else if detail.contains("cipher") {
        "cipher_suite_negotiation"
    } else if detail.contains("alert") {
        "peer_alert"
    } else if detail.contains("connection closed") || detail.contains("conn is closed") {
        "connection_closed"
    } else if detail.contains("reset")
        || detail.contains("refused")
        || detail.contains("unreachable")
        || detail.contains("io error")
    {
        "network_io"
    } else if detail.contains("protocol")
        || detail.contains("invalid packet")
        || detail.contains("invalid content")
        || detail.contains("invalid mac")
        || detail.contains("verify data")
    {
        "protocol_error"
    } else if detail.contains("handshake") {
        "handshake_error"
    } else if detail.contains("cancel") || detail.contains("context canceled") {
        "cancelled"
    } else {
        "unknown"
    }
}

#[cfg(windows)]
fn sanitize_dtls_detail(detail: &str) -> String {
    let detail = safe_error_prefix(detail);
    const SAFE_WORDS: &[&str] = &[
        "aborted",
        "alert",
        "algorithm",
        "available",
        "certificate",
        "cipher",
        "client",
        "closed",
        "connection",
        "context",
        "deadline",
        "error",
        "failed",
        "fatal",
        "fingerprint",
        "handshake",
        "invalid",
        "io",
        "length",
        "matching",
        "missing",
        "network",
        "no",
        "not",
        "operation",
        "packet",
        "peer",
        "profile",
        "protocol",
        "route",
        "read",
        "refused",
        "remote",
        "reset",
        "response",
        "srtp",
        "suite",
        "timeout",
        "timed",
        "unreachable",
        "unsupported",
        "verify",
        "version",
        "write",
    ];
    let mut safe_words = Vec::new();
    for word in detail.split(|character: char| !character.is_ascii_alphanumeric()) {
        if word.is_empty() || word.chars().any(|character| character.is_ascii_digit()) {
            continue;
        }
        let word = word.to_ascii_lowercase();
        if SAFE_WORDS.contains(&word.as_str()) && !safe_words.contains(&word) {
            safe_words.push(word);
        }
    }
    let mut result = safe_words.join(" ");
    result.truncate(120);
    if result.is_empty() {
        "no safe detail".to_owned()
    } else {
        result
    }
}

#[cfg(windows)]
fn safe_error_prefix(detail: &str) -> &str {
    const SENSITIVE_MARKERS: &[&str] = &[
        "authorization=",
        "credential=",
        "password=",
        "secret=",
        "token=",
        "username=",
    ];
    let lowercase = detail.to_ascii_lowercase();
    let safe_end = SENSITIVE_MARKERS
        .iter()
        .filter_map(|marker| lowercase.find(marker))
        .min()
        .unwrap_or(detail.len());
    &detail[..safe_end]
}

#[cfg(all(test, windows))]
mod dtls_diagnostic_tests {
    use super::{classify_dtls_error, filtered_dtls_detail, sanitize_dtls_detail};

    #[test]
    fn logger_accepts_only_the_pinned_warning_prefix_and_target() {
        let target = "webrtc::peer_connection::peer_connection_internal";
        let message = "Failed to start manager dtls: read/write timeout";
        assert_eq!(
            filtered_dtls_detail(target, log::Level::Warn, message),
            Some("read/write timeout")
        );
        assert_eq!(
            filtered_dtls_detail("webrtc::other_module", log::Level::Warn, message),
            None
        );
        assert_eq!(
            filtered_dtls_detail(target, log::Level::Error, message),
            None
        );
        assert_eq!(
            filtered_dtls_detail(target, log::Level::Warn, "SDP credential=private"),
            None
        );
    }

    #[test]
    fn classifies_pinned_handshake_failure_families() {
        assert_eq!(classify_dtls_error("read/write timeout"), "io_timeout");
        assert_eq!(
            classify_dtls_error("Alert is Fatal or Close Notify"),
            "peer_alert"
        );
        assert_eq!(
            classify_dtls_error("client+server do not support any shared cipher suites"),
            "cipher_suite_negotiation"
        );
        assert_eq!(
            classify_dtls_error("remote certificate does not match fingerprint"),
            "certificate_verification"
        );
    }

    #[test]
    fn unknown_detail_is_bounded_to_safe_words() {
        let detail = sanitize_dtls_detail(
            "io error: connection to 203.0.113.41:3478 failed credential=topSecretValue",
        );
        assert_eq!(detail, "io error connection failed");
        assert!(!detail.contains("203"));
        assert!(!detail.contains("3478"));
        assert!(!detail.contains("topSecretValue"));
    }
}

#[cfg(windows)]
fn show_pairing_error(message: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let text: Vec<u16> = std::ffi::OsStr::new(message)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let title: Vec<u16> = std::ffi::OsStr::new("P2Playr Host")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(windows)]
fn prepare_standard_handles() {
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{
        AttachConsole, GetConsoleMode, GetStdHandle, SetStdHandle, ATTACH_PARENT_PROCESS,
        STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };

    if std::env::args_os().len() == 1 {
        // GUI diagnostics are surfaced in the window; route incidental println!
        // output away from an invalid GUI-subsystem stdout handle.
        if let Ok(null) = std::fs::OpenOptions::new().write(true).open("NUL") {
            let handle = null.into_raw_handle() as _;
            unsafe {
                let _ = SetStdHandle(STD_OUTPUT_HANDLE, handle);
                let _ = SetStdHandle(STD_ERROR_HANDLE, handle);
            }
        }
        return;
    }

    unsafe {
        let inherited = [
            (STD_INPUT_HANDLE, GetStdHandle(STD_INPUT_HANDLE)),
            (STD_OUTPUT_HANDLE, GetStdHandle(STD_OUTPUT_HANDLE)),
            (STD_ERROR_HANDLE, GetStdHandle(STD_ERROR_HANDLE)),
        ];
        if AttachConsole(ATTACH_PARENT_PROCESS) == 0 {
            return;
        }

        // Attaching gives CLI users the parent console. Keep inherited pipes,
        // files, and NUL handles so redirected help/doctor output still works.
        for (stream, inherited_handle) in inherited {
            if inherited_handle.is_null() || inherited_handle == INVALID_HANDLE_VALUE {
                continue;
            }
            let mut mode = 0;
            if GetConsoleMode(inherited_handle, &mut mode) == 0 {
                let _ = SetStdHandle(stream, inherited_handle);
            }
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("P2Playr Host requires Windows 11 and an NVIDIA GPU.");
    std::process::exit(1);
}
