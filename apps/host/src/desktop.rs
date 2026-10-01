//! Native Windows first-run and hosting window. The UI thread only handles
//! messages; network, disk discovery, and media checks run on Tokio workers.

use crate::{
    app, config,
    discovery::{self, DetectedGame},
};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::time::{Duration, Instant};
use tokio::runtime::Handle;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::UpdateWindow;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, GetWindowTextLengthW,
    GetWindowTextW, PostMessageW, PostQuitMessage, RegisterClassW, SendMessageW, SetTimer,
    SetWindowTextW, ShowWindow, TranslateMessage, BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CS_HREDRAW,
    CS_VREDRAW, CW_USEDEFAULT, ES_AUTOHSCROLL, ES_PASSWORD, HMENU, LBS_NOINTEGRALHEIGHT,
    LBS_NOTIFY, LB_ADDSTRING, LB_GETCURSEL, LB_RESETCONTENT, MSG, SW_SHOW, SW_SHOWNORMAL, WM_CLOSE,
    WM_COMMAND, WM_CREATE, WM_DESTROY, WM_TIMER, WNDCLASSW, WS_CHILD, WS_EX_CLIENTEDGE,
    WS_OVERLAPPEDWINDOW, WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
};

const ID_API: i32 = 101;
const ID_MACHINE: i32 = 102;
const ID_TOKEN: i32 = 103;
const ID_PAIR: i32 = 104;
const ID_SCAN: i32 = 105;
const ID_DISCOVERED: i32 = 106;
const ID_GAME_ID: i32 = 107;
const ID_TITLE: i32 = 108;
const ID_EXECUTABLE: i32 = 109;
const ID_BROWSE: i32 = 110;
const ID_ADD_GAME: i32 = 111;
const ID_INSTALLED: i32 = 112;
const ID_TEST: i32 = 113;
const ID_ENABLE: i32 = 114;
const ID_STOP: i32 = 115;
const ID_DASHBOARD: i32 = 116;
const ID_STATUS: i32 = 117;
const ID_LAUNCH_ARGS: i32 = 118;
const ID_WINDOW_PROCESS: i32 = 119;
const ID_CHECK_PC: i32 = 120;
const ID_INSTALL_FFMPEG: i32 = 121;
const TIMER_ID: usize = 7;

#[derive(Debug)]
enum Completion {
    Status(String),
    Discovered(Vec<DetectedGame>),
    Added(std::result::Result<String, String>),
    TestDone(String),
    Prerequisites(String),
    FfmpegInstallDone(String),
    ServeStarted(Result<(), String>),
    Stopped(Result<(), String>),
}

#[derive(Clone)]
struct LocalGame {
    id: String,
    title: String,
    exe: PathBuf,
}

struct GuiState {
    hwnd: HWND,
    dpi: u32,
    legacy_api_alias: Option<String>,
    controls: HashMap<i32, HWND>,
    tx: Sender<Completion>,
    rx: Receiver<Completion>,
    runtime: Handle,
    discovered: Vec<DetectedGame>,
    installed: Vec<LocalGame>,
    host_child: Option<Child>,
    stop_started: Option<Instant>,
    installing_ffmpeg: bool,
    close_after_stop: bool,
    status: String,
}

static mut GUI_STATE: *mut GuiState = std::ptr::null_mut();

pub fn run(runtime: Handle) -> Result<()> {
    unsafe {
        let instance = GetModuleHandleW(std::ptr::null());
        if instance.is_null() {
            anyhow::bail!("Could not load the Windows UI module");
        }
        let class_name = wide("P2PlayrHostWindow");
        let mut window_class: WNDCLASSW = std::mem::zeroed();
        window_class.style = CS_HREDRAW | CS_VREDRAW;
        window_class.lpfnWndProc = Some(window_proc);
        window_class.hInstance = instance;
        window_class.lpszClassName = class_name.as_ptr();
        if RegisterClassW(&window_class) == 0 {
            anyhow::bail!("Could not register the P2Playr Host window");
        }

        let (tx, rx) = mpsc::channel();
        let mut state = Box::new(GuiState {
            hwnd: std::ptr::null_mut(),
            dpi: GetDpiForSystem().max(96),
            legacy_api_alias: None,
            controls: HashMap::new(),
            tx,
            rx,
            runtime,
            discovered: Vec::new(),
            installed: Vec::new(),
            host_child: None,
            stop_started: None,
            installing_ffmpeg: false,
            close_after_stop: false,
            status: "Ready. Pair this PC, add a local game, test it, then enable hosting.".into(),
        });
        GUI_STATE = &mut *state;
        let title = wide("P2Playr Host");
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_OVERLAPPEDWINDOW,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            scale(820),
            scale(800),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        );
        if hwnd.is_null() {
            GUI_STATE = std::ptr::null_mut();
            anyhow::bail!("Could not create the P2Playr Host window");
        }
        state.hwnd = hwnd;
        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        GUI_STATE = std::ptr::null_mut();
    }
    Ok(())
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_CREATE => {
            if let Err(error) = create_controls(hwnd) {
                set_status(&format!("Could not initialize host setup: {error:#}"));
            }
            SetTimer(hwnd, TIMER_ID, 150, None);
            set_status("Ready. Pair this PC, add a local game, test it, then enable hosting.");
            if let Ok(config) = config::load() {
                let legacy_alias =
                    is_legacy_api_alias(&config.api_url).then(|| config.api_url.clone());
                let api_display = if legacy_alias.is_some() {
                    "https://p2playr.com"
                } else {
                    &config.api_url
                };
                set_field(ID_API, api_display);
                set_field(ID_MACHINE, &config.machine_id);
                if let Some(state) = state_mut() {
                    state.legacy_api_alias = legacy_alias;
                }
                set_status("This PC is paired. Add a local game or enable hosting.");
            }
            refresh_installed();
            begin_scan();
            0
        }
        WM_COMMAND => {
            let command_id = (wparam & 0xffff) as i32;
            let notification = ((wparam >> 16) & 0xffff) as u16;
            if command_id == ID_API && notification == 0x0300 {
                if let Some(state) = state_mut() {
                    state.legacy_api_alias = None;
                }
                return 0;
            }
            handle_command(command_id, notification);
            0
        }
        WM_TIMER if wparam == TIMER_ID => {
            pump_completions();
            poll_host_process();
            0
        }
        WM_CLOSE => {
            let has_running_host = state_mut()
                .is_some_and(|state| state.host_child.is_some() && !state.close_after_stop);
            if has_running_host {
                if let Some(state) = state_mut() {
                    state.close_after_stop = true;
                }
                request_stop();
                return 0;
            }
            PostMessageW(hwnd, WM_DESTROY, 0, 0);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn create_controls(hwnd: HWND) -> Result<()> {
    let instance = GetModuleHandleW(std::ptr::null());
    label(hwnd, instance, "P2Playr Host", 22, 14, 750, 34, 22)?;
    label(
        hwnd,
        instance,
        "Pairing credentials are stored encrypted for this Windows account.",
        24,
        48,
        750,
        22,
        0,
    )?;
    label(hwnd, instance, "API address", 24, 80, 125, 22, 0)?;
    edit(
        hwnd,
        instance,
        ID_API,
        "https://p2playr.com",
        150,
        76,
        285,
        26,
        false,
    )?;
    label(hwnd, instance, "Machine ID", 454, 80, 100, 22, 0)?;
    edit(hwnd, instance, ID_MACHINE, "", 552, 76, 235, 26, false)?;
    label(hwnd, instance, "One-time token", 24, 114, 125, 22, 0)?;
    edit(hwnd, instance, ID_TOKEN, "", 150, 110, 285, 26, true)?;
    button(
        hwnd,
        instance,
        ID_PAIR,
        "Pair this PC",
        454,
        108,
        145,
        30,
        true,
    )?;
    button(
        hwnd,
        instance,
        ID_DASHBOARD,
        "Open host dashboard",
        607,
        108,
        180,
        30,
        false,
    )?;

    label(
        hwnd,
        instance,
        "Installed games on this PC",
        24,
        151,
        480,
        24,
        15,
    )?;
    button(
        hwnd,
        instance,
        ID_SCAN,
        "Scan Steam + Epic",
        620,
        148,
        167,
        30,
        false,
    )?;
    listbox(hwnd, instance, ID_DISCOVERED, 24, 180, 763, 106)?;

    label(
        hwnd,
        instance,
        "Catalog ID (blank = private)",
        24,
        298,
        230,
        22,
        0,
    )?;
    edit(hwnd, instance, ID_GAME_ID, "", 262, 294, 220, 26, false)?;
    label(hwnd, instance, "Game title", 494, 298, 100, 22, 0)?;
    edit(hwnd, instance, ID_TITLE, "", 600, 294, 187, 26, false)?;
    label(
        hwnd,
        instance,
        "Selected local executable",
        24,
        332,
        180,
        22,
        0,
    )?;
    edit(hwnd, instance, ID_EXECUTABLE, "", 204, 328, 453, 26, false)?;
    button(
        hwnd,
        instance,
        ID_BROWSE,
        "Choose .exe…",
        669,
        326,
        118,
        30,
        false,
    )?;
    label(
        hwnd,
        instance,
        "Launch arguments (optional, one per line)",
        24,
        367,
        350,
        22,
        0,
    )?;
    multiline_edit(hwnd, instance, ID_LAUNCH_ARGS, 24, 390, 485, 56)?;
    label(
        hwnd,
        instance,
        "Game process (.exe, optional)",
        529,
        367,
        270,
        22,
        0,
    )?;
    edit(
        hwnd,
        instance,
        ID_WINDOW_PROCESS,
        "",
        529,
        390,
        258,
        26,
        false,
    )?;
    button(
        hwnd,
        instance,
        ID_ADD_GAME,
        "Add game on this PC",
        24,
        456,
        210,
        32,
        true,
    )?;

    label(
        hwnd,
        instance,
        "Games saved on this PC",
        24,
        497,
        360,
        24,
        15,
    )?;
    listbox(hwnd, instance, ID_INSTALLED, 24, 526, 763, 78)?;
    button(
        hwnd,
        instance,
        ID_TEST,
        "Test selected game",
        24,
        615,
        140,
        32,
        false,
    )?;
    button(
        hwnd,
        instance,
        ID_CHECK_PC,
        "Check PC setup",
        172,
        615,
        135,
        32,
        false,
    )?;
    button(
        hwnd,
        instance,
        ID_INSTALL_FFMPEG,
        "Install FFmpeg",
        315,
        615,
        140,
        32,
        false,
    )?;
    button(
        hwnd,
        instance,
        ID_ENABLE,
        "Enable hosting",
        463,
        615,
        145,
        32,
        true,
    )?;
    button(
        hwnd,
        instance,
        ID_STOP,
        "STOP HOSTING",
        616,
        615,
        145,
        32,
        true,
    )?;
    label(hwnd, instance, "Status", 24, 663, 65, 22, 0)?;
    let status = label(hwnd, instance, "Ready", 92, 661, 695, 72, 0)?;
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(ID_STATUS, status);
    Ok(())
}

unsafe fn label(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    text: &str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    font_size: i32,
) -> Result<HWND> {
    let class = wide("STATIC");
    let text = wide(text);
    let control = CreateWindowExW(
        0,
        class.as_ptr(),
        text.as_ptr(),
        WS_CHILD | WS_VISIBLE,
        scale(x),
        scale(y),
        scale(width),
        scale(height),
        hwnd,
        std::ptr::null_mut(),
        instance,
        std::ptr::null(),
    );
    if control.is_null() {
        anyhow::bail!("Could not create a text label");
    }
    if font_size > 0 {
        set_font(control, scale(font_size));
    }
    Ok(control)
}

unsafe fn edit(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    id: i32,
    text: &str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    password: bool,
) -> Result<()> {
    let class = wide("EDIT");
    let text = wide(text);
    let mut style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL as u32;
    if password {
        style |= ES_PASSWORD as u32;
    }
    let control = CreateWindowExW(
        WS_EX_CLIENTEDGE,
        class.as_ptr(),
        text.as_ptr(),
        style,
        scale(x),
        scale(y),
        scale(width),
        scale(height),
        hwnd,
        id as HMENU,
        instance,
        std::ptr::null(),
    );
    if control.is_null() {
        anyhow::bail!("Could not create a text field");
    }
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn multiline_edit(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    id: i32,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<()> {
    const ES_MULTILINE_STYLE: u32 = 0x0004;
    const ES_AUTOVSCROLL_STYLE: u32 = 0x0040;
    let class = wide("EDIT");
    let control = CreateWindowExW(
        WS_EX_CLIENTEDGE,
        class.as_ptr(),
        wide("").as_ptr(),
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL | ES_MULTILINE_STYLE | ES_AUTOVSCROLL_STYLE,
        scale(x),
        scale(y),
        scale(width),
        scale(height),
        hwnd,
        id as HMENU,
        instance,
        std::ptr::null(),
    );
    if control.is_null() {
        anyhow::bail!("Could not create the launch arguments field");
    }
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn button(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    id: i32,
    text: &str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    default: bool,
) -> Result<()> {
    let class = wide("BUTTON");
    let text = wide(text);
    let mut style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON as u32;
    if default {
        style |= BS_DEFPUSHBUTTON as u32;
    }
    let control = CreateWindowExW(
        0,
        class.as_ptr(),
        text.as_ptr(),
        style,
        scale(x),
        scale(y),
        scale(width),
        scale(height),
        hwnd,
        id as HMENU,
        instance,
        std::ptr::null(),
    );
    if control.is_null() {
        anyhow::bail!("Could not create a button");
    }
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn listbox(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    id: i32,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<()> {
    let class = wide("LISTBOX");
    let style = WS_CHILD
        | WS_VISIBLE
        | WS_TABSTOP
        | WS_VSCROLL
        | LBS_NOTIFY as u32
        | LBS_NOINTEGRALHEIGHT as u32;
    let control = CreateWindowExW(
        WS_EX_CLIENTEDGE,
        class.as_ptr(),
        wide("").as_ptr(),
        style,
        scale(x),
        scale(y),
        scale(width),
        scale(height),
        hwnd,
        id as HMENU,
        instance,
        std::ptr::null(),
    );
    if control.is_null() {
        anyhow::bail!("Could not create a game list");
    }
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn set_font(hwnd: HWND, height: i32) {
    use windows_sys::Win32::Graphics::Gdi::{
        CreateFontW, DEFAULT_CHARSET, DEFAULT_PITCH, FF_DONTCARE, FW_NORMAL,
    };
    const WM_SETFONT: u32 = 0x0030;
    let font = CreateFontW(
        height,
        0,
        0,
        0,
        FW_NORMAL as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        0,
        0,
        0,
        (DEFAULT_PITCH | FF_DONTCARE) as u32,
        wide("Segoe UI").as_ptr(),
    );
    if !font.is_null() {
        SendMessageW(hwnd, WM_SETFONT, font as usize, 1);
    }
}

unsafe fn handle_command(id: i32, notification: u16) {
    match id {
        ID_PAIR => pair_machine(),
        ID_SCAN => begin_scan(),
        ID_DISCOVERED if notification == 1 => select_detected_game(),
        ID_BROWSE => browse_executable(),
        ID_ADD_GAME => add_game(),
        ID_TEST => test_selected_game(),
        ID_CHECK_PC => check_pc(),
        ID_INSTALL_FFMPEG => install_ffmpeg(),
        ID_ENABLE => enable_hosting(),
        ID_STOP => request_stop(),
        ID_DASHBOARD => open_dashboard(),
        _ => {}
    }
}

unsafe fn pair_machine() {
    let entered_api = field_text(ID_API);
    let api = state_mut()
        .and_then(|state| state.legacy_api_alias.clone())
        .filter(|_| entered_api.trim_end_matches('/') == "https://p2playr.com")
        .unwrap_or(entered_api);
    let machine = field_text(ID_MACHINE);
    let token = field_text(ID_TOKEN);
    if machine.trim().is_empty() || token.trim().is_empty() {
        set_status("Enter the machine ID and one-time token from the host dashboard.");
        return;
    }
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = app::connect(api, machine, token).await;
        let message = result
            .map(|_| "PC paired. Add a catalog game or keep a personal game private.".into())
            .unwrap_or_else(|error| format!("Pairing failed: {error:#}"));
        let _ = tx.send(Completion::Status(message));
    });
    clear_field(ID_TOKEN);
    set_status("Pairing this PC…");
}

unsafe fn begin_scan() {
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn_blocking(move || {
        let _ = tx.send(Completion::Discovered(discovery::discover_games()));
    });
    set_status("Checking Steam and Epic installation folders…");
}

unsafe fn select_detected_game() {
    let Some(state) = state_mut() else {
        return;
    };
    let Some(index) = selected_index(ID_DISCOVERED) else {
        return;
    };
    let Some(game) = state.discovered.get(index) else {
        return;
    };
    set_field(ID_TITLE, &game.title);
    if let Some(exe) = &game.suggested_exe {
        set_field(ID_EXECUTABLE, &exe.to_string_lossy());
    } else {
        set_field(ID_EXECUTABLE, &game.install_dir.to_string_lossy());
    }
    set_status(&format!(
        "{} found. Choose the executable. A blank Catalog ID saves it privately on this PC.",
        game.store
    ));
}

unsafe fn browse_executable() {
    let initial = selected_index(ID_DISCOVERED)
        .and_then(|index| {
            state_mut()?
                .discovered
                .get(index)
                .map(|game| game.install_dir.clone())
        })
        .unwrap_or_default();
    if let Some(path) = choose_executable(&initial) {
        set_field(ID_EXECUTABLE, &path.to_string_lossy());
        if field_text(ID_TITLE).trim().is_empty() {
            if let Some(title) = path.file_stem() {
                set_field(ID_TITLE, &title.to_string_lossy());
            }
        }
    }
}

unsafe fn choose_executable(initial: &PathBuf) -> Option<PathBuf> {
    use windows_sys::Win32::UI::Controls::Dialogs::{GetOpenFileNameW, OPENFILENAMEW};
    let mut file = vec![0u16; 32768];
    let filter = wide("Windows games (*.exe)\0*.exe\0All files (*.*)\0*.*\0\0");
    let initial = if initial.is_dir() {
        initial.to_string_lossy().into_owned()
    } else {
        String::new()
    };
    let initial = wide(&initial);
    let title = wide("Choose the game's local executable");
    let mut dialog: OPENFILENAMEW = std::mem::zeroed();
    dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    dialog.hwndOwner = state_mut()?.hwnd;
    dialog.lpstrFilter = filter.as_ptr();
    dialog.lpstrFile = file.as_mut_ptr();
    dialog.nMaxFile = file.len() as u32;
    dialog.lpstrInitialDir = if initial[0] == 0 {
        std::ptr::null()
    } else {
        initial.as_ptr()
    };
    dialog.lpstrTitle = title.as_ptr();
    dialog.Flags = 0x00000800 | 0x00001000 | 0x00080000; // explorer, file must exist, path must exist
    if GetOpenFileNameW(&mut dialog) == 0 {
        return None;
    }
    let len = file
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(file.len());
    Some(PathBuf::from(String::from_utf16_lossy(&file[..len])))
}

unsafe fn add_game() {
    let game_id = field_text(ID_GAME_ID).trim().to_owned();
    let title = field_text(ID_TITLE).trim().to_owned();
    let exe = PathBuf::from(field_text(ID_EXECUTABLE).trim());
    if title.is_empty()
        || exe
            .extension()
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("exe"))
    {
        set_status("Choose the game's .exe and enter its title.");
        return;
    }
    let launch_args = field_text(ID_LAUNCH_ARGS)
        .lines()
        .map(str::trim)
        .filter(|argument| !argument.is_empty())
        .map(ToOwned::to_owned)
        .collect::<Vec<_>>();
    let window_process = match field_text(ID_WINDOW_PROCESS).trim() {
        "" => None,
        process => Some(process.to_owned()),
    };
    let is_private = game_id.is_empty();
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = if game_id.is_empty() {
            app::add_personal_game(exe, Some(title), launch_args, window_process).await
        } else {
            app::add_game(game_id, exe, Some(title), launch_args, window_process).await
        }
        .map_err(|error| format!("{error:#}"));
        let _ = tx.send(Completion::Added(result));
    });
    set_status(if is_private {
        "Saving this game privately on this PC…"
    } else {
        "Saving this catalog game on this PC…"
    });
}

unsafe fn test_selected_game() {
    let Some(game) = selected_installed() else {
        set_status("Select a saved game to run its local capture and encoder test.");
        return;
    };
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let message = app::test_installation(game.id)
            .await
            .map(|_| format!(
                "{} passed the local capture test and is enabled for this PC. Public lending may require rights review.",
                game.title
            ))
            .unwrap_or_else(|error| format!("Local capture test needs attention: {error:#}"));
        let _ = tx.send(Completion::TestDone(message));
    });
    set_status("Testing the selected game. It may open a game window for a few seconds…");
}

unsafe fn enable_hosting() {
    if state_mut().is_some_and(|state| state.host_child.is_some()) {
        set_status("Hosting is already running. Use STOP HOSTING to turn it off.");
        return;
    }
    if let Err(error) = config::load() {
        set_status(&format!("Pair this PC before enabling hosting: {error:#}"));
        return;
    }
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn_blocking(move || {
        let result = app::doctor().map_err(|error| format!("{error:#}"));
        let _ = tx.send(Completion::ServeStarted(result));
    });
    set_status("Checking FFmpeg and NVENC before starting the host…");
}

unsafe fn check_pc() {
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn_blocking(move || {
        let message = app::doctor().map_or_else(
            |error| format!(
                "PC setup needs attention: {error:#}. Install a Windows FFmpeg build with gfxcapture, h264_nvenc and libopus, then place ffmpeg.exe beside P2PlayrHost.exe or add it to PATH. Restart this check afterward."
            ),
            |_| {
                if vigem_client::Client::connect().is_ok() {
                    "PC setup is ready: FFmpeg, NVENC, audio, keyboard/mouse and virtual gamepad are ready.".to_owned()
                } else {
                    "PC setup is ready: FFmpeg, NVENC, audio and keyboard/mouse are ready. Virtual gamepad is unavailable; keyboard fallback works.".to_owned()
                }
            },
        );
        let _ = tx.send(Completion::Prerequisites(message));
    });
    set_status("Checking FFmpeg, NVIDIA encoding, audio and input prerequisites…");
}

unsafe fn install_ffmpeg() {
    if state_mut().is_some_and(|state| state.installing_ffmpeg) {
        set_status("FFmpeg installation is already running. Wait for its result before retrying.");
        return;
    }
    let Some(state) = state_mut() else {
        return;
    };
    state.installing_ffmpeg = true;
    let tx = state.tx.clone();
    state.runtime.spawn_blocking(move || {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let winget = find_winget().ok_or_else(|| {
            "Windows Package Manager (winget) was not found. Update App Installer from Microsoft Store, then retry.".to_owned()
        });
        let result = winget.and_then(|path| {
            let output = Command::new(path)
                .args([
                    "install",
                    "--id",
                    "Gyan.FFmpeg.Essentials",
                    "--exact",
                    "--source",
                    "winget",
                    "--scope",
                    "user",
                    "--silent",
                    "--disable-interactivity",
                    "--accept-source-agreements",
                    "--accept-package-agreements",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|error| format!("Could not start winget: {error}"))?;
            if !output.status.success() {
                let details = String::from_utf8_lossy(&output.stderr).trim().to_owned();
                let details = if details.is_empty() {
                    String::from_utf8_lossy(&output.stdout).trim().to_owned()
                } else {
                    details
                };
                return Err(format!(
                    "FFmpeg install did not complete (winget exit {}). {details}",
                    output.status
                ));
            }
            app::doctor().map_err(|error| {
                format!(
                    "FFmpeg installed, but this PC still needs attention: {error:#}. The selected package may not include a required capture filter or your PC may not have supported NVIDIA encoding."
                )
            })?;
            Ok("FFmpeg installed and PC checks passed. You can now test a game or enable hosting.".to_owned())
        });
        let message = result.unwrap_or_else(|error| {
            format!(
                "FFmpeg setup needs attention: {error}. This installs only for your Windows account from the official winget source and does not change firewall or admin settings."
            )
        });
        let _ = tx.send(Completion::FfmpegInstallDone(message));
    });
    set_status("Installing FFmpeg for this Windows account from the winget source…");
}

fn find_winget() -> Option<PathBuf> {
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let path = PathBuf::from(local_app_data)
            .join("Microsoft")
            .join("WindowsApps")
            .join("winget.exe");
        if path.is_file() {
            return Some(path);
        }
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|directory| directory.join("winget.exe"))
        .find(|path| path.is_file())
}

unsafe fn request_stop() {
    let Some(state) = state_mut() else {
        return;
    };
    if state.host_child.is_none() {
        set_status("Hosting is already stopped.");
        return;
    }
    if state.stop_started.is_some() {
        return;
    }
    state.stop_started = Some(Instant::now());
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = app::off().await.map_err(|error| format!("{error:#}"));
        let _ = tx.send(Completion::Stopped(result));
    });
    set_status("Stopping sessions and disabling this host…");
}

unsafe fn open_dashboard() {
    let operation = wide("open");
    let url = wide("https://p2playr.com/host");
    ShellExecuteW(
        state_mut()
            .map(|state| state.hwnd)
            .unwrap_or(std::ptr::null_mut()),
        operation.as_ptr(),
        url.as_ptr(),
        std::ptr::null(),
        std::ptr::null(),
        SW_SHOWNORMAL,
    );
}

unsafe fn pump_completions() {
    loop {
        let completion = match state_mut().map(|state| state.rx.try_recv()) {
            Some(Ok(completion)) => completion,
            Some(Err(TryRecvError::Empty | TryRecvError::Disconnected)) | None => break,
        };
        match completion {
            Completion::Status(message) => set_status(&message),
            Completion::Discovered(games) => {
                if let Some(state) = state_mut() {
                    state.discovered = games;
                    fill_list(
                        ID_DISCOVERED,
                        state
                            .discovered
                            .iter()
                            .map(|game| format!("{}  ·  {}", game.title, game.store))
                            .collect(),
                    );
                    let count = state.discovered.len();
                    if count == 0 {
                        set_status("No installed Steam or Epic games were found. Choose a local .exe to add a private entry.");
                    } else {
                        set_status(&format!("Found {count} installed game(s). Select one and confirm its executable. A blank Catalog ID keeps it private to this PC."));
                    }
                }
            }
            Completion::Added(Ok(id)) => {
                set_status(&format!("Game saved on this PC (installation {id}). Run Test selected game before enabling hosting."));
                refresh_installed();
            }
            Completion::Added(Err(error)) => {
                set_status(&format!("Could not add game: {error}"));
                refresh_installed();
            }
            Completion::TestDone(message) => set_status(&message),
            Completion::Prerequisites(message) => set_status(&message),
            Completion::FfmpegInstallDone(message) => {
                if let Some(state) = state_mut() {
                    state.installing_ffmpeg = false;
                }
                set_status(&message);
            }
            Completion::ServeStarted(Err(error)) => {
                set_status(&format!("Host prerequisites need attention: {error}"))
            }
            Completion::ServeStarted(Ok(())) => start_host_child(),
            Completion::Stopped(Ok(())) => {
                set_status("Hosting disabled. Waiting for the host process to finish cleanly…");
                if let Some(state) = state_mut() {
                    state.stop_started = Some(Instant::now());
                }
            }
            Completion::Stopped(Err(error)) => {
                set_status(&format!("Could not confirm STOP HOSTING: {error}. The host will retry shutdown; check the dashboard."));
                if let Some(state) = state_mut() {
                    state.stop_started = Some(Instant::now() - Duration::from_secs(10));
                }
            }
        }
    }
}

unsafe fn start_host_child() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let exe = match std::env::current_exe() {
        Ok(path) => path,
        Err(error) => {
            set_status(&format!("Could not locate the host program: {error}"));
            return;
        }
    };
    let log_path = match config::path() {
        Ok(path) => path.with_file_name("host.log"),
        Err(error) => {
            set_status(&format!("Could not locate the host log folder: {error:#}"));
            return;
        }
    };
    if let Some(parent) = log_path.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            set_status(&format!("Could not create the host log folder: {error}"));
            return;
        }
    }
    let log = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        Ok(file) => file,
        Err(error) => {
            set_status(&format!("Could not open the host log: {error}"));
            return;
        }
    };
    let stderr = match log.try_clone() {
        Ok(file) => file,
        Err(error) => {
            set_status(&format!("Could not open the host error log: {error}"));
            return;
        }
    };
    let child = Command::new(exe)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    match child {
        Ok(child) => {
            if let Some(state) = state_mut() {
                state.host_child = Some(child);
            }
            set_status(&format!(
                "Host agent started. This PC is becoming available to players. Log: {}",
                log_path.display()
            ));
        }
        Err(error) => set_status(&format!("Could not start the host agent: {error}")),
    }
}

unsafe fn poll_host_process() {
    let Some(state) = state_mut() else {
        return;
    };
    let Some(child) = state.host_child.as_mut() else {
        return;
    };
    match child.try_wait() {
        Ok(Some(exit)) => {
            let was_stopping = state.stop_started.is_some();
            state.host_child = None;
            state.stop_started = None;
            set_status(if exit.success() {
                "Host agent stopped."
            } else {
                "Host agent exited unexpectedly. Check pairing, API reachability, and FFmpeg."
            });
            if was_stopping && state.close_after_stop {
                PostMessageW(state.hwnd, WM_CLOSE, 0, 0);
            }
        }
        Err(error) => set_status(&format!("Could not check the host process: {error}")),
        Ok(None) => {
            if let Some(started) = state.stop_started {
                if started.elapsed() > Duration::from_secs(15) {
                    let _ = child.kill();
                    set_status(
                        "Host did not exit after Stop Hosting; closed the local agent process.",
                    );
                    state.stop_started = Some(Instant::now());
                }
            }
        }
    }
}

unsafe fn refresh_installed() {
    let (games, hwnd) = match (config::load(), state_mut()) {
        (Ok(config), Some(state)) => {
            let games: Vec<LocalGame> = config
                .installations
                .into_iter()
                .filter(|(_, installation)| {
                    !is_legacy_starter_fixture(&installation.title, &installation.executable)
                })
                .map(|(id, installation)| LocalGame {
                    id,
                    title: installation.title,
                    exe: installation.executable,
                })
                .collect();
            (games, state.hwnd)
        }
        (Err(_), _) => return,
        (_, None) => return,
    };
    let items = games
        .iter()
        .map(|game| format!("{}  ·  {}", game.title, game.exe.display()))
        .collect::<Vec<_>>();
    if let Some(state) = state_mut() {
        state.installed = games;
    }
    fill_list(ID_INSTALLED, items);
    let _ = hwnd;
}

fn is_legacy_api_alias(api: &str) -> bool {
    api.trim_end_matches('/')
        .eq_ignore_ascii_case("https://nextrohub.onrender.com")
}

fn is_legacy_starter_fixture(title: &str, executable: &std::path::Path) -> bool {
    title.eq_ignore_ascii_case("NextroHub Starter Game")
        && executable
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("NextroHubStarterGame.exe"))
}

unsafe fn scale(value: i32) -> i32 {
    let dpi = state_mut().map_or(96, |state| state.dpi.max(96));
    ((value as i64 * dpi as i64 + 48) / 96) as i32
}

unsafe fn selected_installed() -> Option<LocalGame> {
    let index = selected_index(ID_INSTALLED)?;
    state_mut()?.installed.get(index).cloned()
}

#[cfg(test)]
mod tests {
    use super::{is_legacy_api_alias, is_legacy_starter_fixture};
    use std::path::Path;

    #[test]
    fn canonicalizes_only_the_legacy_api_alias() {
        assert!(is_legacy_api_alias("https://nextrohub.onrender.com/"));
        assert!(!is_legacy_api_alias("https://api.nextrohub.onrender.com"));
        assert!(!is_legacy_api_alias("https://p2playr.com"));
    }

    #[test]
    fn hides_only_the_known_starter_fixture_mapping() {
        assert!(is_legacy_starter_fixture(
            "NextroHub Starter Game",
            Path::new("C:/Games/NextroHubStarterGame.exe")
        ));
        assert!(!is_legacy_starter_fixture(
            "NextroHub Starter Game",
            Path::new("C:/Games/AnotherGame.exe")
        ));
        assert!(!is_legacy_starter_fixture(
            "Another Game",
            Path::new("C:/Games/NextroHubStarterGame.exe")
        ));
    }
}

unsafe fn selected_index(id: i32) -> Option<usize> {
    const LB_ERR: isize = -1;
    let control = *state_mut()?.controls.get(&id)?;
    let index = SendMessageW(control, LB_GETCURSEL, 0, 0);
    (index != LB_ERR).then_some(index as usize)
}

unsafe fn fill_list(id: i32, items: Vec<String>) {
    let Some(control) = state_mut().and_then(|state| state.controls.get(&id).copied()) else {
        return;
    };
    SendMessageW(control, LB_RESETCONTENT, 0, 0);
    for item in items {
        let item = wide(&item);
        SendMessageW(control, LB_ADDSTRING, 0, item.as_ptr() as LPARAM);
    }
}

unsafe fn field_text(id: i32) -> String {
    let Some(control) = state_mut().and_then(|state| state.controls.get(&id).copied()) else {
        return String::new();
    };
    let len = GetWindowTextLengthW(control).max(0) as usize;
    let mut text = vec![0u16; len + 1];
    let copied = GetWindowTextW(control, text.as_mut_ptr(), text.len() as i32).max(0) as usize;
    String::from_utf16_lossy(&text[..copied])
}

unsafe fn set_field(id: i32, value: &str) {
    if let Some(control) = state_mut().and_then(|state| state.controls.get(&id).copied()) {
        SetWindowTextW(control, wide(value).as_ptr());
    }
}

unsafe fn clear_field(id: i32) {
    set_field(id, "");
}

unsafe fn set_status(message: &str) {
    if let Some(state) = state_mut() {
        state.status = message.to_owned();
        if let Some(control) = state.controls.get(&ID_STATUS) {
            SetWindowTextW(*control, wide(message).as_ptr());
        }
    }
}

unsafe fn state_mut() -> Option<&'static mut GuiState> {
    GUI_STATE.as_mut()
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}
