#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod app;
#[cfg(windows)]
mod audio;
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
mod relay;
#[cfg(windows)]
mod rtc;

#[cfg(windows)]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    prepare_standard_handles();
    unsafe {
        windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(
            windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        );
    }
    if std::env::args_os().len() == 1 {
        return tokio::task::block_in_place(|| desktop::run(tokio::runtime::Handle::current()));
    }
    app::run().await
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
