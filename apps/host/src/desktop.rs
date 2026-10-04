//! Native Windows first-run and hosting window. The UI thread only handles
//! messages; network, disk discovery, and media checks run on Tokio workers.

use crate::{
    app, config,
    discovery::{self, DetectedGame},
};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::time::{Duration, Instant, SystemTime};
use tokio::runtime::Handle;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::{BST_CHECKED, BST_UNCHECKED, DRAWITEMSTRUCT, ODS_SELECTED, ODS_FOCUS, ODS_DISABLED, SetWindowTheme};
use windows_sys::Win32::UI::HiDpi::GetDpiForSystem;
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, FindWindowW, GetMessageW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, PostMessageW, PostQuitMessage, RegisterClassW,
    SendMessageW, SetForegroundWindow, SetTimer, SetWindowPos, SetWindowTextW, ShowWindow,
    TranslateMessage, BM_GETCHECK, BM_SETCHECK, BS_AUTOCHECKBOX,
    CS_HREDRAW, CS_VREDRAW, CW_USEDEFAULT, ES_AUTOHSCROLL, ES_PASSWORD, HMENU,
    LBS_NOINTEGRALHEIGHT, LBS_NOTIFY, LB_ADDSTRING, LB_GETCURSEL, LB_RESETCONTENT, LB_SETCURSEL,
    MSG, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_MINIMIZE, SW_RESTORE,
    SW_SHOW, SW_SHOWNORMAL, WM_CLOSE, WM_COMMAND, WM_CREATE, WM_DESTROY, WM_ENDSESSION,
    WM_QUERYENDSESSION, WM_TIMER, WNDCLASSW, WS_CHILD, WS_OVERLAPPEDWINDOW,
    WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
};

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
const ID_MANUAL_CONNECT: i32 = 122;
const ID_ADVANCED: i32 = 123;
const ID_PAIR_CODE: i32 = 124;
const ID_USE_CUSTOM: i32 = 125;
const ID_SUBTITLE: i32 = 126;
const ID_ADD_CUSTOM: i32 = 127;
const ID_OFFLINE_CONFIRM: i32 = 131;
const ID_RUN_BACKGROUND: i32 = 132;
const ID_GAMES_SAVED_LABEL: i32 = 133;
const ID_STATUS_LABEL: i32 = 134;
const ID_DESKTOP_NOTICE: i32 = 135;
const TIMER_ID: usize = 7;
const ID_TITLE_LABEL: i32 = 136;
const ID_HERO_TITLE: i32 = 137;
const ID_HERO_NOTE: i32 = 138;
const BG: u32 = 0x001c1310;
const SURFACE: u32 = 0x0030201a;
const FIELD: u32 = 0x003c2c25;
const MUTED: u32 = 0x00bca9a0;
const INK: u32 = 0x00fcf4f1;
const ACCENT: u32 = 0x00f6acb8;
static mut CARD_BRUSH: HBRUSH = std::ptr::null_mut();
static mut BG_BRUSH: HBRUSH = std::ptr::null_mut();
static mut FIELD_BRUSH: HBRUSH = std::ptr::null_mut();
static mut UI_FONTS: *mut HashMap<i32, HFONT> = std::ptr::null_mut();

#[derive(Debug)]
enum Completion {
    Status(String),
    SigninBrowser(String),
    SignedIn(std::result::Result<String, String>),
    Discovered(Vec<DetectedGame>),
    Added(std::result::Result<String, String>),
    TestDone(String),
    Prerequisites(String),
    NeedVideoComponent(Option<PendingOperation>),
    FfmpegInstallDone {
        result: std::result::Result<String, String>,
        resume: Option<PendingOperation>,
    },
    ServeStarted(Result<(), String>),
    Stopped(Result<(), String>),
}

#[derive(Debug)]
enum PendingOperation {
    Host,
    Test(LocalGame),
}

#[derive(Clone, Debug)]
struct LocalGame {
    id: String,
    title: String,
    exe: PathBuf,
    launch_strategy: config::LaunchStrategy,
    install_root: Option<PathBuf>,
}

struct GuiState {
    hwnd: HWND,
    dpi: u32,
    controls: HashMap<i32, HWND>,
    tx: Sender<Completion>,
    rx: Receiver<Completion>,
    runtime: Handle,
    discovered: Vec<DetectedGame>,
    selected_discovered: Option<usize>,
    launch_strategy_override: Option<config::LaunchStrategy>,
    installed: Vec<LocalGame>,
    manual_connect_controls: Vec<HWND>,
    advanced_controls: Vec<HWND>,
    manual_connect_visible: bool,
    advanced_visible: bool,
    paired_machine_id: Option<String>,
    paired_config_stamp: Option<(SystemTime, u64)>,
    signing_in: bool,
    host_child: Option<Child>,
    host_stdin: Option<ChildStdin>,
    stop_started: Option<Instant>,
    stop_confirmed: Option<bool>,
    installing_ffmpeg: bool,
    pending_after_video_install: Option<PendingOperation>,
    pairing_poll_at: Instant,
    close_after_stop: bool,
    status: String,
}

static mut GUI_STATE: *mut GuiState = std::ptr::null_mut();

pub fn run(runtime: Handle) -> Result<()> {
    unsafe {
        let class_name = wide("P2PlayrHostWindow");
        let existing = FindWindowW(class_name.as_ptr(), std::ptr::null());
        if !existing.is_null() {
            ShowWindow(existing, SW_RESTORE);
            SetForegroundWindow(existing);
            return Ok(());
        }
        let instance = GetModuleHandleW(std::ptr::null());
        if instance.is_null() {
            anyhow::bail!("Could not load the Windows UI module");
        }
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
            dpi: dashboard_dpi(),
            controls: HashMap::new(),
            tx,
            rx,
            runtime,
            discovered: Vec::new(),
            selected_discovered: None,
            launch_strategy_override: None,
            installed: Vec::new(),
            manual_connect_controls: Vec::new(),
            advanced_controls: Vec::new(),
            manual_connect_visible: false,
            advanced_visible: false,
            paired_machine_id: None,
            paired_config_stamp: None,
            host_child: None,
            host_stdin: None,
            stop_started: None,
            stop_confirmed: None,
            installing_ffmpeg: false,
            pending_after_video_install: None,
            pairing_poll_at: Instant::now(),
            signing_in: false,
            close_after_stop: false,
            status:
                "Connect your account, then test and share a game before hosting.".into(),
        });
        GUI_STATE = &mut *state;
        let title = wide("P2Playr Host");
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            (WS_OVERLAPPEDWINDOW & !0x00040000 & !0x00010000) | 0x02000000,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            scale(1016),
            scale(812),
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
        let dark_title_bar: i32 = 1;
        windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute(
            hwnd, 20, &dark_title_bar as *const i32 as *const _, 4,
        );
        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
            if windows_sys::Win32::UI::WindowsAndMessaging::IsDialogMessageW(hwnd, &message) != 0 {
                continue;
            }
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
        0x0138 | 0x0133 | 0x0134 | 0x0135 => {
            let dc = wparam as HDC;
            let field = message == 0x0133 || message == 0x0134;
            let mut r: RECT = std::mem::zeroed();
            let mut parent: RECT = std::mem::zeroed();
            GetWindowRect(lparam as HWND, &mut r);
            GetWindowRect(hwnd, &mut parent);
            let card = r.top - parent.top > scale(125) && r.top - parent.top < scale(765);
            SetTextColor(dc, INK);
            SetBkColor(dc, if field { FIELD } else if card { SURFACE } else { BG });
            return if field { FIELD_BRUSH as isize } else if card { CARD_BRUSH as isize } else { BG_BRUSH as isize };
        }
        0x0014 => { return 1; }
        0x000f => {
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let dc = BeginPaint(hwnd, &mut ps);
            paint_dashboard(hwnd, dc);
            EndPaint(hwnd, &ps);
            return 0;
        }
        0x002b => { draw_button(lparam); return 1; }
        0x002c => {
            let item = &mut *(lparam as *mut windows_sys::Win32::UI::Controls::MEASUREITEMSTRUCT);
            item.itemHeight = scale(56) as u32;
            return 1;
        }
        WM_CREATE => {
            BG_BRUSH = CreateSolidBrush(BG);
            FIELD_BRUSH = CreateSolidBrush(FIELD);
            CARD_BRUSH = CreateSolidBrush(SURFACE);
            UI_FONTS = Box::into_raw(Box::new(HashMap::new()));
            if let Err(error) = create_controls(hwnd) {
                set_status(&format!("Could not initialize host setup: {error:#}"));
            }
            SetTimer(hwnd, TIMER_ID, 150, None);
            set_status(
                "Connect your account, then test and share a game before hosting.",
            );
            set_connection_copy(false);
            if let Ok(config) = config::load() {
                if let Some(state) = state_mut() {
                    state.paired_machine_id = Some(config.machine_id.clone());
                    state.paired_config_stamp = pairing_config_stamp();
                }
                set_connection_copy(true);
                set_status(
                    "Account connected. Add a game, then test and share it before hosting.",
                );
            }
            set_manual_connect_visible(false);
            set_advanced_visible(false);
            refresh_installed();
            begin_scan();
            0
        }
        WM_COMMAND => {
            let command_id = (wparam & 0xffff) as i32;
            let notification = ((wparam >> 16) & 0xffff) as u16;
            handle_command(command_id, notification);
            0
        }
        WM_TIMER if wparam == TIMER_ID => {
            pump_completions();
            poll_pairing_state();
            poll_host_process();
            0
        }
        WM_CLOSE => {
            let has_running_host = state_mut().is_some_and(|state| state.host_child.is_some());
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
        WM_QUERYENDSESSION => 1,
        WM_ENDSESSION if wparam != 0 => {
            if let Some(state) = state_mut() {
                state.close_after_stop = true;
            }
            if state_mut().is_some_and(|state| state.host_child.is_some()) {
                request_stop();
            } else {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
            0
        }
        WM_DESTROY => {
            if !UI_FONTS.is_null() {
                for font in (*UI_FONTS).values() { DeleteObject(*font); }
                drop(Box::from_raw(UI_FONTS));
                UI_FONTS = std::ptr::null_mut();
            }
            DeleteObject(BG_BRUSH);
            DeleteObject(FIELD_BRUSH);
            DeleteObject(CARD_BRUSH);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn create_controls(hwnd: HWND) -> Result<()> {
    let instance = GetModuleHandleW(std::ptr::null());
    label(hwnd, instance, "P2Playr", 32, 22, 220, 38, 30)?;
    let subtitle = label(hwnd, instance, "HOST / YOUR COMMUNITY GAMING PC", 34, 64, 550, 22, 13)?;
    button(hwnd, instance, ID_MANUAL_CONNECT, "Connection help", 614, 32, 150, 40, false)?;
    button(hwnd, instance, ID_DASHBOARD, "Connect account", 780, 32, 188, 40, false)?;

    let hero = label(hwnd, instance, "Make room for more players.", 56, 128, 600, 36, 26)?;
    let note = label(hwnd, instance, "Test & share a game before hosting.", 56, 170, 590, 24, 16)?;
    button(hwnd, instance, ID_ENABLE, "Start hosting", 724, 130, 220, 44, true)?;
    button(hwnd, instance, ID_STOP, "Stop hosting", 724, 180, 105, 34, false)?;
    button(hwnd, instance, ID_RUN_BACKGROUND, "Minimize", 839, 180, 105, 34, false)?;
    let code_label = label(hwnd, instance, "Pairing code", 56, 200, 100, 24, 14)?;
    edit(hwnd, instance, ID_PAIR_CODE, "", 166, 196, 294, 32, true)?;
    button(hwnd, instance, ID_PAIR, "Connect PC", 470, 196, 174, 32, true)?;

    let games_saved_label = label(hwnd, instance, "Your game library", 56, 278, 370, 28, 21)?;
    label(hwnd, instance, "Test & share a game before players can find it.", 56, 312, 390, 18, 14)?;
    listbox(hwnd, instance, ID_INSTALLED, 56, 336, 390, 224)?;
    button(hwnd, instance, ID_TEST, "Test & share game", 56, 566, 390, 36, false)?;

    label(hwnd, instance, "Add a game", 510, 278, 200, 28, 21)?;
    button(hwnd, instance, ID_SCAN, "Scan libraries", 792, 276, 152, 34, false)?;
    button(hwnd, instance, ID_ADD_CUSTOM, "Browse .exe", 654, 276, 126, 34, false)?;
    listbox(hwnd, instance, ID_DISCOVERED, 510, 326, 434, 88)?;
    let title_label = label(hwnd, instance, "Game name", 510, 425, 434, 22, 14)?;
    edit(hwnd, instance, ID_TITLE, "", 510, 452, 434, 34, false)?;
    checkbox(hwnd, instance, ID_OFFLINE_CONFIRM, "This game supports offline play", 510, 494, 434, 30)?;
    button(hwnd, instance, ID_ADD_GAME, "Add to library", 510, 550, 208, 40, true)?;
    button(hwnd, instance, ID_ADVANCED, "Game settings", 730, 550, 214, 40, false)?;

    let game_id_label = label(hwnd, instance, "Catalog ID (optional)", 510, 320, 190, 22, 14)?;
    edit(hwnd, instance, ID_GAME_ID, "", 710, 316, 234, 30, false)?;
    let executable_label = label(hwnd, instance, "Game executable", 510, 352, 434, 22, 14)?;
    edit(hwnd, instance, ID_EXECUTABLE, "", 510, 378, 300, 30, false)?;
    button(hwnd, instance, ID_BROWSE, "Browse .exe", 822, 378, 122, 30, false)?;
    let process_label = label(hwnd, instance, "Launch arguments (one per line)", 510, 450, 250, 22, 13)?;
    multiline_edit(hwnd, instance, ID_LAUNCH_ARGS, 510, 478, 250, 50)?;
    let window_process_label = label(hwnd, instance, "Game process", 772, 450, 172, 22, 13)?;
    edit(hwnd, instance, ID_WINDOW_PROCESS, "", 772, 478, 172, 30, false)?;
    button(hwnd, instance, ID_USE_CUSTOM, "Use direct EXE", 772, 512, 172, 30, false)?;
    button(hwnd, instance, ID_CHECK_PC, "Check PC", 510, 550, 120, 40, false)?;
    button(hwnd, instance, ID_INSTALL_FFMPEG, "Video setup", 640, 550, 120, 40, false)?;

    let status_label = label(hwnd, instance, "ACTIVITY", 56, 642, 120, 22, 12)?;
    let status = label(hwnd, instance, "Ready", 56, 672, 888, 48, 15)?;
    let desktop_notice = label(hwnd, instance, "Share only while idle. Opening another app pauses remote game controls.", 32, 740, 936, 22, 13)?;
    let state = state_mut().context("Missing GUI state")?;
    state.controls.insert(ID_SUBTITLE, subtitle);
    state.controls.insert(ID_HERO_TITLE, hero);
    state.controls.insert(ID_HERO_NOTE, note);
    state.controls.insert(ID_TITLE_LABEL, title_label);
    state.controls.insert(ID_GAMES_SAVED_LABEL, games_saved_label);
    state.controls.insert(ID_STATUS_LABEL, status_label);
    state.controls.insert(ID_STATUS, status);
    state.controls.insert(ID_DESKTOP_NOTICE, desktop_notice);
    state.manual_connect_controls = vec![code_label, state.controls[&ID_PAIR_CODE], state.controls[&ID_PAIR]];
    state.advanced_controls = vec![game_id_label, state.controls[&ID_GAME_ID], executable_label,
        state.controls[&ID_EXECUTABLE], state.controls[&ID_LAUNCH_ARGS], process_label,
        window_process_label, state.controls[&ID_WINDOW_PROCESS], state.controls[&ID_USE_CUSTOM]];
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
    set_font(control, scale(if font_size > 0 { font_size } else { 14 }));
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
        anyhow::bail!("Could not create a text field");
    }
    set_font(control, scale(16));
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn checkbox(
    hwnd: HWND,
    instance: windows_sys::Win32::Foundation::HINSTANCE,
    id: i32,
    text: &str,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<()> {
    let class = wide("BUTTON");
    let text = wide(text);
    let control = CreateWindowExW(
        0,
        class.as_ptr(),
        text.as_ptr(),
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX as u32,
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
        anyhow::bail!("Could not create the offline-play confirmation");
    }
    SetWindowTheme(control, wide("").as_ptr(), wide("").as_ptr());
    set_font(control, scale(16));
    state_mut()
        .context("Missing GUI state")?
        .controls
        .insert(id, control);
    Ok(())
}

unsafe fn offline_play_confirmation_checked() -> bool {
    state_mut()
        .and_then(|state| state.controls.get(&ID_OFFLINE_CONFIRM).copied())
        .is_some_and(|control| SendMessageW(control, BM_GETCHECK, 0, 0) == BST_CHECKED as isize)
}

unsafe fn clear_offline_confirmation() {
    if let Some(control) =
        state_mut().and_then(|state| state.controls.get(&ID_OFFLINE_CONFIRM).copied())
    {
        SendMessageW(control, BM_SETCHECK, BST_UNCHECKED as usize, 0);
    }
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
        0,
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
    set_font(control, scale(16));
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
    let _ = default;
    let style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | 0x000b; // Native owner-drawn button.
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
    set_font(control, scale(16));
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
        | LBS_NOINTEGRALHEIGHT as u32
        | 0x0010 | 0x0040; // Owner-drawn fixed-height rows, with accessible strings.
    let control = CreateWindowExW(
        0,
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
    set_font(control, scale(16));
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
    if let Some(font) = (*UI_FONTS).get(&height) {
        SendMessageW(hwnd, WM_SETFONT, *font as usize, 1);
        return;
    }
    let font = CreateFontW(
        -height,
        0,
        0,
        0,
        if height >= scale(20) { 600 } else { FW_NORMAL as i32 },
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        0,
        0,
        5, // ClearType text on the native Windows surface.
        (DEFAULT_PITCH | FF_DONTCARE) as u32,
        wide("Segoe UI").as_ptr(),
    );
    if !font.is_null() {
        (*UI_FONTS).insert(height, font);
        SendMessageW(hwnd, WM_SETFONT, font as usize, 1);
    }
}

unsafe fn paint_dashboard(hwnd: HWND, dc: HDC) {
    let mut bounds: RECT = std::mem::zeroed();
    windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect(hwnd, &mut bounds);
    FillRect(dc, &bounds, BG_BRUSH);
    let saved = SaveDC(dc);
    let pen = CreatePen(0, 1, 0x00403029);
    SelectObject(dc, pen);
    SelectObject(dc, CARD_BRUSH);
    for (x,y,w,h) in [(32,108,936,134),(32,254,438,354),(486,254,482,354),(32,628,936,106)] {
        RoundRect(dc, scale(x), scale(y), scale(x+w), scale(y+h), scale(22), scale(22));
    }
    let accent = CreateSolidBrush(ACCENT);
    let accent_pen = CreatePen(0, 1, ACCENT);
    SelectObject(dc, accent); SelectObject(dc, accent_pen);
    RoundRect(dc, scale(32), scale(108), scale(38), scale(242), scale(5), scale(5));
    RestoreDC(dc, saved);
    DeleteObject(pen); DeleteObject(accent); DeleteObject(accent_pen);
}

unsafe fn draw_game_row(item: &DRAWITEMSTRUCT) {
    if item.itemID == u32::MAX { return; }
    let dc = item.hDC;
    let saved = SaveDC(dc);
    let length = SendMessageW(item.hwndItem, 0x018a, item.itemID as usize, 0);
    if length < 0 { RestoreDC(dc, saved); return; }
    let mut text = vec![0u16; length as usize + 1];
    SendMessageW(item.hwndItem, 0x0189, item.itemID as usize, text.as_mut_ptr() as LPARAM);
    let text = String::from_utf16_lossy(&text[..length as usize]);
    let parts = text.split('·').map(str::trim).collect::<Vec<_>>();
    FillRect(dc, &item.rcItem, CARD_BRUSH);
    let selected = item.itemState & ODS_SELECTED != 0;
    let fill = CreateSolidBrush(if selected { 0x00513c37 } else { FIELD });
    let pen = CreatePen(0, 1, if selected { ACCENT } else { FIELD });
    SelectObject(dc, fill); SelectObject(dc, pen);
    let mut r = item.rcItem; r.bottom -= scale(6);
    RoundRect(dc, r.left, r.top, r.right, r.bottom, scale(10), scale(10));
    SelectObject(dc, SendMessageW(item.hwndItem, 0x0031, 0, 0) as _);
    SetBkMode(dc, TRANSPARENT as i32); SetTextColor(dc, INK);
    r.left += scale(14); r.right -= scale(14); r.top += scale(7); r.bottom = r.top + scale(22);
    DrawTextW(dc, wide(parts.first().copied().unwrap_or("")).as_ptr(), -1, &mut r, DT_SINGLELINE | DT_END_ELLIPSIS);
    SetTextColor(dc, MUTED); r.top += scale(23); r.bottom += scale(23);
    DrawTextW(dc, wide(parts.get(1).copied().unwrap_or("Installed on this PC")).as_ptr(), -1, &mut r, DT_SINGLELINE | DT_END_ELLIPSIS);
    if item.itemState & ODS_FOCUS != 0 { DrawFocusRect(dc, &item.rcItem); }
    RestoreDC(dc, saved); DeleteObject(fill); DeleteObject(pen);
}

unsafe fn update_hosting_visuals() {
    let Some(state) = state_mut() else { return; };
    let running = state.host_child.is_some();
    let stopping = state.stop_started.is_some();
    let connected = state.paired_machine_id.is_some();
    let title = if stopping { "Finishing your hosting session…" } else if running { "Hosting connected" } else if connected { "Share a tested game to get started." } else { "Make room for more players." };
    let note = if running {
        "Only tested, shared games appear. Keep this PC idle."
    } else if connected {
        "Test & share a game, then start hosting."
    } else {
        "Connect your account, add a game, then test & share it before hosting."
    };
    for (id, text) in [(ID_HERO_TITLE,title),(ID_HERO_NOTE,note)] {
        if let Some(control) = state.controls.get(&id) { SetWindowTextW(*control, wide(text).as_ptr()); }
    }
    for (id, enabled) in [(ID_ENABLE, connected && !running && !stopping), (ID_STOP,running && !stopping), (ID_RUN_BACKGROUND,running)] {
        if let Some(control) = state.controls.get(&id) {
            windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow(*control, enabled as i32);
            InvalidateRect(*control, std::ptr::null(), 0);
        }
    }
}

unsafe fn draw_button(lparam: LPARAM) {
    let item = &*(lparam as *const DRAWITEMSTRUCT);
    if matches!(item.CtlID as i32, ID_INSTALLED | ID_DISCOVERED) { draw_game_row(item); return; }
    let disabled = item.itemState & ODS_DISABLED != 0;
    let primary = matches!(item.CtlID as i32, ID_ENABLE | ID_ADD_GAME | ID_PAIR);
    let color = if disabled { SURFACE } else if item.itemState & ODS_SELECTED != 0 { 0x00ce8b96 } else if primary { ACCENT } else { SURFACE };
    let dc = item.hDC;
    let saved = SaveDC(dc);
    FillRect(dc, &item.rcItem, CARD_BRUSH);
    let brush = CreateSolidBrush(color);
    let pen = CreatePen(0, 1, if primary { color } else { 0x00504039 });
    SelectObject(dc, brush);
    SelectObject(dc, pen);
    let r = item.rcItem;
    RoundRect(dc, r.left, r.top, r.right, r.bottom, scale(12), scale(12));
    let font = SendMessageW(item.hwndItem, 0x0031, 0, 0);
    SelectObject(dc, font as _);
    SetBkMode(dc, TRANSPARENT as i32);
    SetTextColor(dc, if primary && !disabled { BG } else if disabled { 0x008d9b91 } else { INK });
    let mut caption = vec![0u16; GetWindowTextLengthW(item.hwndItem).max(0) as usize + 1];
    GetWindowTextW(item.hwndItem, caption.as_mut_ptr(), caption.len() as i32);
    let mut rect = r;
    DrawTextW(dc, caption.as_ptr(), -1, &mut rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    if item.itemState & ODS_FOCUS != 0 {
        rect.left += 4; rect.top += 4; rect.right -= 4; rect.bottom -= 4;
        DrawFocusRect(dc, &rect);
    }
    RestoreDC(dc, saved);
    DeleteObject(brush); DeleteObject(pen);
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
        ID_MANUAL_CONNECT => toggle_manual_connect(),
        ID_ADVANCED => toggle_advanced(),
        ID_USE_CUSTOM => toggle_custom_launch(),
        ID_ADD_CUSTOM => begin_custom_game_import(),
        ID_RUN_BACKGROUND => minimize_host_window(),
        ID_GAME_ID | ID_TITLE | ID_EXECUTABLE if notification == 0x0300 => {
            clear_offline_confirmation()
        }
        _ => {}
    }
}

unsafe fn pair_machine() {
    let code = field_text(ID_PAIR_CODE).trim().to_owned();
    if code.is_empty() {
        set_status("Paste the one-time pairing code from the host dashboard.");
        return;
    }
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = app::pair_from_code(&code).await;
        let message = result
            .map(|_| {
                "PC connected. Add a game, test & share it, then start hosting."
                    .into()
            })
            .unwrap_or_else(|error| format!("Could not connect this PC: {error:#}"));
        let _ = tx.send(Completion::Status(message));
    });
    clear_field(ID_PAIR_CODE);
    set_status("Connecting this PC with the one-time code…");
}

unsafe fn toggle_manual_connect() {
    let visible = state_mut().is_some_and(|state| !state.manual_connect_visible);
    set_manual_connect_visible(visible);
    set_status(if visible {
        "Paste the dashboard's single-use pairing code. It expires after five minutes."
    } else {
        "Click Sign in to connect your account in your browser."
    });
}

unsafe fn set_manual_connect_visible(visible: bool) {
    if let Some(state) = state_mut() {
        state.manual_connect_visible = visible;
        for control in &state.manual_connect_controls {
            ShowWindow(*control, if visible { SW_SHOW } else { SW_HIDE });
        }
        if let Some(toggle) = state.controls.get(&ID_MANUAL_CONNECT) {
            SetWindowTextW(
                *toggle,
                wide(if visible {
                    "Hide code"
                } else {
                    "Connection help"
                })
                .as_ptr(),
            );
        }
    }
}

unsafe fn set_connection_copy(connected: bool) {
    let Some(state) = state_mut() else {
        return;
    };
    if let Some(button) = state.controls.get(&ID_DASHBOARD) {
        SetWindowTextW(
            *button,
            wide(if connected {
                "Open dashboard"
            } else {
                "Sign in"
            })
            .as_ptr(),
        );
    }
    if let Some(subtitle) = state.controls.get(&ID_SUBTITLE) {
        SetWindowTextW(
            *subtitle,
            wide(if connected {
                "HOST / ACCOUNT CONNECTED"
            } else {
                "Connect your account, then test and share a game before hosting."
            })
            .as_ptr(),
        );
    }
}

unsafe fn toggle_advanced() {
    let visible = state_mut().is_some_and(|state| !state.advanced_visible);
    set_advanced_visible(visible);
    set_status(if visible {
        "Advanced settings are local to this PC. Launcher IDs and EXE arguments are never uploaded."
    } else {
        "Select an installed game, choose its exact game EXE, then add and test it."
    });
}

unsafe fn set_advanced_visible(visible: bool) {
    if let Some(state) = state_mut() {
        state.advanced_visible = visible;
        for control in &state.advanced_controls {
            ShowWindow(*control, if visible { SW_SHOW } else { SW_HIDE });
        }
        if let Some(toggle) = state.controls.get(&ID_ADVANCED) {
            SetWindowTextW(
                *toggle,
                wide(if visible {
                    "Done"
                } else {
                    "Game settings"
                })
                .as_ptr(),
            );
        }
    }
    reposition_advanced_layout(visible);
    update_custom_launch_button();
}

unsafe fn reposition_advanced_layout(visible: bool) {
    for id in [ID_DISCOVERED, ID_SCAN, ID_ADD_CUSTOM, ID_OFFLINE_CONFIRM, ID_ADD_GAME] {
        if let Some(control) = state_mut().and_then(|s| s.controls.get(&id).copied()) {
            ShowWindow(control, if visible { SW_HIDE } else { SW_SHOW });
        }
    }
    for id in [ID_BROWSE, ID_CHECK_PC, ID_INSTALL_FFMPEG] {
        if let Some(control) = state_mut().and_then(|s| s.controls.get(&id).copied()) {
            ShowWindow(control, if visible { SW_SHOW } else { SW_HIDE });
        }
    }
    move_control(ID_TITLE_LABEL, 510, if visible { 410 } else { 425 });
    if let Some(title) = state_mut().and_then(|s| s.controls.get(&ID_TITLE).copied()) {
        SetWindowPos(title, std::ptr::null_mut(), scale(if visible { 710 } else { 510 }),
            scale(if visible { 412 } else { 452 }), scale(if visible { 234 } else { 434 }), scale(30), SWP_NOACTIVATE | SWP_NOZORDER);
    }
    if let Some(hwnd) = state_mut().map(|s| s.hwnd) {
        InvalidateRect(hwnd, std::ptr::null(), 0);
    }
}

unsafe fn move_control(id: i32, x: i32, y: i32) {
    if let Some(control) = state_mut().and_then(|state| state.controls.get(&id).copied()) {
        SetWindowPos(
            control,
            std::ptr::null_mut(),
            scale(x),
            scale(y),
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
        );
    }
}

unsafe fn minimize_host_window() {
    if let Some(state) = state_mut() {
        if state.host_child.is_some() {
            ShowWindow(state.hwnd, SW_MINIMIZE);
            return;
        }
    }
    set_status("Start hosting before minimizing the P2Playr Host window.");
}

unsafe fn poll_pairing_state() {
    let Some(state) = state_mut() else {
        return;
    };
    if state.pairing_poll_at.elapsed() < Duration::from_secs(1) {
        return;
    }
    state.pairing_poll_at = Instant::now();
    let Ok(config) = config::load() else {
        return;
    };
    let config_stamp = pairing_config_stamp();
    let changed = state_mut().is_some_and(|state| {
        if state.paired_machine_id.as_deref() == Some(config.machine_id.as_str())
            && state.paired_config_stamp == config_stamp
        {
            false
        } else {
            state.paired_machine_id = Some(config.machine_id.clone());
            state.paired_config_stamp = config_stamp;
            true
        }
    });
    if changed {
        set_connection_copy(true);
        clear_field(ID_PAIR_CODE);
        set_manual_connect_visible(false);
        refresh_installed();
        set_status("Account connected. Add a game, then test and share it before hosting.");
    }
}

fn pairing_config_stamp() -> Option<(SystemTime, u64)> {
    let path = config::path().ok()?;
    let metadata = std::fs::metadata(path).ok()?;
    Some((metadata.modified().ok()?, metadata.len()))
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
    let Some(index) = selected_index(ID_DISCOVERED) else {
        return;
    };
    let Some((title, store, suggested_exe, launch_strategy)) = state_mut().and_then(|state| {
        state.discovered.get(index).map(|game| {
            (
                game.title.clone(),
                game.store,
                game.suggested_exe.clone(),
                game.launch_strategy.clone(),
            )
        })
    }) else {
        return;
    };
    if let Some(state) = state_mut() {
        state.selected_discovered = Some(index);
        state.launch_strategy_override = None;
    }
    clear_offline_confirmation();
    set_field(ID_TITLE, &title);
    let executable_hint = if let Some(exe) = &suggested_exe {
        set_field(ID_EXECUTABLE, &exe.to_string_lossy());
        format!(
            " Suggested executable {} is selected; use Choose .exe to change it.",
            exe.file_name().unwrap_or_default().to_string_lossy()
        )
    } else {
        clear_field(ID_EXECUTABLE);
        " Choose the game's exact .exe using Choose .exe.".to_owned()
    };
    let strategy_hint = match &launch_strategy.method {
        config::LaunchMethod::SteamApp { app_id, .. } => {
            format!("Steam App ID {app_id}; sign in through Steam as usual")
        }
        config::LaunchMethod::EpicApp { launch_uri, .. } if launch_uri.is_some() => {
            "Epic launch shortcut verified; sign in through Epic as usual".into()
        }
        config::LaunchMethod::EpicApp { .. } => {
            "Epic install found; no matching launcher shortcut. Open Advanced settings to use Custom EXE.".into()
        }
        config::LaunchMethod::CustomExe => "Custom EXE launch".into(),
    };
    update_custom_launch_button();
    set_status(&format!(
        "{store} · {strategy_hint}.{executable_hint} Discovery does not mean the game is tested."
    ));
}

fn reset_custom_import_selection(
    selected_discovered: &mut Option<usize>,
    launch_strategy_override: &mut Option<config::LaunchStrategy>,
) {
    *selected_discovered = None;
    *launch_strategy_override = Some(config::LaunchStrategy::default());
}

unsafe fn begin_custom_game_import() {
    if let Some(state) = state_mut() {
        reset_custom_import_selection(
            &mut state.selected_discovered,
            &mut state.launch_strategy_override,
        );
        if let Some(list) = state.controls.get(&ID_DISCOVERED) {
            SendMessageW(*list, LB_SETCURSEL, usize::MAX, 0);
        }
    }
    clear_offline_confirmation();
    clear_field(ID_GAME_ID);
    clear_field(ID_TITLE);
    clear_field(ID_EXECUTABLE);
    clear_field(ID_LAUNCH_ARGS);
    clear_field(ID_WINDOW_PROCESS);
    update_custom_launch_button();
    set_status("Choose a game .exe. It will be added privately with the Custom EXE launcher.");

    let Some(path) = choose_executable(&PathBuf::new()) else {
        set_status("Custom game import is selected. Choose an .exe to add it privately.");
        return;
    };
    let title = readable_title_from_executable(&path);
    set_field(ID_EXECUTABLE, &path.to_string_lossy());
    set_field(ID_TITLE, &title);
    set_status(&format!(
        "{title} will be added as a private Custom EXE. Review details under Advanced settings if needed."
    ));
}

fn readable_title_from_executable(path: &std::path::Path) -> String {
    let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
        return String::new();
    };
    let chars: Vec<char> = stem.chars().collect();
    let mut title = String::with_capacity(stem.len() + 8);
    for (index, character) in chars.iter().copied().enumerate() {
        if !character.is_alphanumeric() {
            if !title.is_empty() && !title.ends_with(' ') {
                title.push(' ');
            }
            continue;
        }
        let previous = index.checked_sub(1).and_then(|index| chars.get(index));
        let next = chars.get(index + 1);
        let camel_boundary = character.is_uppercase()
            && previous.is_some_and(|previous| {
                previous.is_lowercase()
                    || previous.is_numeric()
                    || (previous.is_uppercase() && next.is_some_and(|next| next.is_lowercase()))
            });
        if camel_boundary && !title.is_empty() && !title.ends_with(' ') {
            title.push(' ');
        }
        if title.is_empty() || title.ends_with(' ') {
            title.extend(character.to_uppercase());
        } else {
            title.push(character);
        }
    }
    title.trim().to_owned()
}

unsafe fn toggle_custom_launch() {
    let Some(state) = state_mut() else {
        return;
    };
    if state.selected_discovered.is_none() {
        set_status("Select an installed Steam or Epic game first. For a game outside those libraries, add a Custom EXE.");
        return;
    }
    if state.launch_strategy_override.is_some() {
        state.launch_strategy_override = None;
        update_custom_launch_button();
        set_status("Using the detected store launcher for this game.");
    } else {
        state.launch_strategy_override = Some(config::LaunchStrategy::default());
        update_custom_launch_button();
        set_status("Using the selected game EXE directly. Its exact path and any launch arguments stay on this PC.");
    }
}

unsafe fn update_custom_launch_button() {
    let Some(state) = state_mut() else {
        return;
    };
    let text = if state.launch_strategy_override.is_some() {
        "Use detected launcher"
    } else {
        "Use Custom EXE"
    };
    if let Some(button) = state.controls.get(&ID_USE_CUSTOM) {
        SetWindowTextW(*button, wide(text).as_ptr());
        ShowWindow(
            *button,
            if state.advanced_visible && state.selected_discovered.is_some() {
                SW_SHOW
            } else {
                SW_HIDE
            },
        );
    }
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
        clear_offline_confirmation();
        set_field(ID_EXECUTABLE, &path.to_string_lossy());
        if field_text(ID_TITLE).trim().is_empty() {
            if let Some(title) = path.file_stem() {
                set_field(ID_TITLE, &title.to_string_lossy());
            }
        }
        if let Some(name) = path.file_name() {
            set_status(&format!("Selected game EXE: {}", name.to_string_lossy()));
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
    if !offline_play_confirmation_checked() {
        set_status("Confirm that this game supports offline play before adding it.");
        return;
    }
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
    let discovered = state
        .selected_discovered
        .and_then(|index| state.discovered.get(index))
        .cloned();
    let launch_strategy = state
        .launch_strategy_override
        .clone()
        .or_else(|| discovered.as_ref().map(|game| game.launch_strategy.clone()))
        .unwrap_or_default();
    let install_root = if matches!(&launch_strategy.method, config::LaunchMethod::CustomExe) {
        None
    } else {
        discovered.map(|game| game.install_dir)
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = if game_id.is_empty() {
            app::add_personal_game_with_strategy(
                exe,
                Some(title),
                launch_args,
                window_process,
                launch_strategy,
                install_root,
            )
            .await
        } else {
            app::add_game_with_strategy(
                game_id,
                exe,
                Some(title),
                launch_args,
                window_process,
                launch_strategy,
                install_root,
            )
            .await
        }
        .map_err(|error| format!("{error:#}"));
        let _ = tx.send(Completion::Added(result));
    });
    set_status(if is_private {
        "Adding this private game on this PC…"
    } else {
        "Saving this catalog game on this PC…"
    });
}

unsafe fn test_selected_game() {
    let Some(game) = selected_installed() else {
        set_status("Select a saved game to run its capture test and share it.");
        return;
    };
    test_game(game);
}

unsafe fn test_game(game: LocalGame) {
    let launch_wait = match &game.launch_strategy.method {
        config::LaunchMethod::SteamApp { .. } | config::LaunchMethod::EpicApp { .. } =>
            "Steam or Epic may take up to 3 minutes to open the game. Sign in, finish updates, or click Play on this PC if the launcher asks; launcher screens are not streamed. The capture and audio test takes about 15–40 seconds after the game opens.",
        config::LaunchMethod::CustomExe =>
            "The selected game may take up to 60 seconds to open. The capture and audio test takes about 15–40 seconds after it opens.",
    };
    let status_message = format!("Testing {} before sharing it. {launch_wait}", game.title);
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let setup = tokio::task::spawn_blocking(app::doctor)
            .await
            .map_err(|error| anyhow::anyhow!("PC setup check failed: {error}"))
            .and_then(|result| result);
        if let Err(error) = setup {
            let message = format!("{error:#}");
            if app::doctor_requires_ffmpeg_install(&message) {
                let _ = tx.send(Completion::NeedVideoComponent(Some(PendingOperation::Test(game))));
                return;
            }
            let _ = tx.send(Completion::TestDone(format!("PC setup needs attention: {message}")));
            return;
        }
        let message = match app::test_installation(game.id.clone()).await {
            Err(error) => format!(
                "Test & share stopped for {}: {error:#}. No publish request was sent. Check the game, launcher, PC setup, or connection details, then retry.",
                game.title
            ),
            Ok(personal_game) => match app::enable_tested_game(game.id.clone()).await {
                Err(error) => format!(
                    "Capture passed for {}, but P2Playr could not enable its listing: {error:#}. Check the connection and retry Test & share game.",
                    game.title
                ),
                Ok(()) if !personal_game => format!(
                    "Capture passed and {} is enabled in the P2Playr catalog. Players can find it while hosting is on; keep this PC idle and the app running.",
                    game.title
                ),
                Ok(()) => match app::publish_tested_game(game.id).await {
                    Ok(()) => format!(
                        "{} passed capture and is shared. Players can find it while hosting is on; keep this PC idle and the app running.",
                        game.title
                    ),
                    Err(error) => format!(
                        "Capture passed and {} is enabled on this PC, but sharing was not confirmed: {error:#}. Check game eligibility and the connection, then retry Test & share game.",
                        game.title
                    ),
                },
            },
        };
        let _ = tx.send(Completion::TestDone(message));
    });
    set_status(&status_message);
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
        let result = app::doctor();
        match result {
            Ok(()) => {
                let _ = tx.send(Completion::ServeStarted(Ok(())));
            }
            Err(error) => {
                let message = format!("{error:#}");
                if app::doctor_requires_ffmpeg_install(&message) {
                    let _ = tx.send(Completion::NeedVideoComponent(Some(PendingOperation::Host)));
                } else {
                    let _ = tx.send(Completion::ServeStarted(Err(message)));
                }
            }
        }
    });
    set_status("Checking FFmpeg and NVENC. Test & share a game first; only shared games appear to players.");
}

unsafe fn check_pc() {
    let Some(state) = state_mut() else {
        return;
    };
    let tx = state.tx.clone();
    state.runtime.spawn_blocking(move || {
        match app::doctor() {
            Ok(()) if vigem_client::Client::connect().is_ok() => {
                let _ = tx.send(Completion::Prerequisites("PC setup is ready: FFmpeg, NVIDIA encoding, audio, keyboard/mouse and virtual gamepad are ready.".into()));
            }
            Ok(()) => {
                let _ = tx.send(Completion::Prerequisites("PC setup is ready: FFmpeg, NVIDIA encoding, audio and keyboard/mouse are ready. Virtual gamepad is unavailable; keyboard fallback works.".into()));
            }
            Err(error) => {
                let message = format!("{error:#}");
                if app::doctor_requires_ffmpeg_install(&message) {
                    let _ = tx.send(Completion::NeedVideoComponent(None));
                } else {
                    let _ = tx.send(Completion::Prerequisites(format!("PC setup needs attention: {message}")));
                }
            }
        }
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
    let resume = state.pending_after_video_install.take();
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
            Ok("FFmpeg installed and PC checks passed. You can now test & share a game or start hosting.".to_owned())
        });
        let result = result.map_err(|error| format!(
            "Video component setup needs attention: {error}. This installs only for your Windows account from the WinGet source and does not change firewall or admin settings."
        ));
        let _ = tx.send(Completion::FfmpegInstallDone { result, resume });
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
    state.stop_confirmed = None;
    if let Some(mut child_stdin) = state.host_stdin.take() {
        // This pipe belongs only to the GUI-started `serve --supervised` child.
        // A single byte is bounded and dropping the writer also signals EOF.
        let _ = child_stdin.write_all(b"\n");
    }
    let tx = state.tx.clone();
    state.runtime.spawn(async move {
        let result = app::off().await.map_err(|error| format!("{error:#}"));
        let _ = tx.send(Completion::Stopped(result));
    });
    set_status("Stopping sessions and disabling this host…");
}

unsafe fn open_dashboard() {
    if config::load().is_err() {
        let Some(state) = state_mut() else { return; };
        if state.signing_in { set_status("Finish signing in in your browser. The app will connect automatically."); return; }
        state.signing_in = true;
        let tx = state.tx.clone();
        state.runtime.spawn(async move {
            let browser_tx = tx.clone();
            let result = app::sign_in_pc(move |url| { let _ = browser_tx.send(Completion::SigninBrowser(url)); }).await
                .map_err(|error| format!("Could not sign in: {error:#}"));
            let _ = tx.send(Completion::SignedIn(result));
        });
        set_status("Opening sign-in… New here? Create your account on the same page.");
        return;
    }
    open_browser_url("https://p2playr.com/host");
}

unsafe fn open_browser_url(url: &str) {
    let operation = wide("open");
    let url = wide(url);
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
            Completion::SigninBrowser(url) => { open_browser_url(&url); set_status("Sign in in your browser, then click Connect this PC. This window will update automatically."); }
            Completion::SignedIn(result) => {
                if let Some(state) = state_mut() { state.signing_in = false; }
                match result {
                    Ok(message) => { refresh_installed(); set_connection_copy(true); set_status(&message); }
                    Err(message) => set_status(&message),
                }
            }
            Completion::Status(message) => set_status(&message),
            Completion::Discovered(games) => {
                if let Some(state) = state_mut() {
                    state.discovered = games;
                    state.selected_discovered = None;
                    state.launch_strategy_override = None;
                    fill_list(
                        ID_DISCOVERED,
                        state
                            .discovered
                            .iter()
                            .map(|game| {
                                format!(
                                    "{}  ·  {}  ·  {}",
                                    game.title,
                                    game.store,
                                    match &game.launch_strategy.method {
                                        config::LaunchMethod::SteamApp { app_id, .. } =>
                                            format!("Steam App {app_id}"),
                                        config::LaunchMethod::EpicApp { launch_uri, .. }
                                            if launch_uri.is_some() =>
                                            "Epic shortcut ready".into(),
                                        config::LaunchMethod::EpicApp { .. } =>
                                            "Epic manual setup".into(),
                                        config::LaunchMethod::CustomExe => "Custom EXE".into(),
                                    }
                                )
                            })
                            .collect(),
                    );
                    let count = state.discovered.len();
                    if count == 0 {
                        set_status("No installed Steam or Epic games were found. Choose a local .exe to add a private entry, then test & share it.");
                    } else {
                        set_status(&format!("Found {count} game(s). Select one to add privately, confirm offline play, then test & share it."));
                    }
                }
                clear_offline_confirmation();
                update_custom_launch_button();
            }
            Completion::Added(Ok(_id)) => {
                set_status("Game added to your library. Select it and choose Test & share game before hosting.");
                refresh_installed();
            }
            Completion::Added(Err(error)) => {
                set_status(&format!("Could not add game: {error}"));
                refresh_installed();
            }
            Completion::TestDone(message) => set_status(&message),
            Completion::Prerequisites(message) => set_status(&message),
            Completion::NeedVideoComponent(resume) => {
                if let Some(state) = state_mut() {
                    if let Some(button) = state.controls.get(&ID_INSTALL_FFMPEG) {
                        ShowWindow(*button, SW_SHOW);
                    }
                    if resume.is_some() {
                        state.pending_after_video_install = resume;
                    }
                }
                set_status("P2Playr needs its Windows video component. Select Install video component to continue; the requested test or hosting action will resume after setup.");
            }
            Completion::FfmpegInstallDone { result, resume } => {
                if let Some(state) = state_mut() {
                    state.installing_ffmpeg = false;
                }
                match result {
                    Ok(message) => {
                        set_status(&message);
                        match resume {
                            Some(PendingOperation::Host) => enable_hosting(),
                            Some(PendingOperation::Test(game)) => test_game(game),
                            None => {}
                        }
                    }
                    Err(message) => {
                        if let Some(state) = state_mut() {
                            state.pending_after_video_install = resume;
                        }
                        set_status(&message)
                    }
                }
            }
            Completion::ServeStarted(Err(error)) => {
                set_status(&format!("Host prerequisites need attention: {error}"))
            }
            Completion::ServeStarted(Ok(())) => start_host_child(),
            Completion::Stopped(Ok(())) => {
                let mut status = None;
                let mut close_window = None;
                if let Some(state) = state_mut() {
                    state.stop_confirmed = Some(true);
                    if state.host_child.is_some() {
                        state.stop_started = Some(Instant::now());
                        status = Some("Hosting disabled. Waiting for the host process to finish…");
                    } else {
                        state.stop_started = None;
                        state.stop_confirmed = None;
                        status = Some("Hosting disabled. Host agent stopped.");
                        if state.close_after_stop {
                            close_window = Some(state.hwnd);
                        }
                    }
                }
                if let Some(status) = status {
                    set_status(status);
                }
                if let Some(hwnd) = close_window {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
            }
            Completion::Stopped(Err(error)) => {
                let message = format!("Could not confirm STOP HOSTING: {error}. The host will retry shutdown; check the dashboard.");
                let mut close_window = None;
                if let Some(state) = state_mut() {
                    state.stop_confirmed = Some(false);
                    if state.host_child.is_some() {
                        state.stop_started = Some(Instant::now() - Duration::from_secs(10));
                    } else {
                        state.stop_started = None;
                        state.stop_confirmed = None;
                        if state.close_after_stop {
                            close_window = Some(state.hwnd);
                        }
                    }
                }
                set_status(&message);
                if let Some(hwnd) = close_window {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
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
        .arg("--supervised")
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(stderr))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    match child {
        Ok(mut child) => {
            let child_stdin = child.stdin.take();
            if let Some(state) = state_mut() {
                state.host_child = Some(child);
                state.host_stdin = child_stdin;
                if let Some(button) = state.controls.get(&ID_RUN_BACKGROUND) {
                    ShowWindow(*button, SW_SHOW);
                }
            }
            set_status("Hosting is on. Only tested and shared games are available to players. Keep this PC idle; you can minimize this window.");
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
    let mut exit_status: Option<String> = None;
    let mut close_window = None;
    match child.try_wait() {
        Ok(Some(exit)) => {
            let was_stopping = state.stop_started.is_some();
            let stop_confirmed = state.stop_confirmed;
            state.host_child = None;
            state.host_stdin = None;
            if let Some(button) = state.controls.get(&ID_RUN_BACKGROUND) {
                ShowWindow(*button, SW_HIDE);
            }
            let confirmation_pending = was_stopping && stop_confirmed.is_none();
            if confirmation_pending {
                // The child can exit before app::off() reports its API result.
                // Keep the pending stop state so the completion can publish
                // the final, confirmed status instead of racing this poll.
                state.stop_started = Some(Instant::now());
            } else {
                state.stop_started = None;
                state.stop_confirmed = None;
            }
            exit_status = Some(
                host_exit_status_message(exit.success(), was_stopping, stop_confirmed).to_owned(),
            );
            if was_stopping && state.close_after_stop && !confirmation_pending {
                close_window = Some(state.hwnd);
            }
        }
        Err(error) => exit_status = Some(format!("Could not check the host process: {error}")),
        Ok(None) => {
            if let Some(started) = state.stop_started {
                if started.elapsed() > Duration::from_secs(15) {
                    let _ = child.kill();
                    exit_status = Some(
                        "Host did not exit after Stop Hosting; closed the local agent process."
                            .to_owned(),
                    );
                    state.stop_started = Some(Instant::now());
                }
            }
        }
    }
    if let Some(status) = exit_status {
        set_status(&status);
    }
    if let Some(hwnd) = close_window {
        PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
}

fn host_exit_status_message(
    exit_success: bool,
    stop_requested: bool,
    stop_confirmed: Option<bool>,
) -> &'static str {
    if stop_requested {
        return match stop_confirmed {
            Some(true) => "Hosting disabled. Host agent stopped.",
            Some(false) => {
                "Host agent stopped, but hosting was not confirmed. Check the dashboard."
            }
            None => "Host agent stopped. Confirming hosting is disabled…",
        };
    }
    if exit_success {
        "Host agent stopped."
    } else {
        "Host agent exited unexpectedly. Check pairing, API reachability, and FFmpeg."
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
                    launch_strategy: installation.launch_strategy,
                    install_root: installation.install_root,
                })
                .collect();
            (games, state.hwnd)
        }
        (Err(_), _) => return,
        (_, None) => return,
    };
    let items = games
        .iter()
        .map(|game| {
            let launcher = match &game.launch_strategy.method {
                config::LaunchMethod::CustomExe => "Custom EXE",
                config::LaunchMethod::SteamApp { .. } => "Steam",
                config::LaunchMethod::EpicApp { launch_uri, .. } if launch_uri.is_some() => "Epic",
                config::LaunchMethod::EpicApp { .. } => "Epic · manual setup",
            };

            let _install_root = &game.install_root;
            format!("{}  ·  {launcher}", game.title)
        })
        .collect::<Vec<_>>();
    if let Some(state) = state_mut() {
        state.installed = games;
    }
    fill_list(ID_INSTALLED, items);
    set_field(ID_GAMES_SAVED_LABEL, &format!("Your game library   /   {}", state_mut().map_or(0, |s| s.installed.len())));
    let _ = hwnd;
}

fn is_legacy_starter_fixture(title: &str, executable: &std::path::Path) -> bool {
    title.eq_ignore_ascii_case("NextroHub Starter Game")
        && executable
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("NextroHubStarterGame.exe"))
}

unsafe fn scale(value: i32) -> i32 {
    let dpi = state_mut().map_or(96, |state| state.dpi.max(72));
    ((value as i64 * dpi as i64 + 48) / 96) as i32
}

// Keep the complete setup visible on small laptops and at high display scaling.
unsafe fn dashboard_dpi() -> u32 {
    let mut work: RECT = std::mem::zeroed();
    let measured = windows_sys::Win32::UI::WindowsAndMessaging::SystemParametersInfoW(
        0x0030, 0, &mut work as *mut RECT as *mut _, 0,
    );
    let system = GetDpiForSystem().max(96);
    if measured == 0 { return system; }
    let fit = ((work.right - work.left).max(1) as u32 * 96 / 1032)
        .min((work.bottom - work.top).max(1) as u32 * 96 / 828);
    system.min(fit).max(72)
}

unsafe fn selected_installed() -> Option<LocalGame> {
    let index = selected_index(ID_INSTALLED)?;
    state_mut()?.installed.get(index).cloned()
}

#[cfg(test)]
mod tests {
    use super::{
        host_exit_status_message, is_legacy_starter_fixture, readable_title_from_executable,
        reset_custom_import_selection,
    };
    use crate::config::{LaunchMethod, LaunchStrategy, LAUNCH_STRATEGY_VERSION};
    use std::path::Path;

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

    #[test]
    fn custom_import_clears_store_selection_and_forces_custom_exe() {
        let mut selected_discovered = Some(2);
        let mut launch_strategy_override = Some(LaunchStrategy {
            version: LAUNCH_STRATEGY_VERSION,
            method: LaunchMethod::SteamApp {
                app_id: "230410".into(),
                launcher_exe: None,
            },
        });

        reset_custom_import_selection(&mut selected_discovered, &mut launch_strategy_override);

        assert_eq!(selected_discovered, None);
        assert!(matches!(
            launch_strategy_override.unwrap().method,
            LaunchMethod::CustomExe
        ));
    }

    #[test]
    fn custom_executable_stem_becomes_a_readable_title() {
        assert_eq!(
            readable_title_from_executable(Path::new("C:/Games/APlagueTaleRequiem_x64.exe")),
            "A Plague Tale Requiem X64"
        );
        assert_eq!(
            readable_title_from_executable(Path::new("C:/Games/warframe.exe")),
            "Warframe"
        );
    }

    #[test]
    fn requested_host_stop_does_not_report_an_unexpected_exit() {
        assert_eq!(
            host_exit_status_message(false, true, Some(true)),
            "Hosting disabled. Host agent stopped."
        );
        assert_eq!(
            host_exit_status_message(false, true, None),
            "Host agent stopped. Confirming hosting is disabled…"
        );
        assert_eq!(
            host_exit_status_message(false, true, Some(false)),
            "Host agent stopped, but hosting was not confirmed. Check the dashboard."
        );
        assert_eq!(
            host_exit_status_message(false, false, None),
            "Host agent exited unexpectedly. Check pairing, API reachability, and FFmpeg."
        );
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
        update_hosting_visuals();
    }
}

unsafe fn state_mut() -> Option<&'static mut GuiState> {
    GUI_STATE.as_mut()
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}
