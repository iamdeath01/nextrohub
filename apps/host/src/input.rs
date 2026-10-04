//! WebRTC data channel input is decoded to bounded foreground keyboard/mouse input or
//! an optional ViGEm virtual Xbox controller. No remote shell/path API exists.
use crate::game::window_belongs_to;
use crate::window_target::GameWindowTarget;
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::Arc;
use std::sync::Mutex;
use std::thread::JoinHandle;
use std::time::Duration;
use vigem_client::{Client, TargetId, XButtons, XGamepad, Xbox360Wired};
use windows_sys::Win32::Foundation::{HWND, POINT};
use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEINPUT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, IsIconic,
    SetForegroundWindow, ShowWindow, SwitchToThisWindow, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InputEvent {
    Camera {
        epoch: u32,
        total_x: f64,
        total_y: f64,
        sequence: Option<u32>,
    },
    Key {
        code: String,
        down: bool,
    },
    Mouse {
        dx: f64,
        dy: f64,
        #[serde(default)]
        buttons: u8,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
    },
    Pointer {
        dx: f64,
        dy: f64,
        #[serde(default)]
        sequence: Option<u32>,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
    },
    Gamepad {
        axes: Vec<f64>,
        buttons: Vec<f64>,
        #[serde(default)]
        sequence: Option<u32>,
    },
    ReleaseAll {
        #[serde(default)]
        sequence: Option<u32>,
    },
    Stop,
}

#[derive(Debug)]
pub enum InputCommand {
    Event(InputEvent),
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputQueueResult {
    Queued,
    DroppedState,
    DroppedTransition,
    Disconnected,
}

#[derive(Clone)]
pub struct InputQueue {
    wake_thread: Arc<Mutex<Option<std::thread::Thread>>>,
    sender: SyncSender<InputCommand>,
    replaceable: Arc<Mutex<ReplaceableInputs>>,
    enqueue_gate: Arc<Mutex<()>>,
    release_requested: Arc<AtomicBool>,
    dropped_state: Arc<AtomicU64>,
    dropped_transitions: Arc<AtomicU64>,
}

impl InputQueue {
    fn wake(&self) {
        if let Some(thread) = self.wake_thread.lock().unwrap_or_else(|p| p.into_inner()).as_ref() { thread.unpark(); }
    }
    pub fn enqueue(&self, event: InputEvent) -> InputQueueResult {
        let _gate = self
            .enqueue_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match event {
            event @ (InputEvent::Pointer { .. } | InputEvent::Camera { .. } | InputEvent::Gamepad { .. }) => {
                let replacement = self
                    .replaceable
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .replace(event);
                self.wake();
                if replacement.is_err() || replacement == Ok(true) {
                    self.dropped_state.fetch_add(1, Ordering::Relaxed);
                    InputQueueResult::DroppedState
                } else {
                    InputQueueResult::Queued
                }
            }
            event @ InputEvent::ReleaseAll { sequence } => {
                // Apply a shared sequence barrier to both unordered state
                // streams before publishing the reliable release edge.
                self.replaceable
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .release_barrier(sequence);
                self.send_transition(event)
            }
            event => self.send_transition(event),
        }
    }

    fn send_transition(&self, event: InputEvent) -> InputQueueResult {
        let result = match self.sender.try_send(InputCommand::Event(event)) {
            Ok(()) => InputQueueResult::Queued,
            Err(TrySendError::Full(_)) => {
                self.dropped_transitions.fetch_add(1, Ordering::Relaxed);
                self.release_requested.store(true, Ordering::SeqCst);
                InputQueueResult::DroppedTransition
            }
            Err(TrySendError::Disconnected(_)) => InputQueueResult::Disconnected,
        };
        self.wake();
        result
    }

    fn clear_replaceable(&self) {
        let _gate = self
            .enqueue_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.replaceable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    fn absorb_unfocused_motion(&self, state: &mut InputState) {
        let _gate = self.enqueue_gate.lock().unwrap_or_else(|p| p.into_inner());
        let events = self.replaceable.lock().unwrap_or_else(|p| p.into_inner()).take();
        for event in events {
            if let InputEvent::Camera { epoch, total_x, total_y, sequence } = event {
                if accept_sequence(&mut state.pointer_sequence, sequence) {
                    state.camera.consume(epoch,total_x,total_y);
                }
            }
        }
    }

    #[cfg(test)]
    fn take_replaceable(&self) -> Vec<InputEvent> {
        let _gate = self
            .enqueue_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.replaceable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    fn apply_replaceable(&self, state: &mut InputState) {
        // Hold the producer barrier through application. A blur/disconnect
        // ReleaseAll therefore either precedes this snapshot or follows it;
        // stale buttons cannot be applied after the release edge.
        let _gate = self
            .enqueue_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let events = self
            .replaceable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        for event in events {
            state.apply(event);
        }
    }
}

#[derive(Default)]
struct ReplaceableInputs {
    pointer: Option<InputEvent>,
    gamepad: Option<InputEvent>,
    pointer_sequence: Option<u32>,
    gamepad_sequence: Option<u32>,
}

impl ReplaceableInputs {
    fn replace(&mut self, event: InputEvent) -> Result<bool, ()> {
        match event {
            event @ (InputEvent::Pointer { sequence, .. } | InputEvent::Camera { sequence, .. }) => {
                if !accept_sequence(&mut self.pointer_sequence, sequence) {
                    return Err(());
                }
                Ok(self.pointer.replace(event).is_some())
            }
            event @ InputEvent::Gamepad { sequence, .. } => {
                if !accept_sequence(&mut self.gamepad_sequence, sequence) {
                    return Err(());
                }
                Ok(self.gamepad.replace(event).is_some())
            }
            _ => unreachable!("only replaceable events belong in latest-state slots"),
        }
    }

    fn clear(&mut self) {
        self.pointer = None;
        self.gamepad = None;
    }

    fn release_barrier(&mut self, sequence: Option<u32>) {
        if let Some(barrier) = sequence {
            if !self.pointer.as_ref().is_some_and(|event| {
                event_sequence(event).is_some_and(|current| sequence_is_newer(current, barrier))
            }) {
                self.pointer = None;
            }
            if !self.gamepad.as_ref().is_some_and(|event| {
                event_sequence(event).is_some_and(|current| sequence_is_newer(current, barrier))
            }) {
                self.gamepad = None;
            }
            advance_sequence(&mut self.pointer_sequence, barrier);
            advance_sequence(&mut self.gamepad_sequence, barrier);
        } else {
            self.clear();
        }
    }

    fn take(&mut self) -> Vec<InputEvent> {
        let mut events = Vec::with_capacity(2);
        if let Some(pointer) = self.pointer.take() {
            events.push(pointer);
        }
        if let Some(gamepad) = self.gamepad.take() {
            events.push(gamepad);
        }
        events
    }
}

fn event_sequence(event: &InputEvent) -> Option<u32> {
    match event {
        InputEvent::Pointer { sequence, .. } | InputEvent::Camera { sequence, .. } | InputEvent::Gamepad { sequence, .. } => *sequence,
        _ => None,
    }
}

fn sequence_is_newer(candidate: u32, previous: u32) -> bool {
    candidate.wrapping_sub(previous) as i32 > 0
}

fn accept_sequence(watermark: &mut Option<u32>, sequence: Option<u32>) -> bool {
    let Some(sequence) = sequence else {
        // Legacy unsequenced input is accepted until a sequenced stream/barrier
        // is seen. After that, an unsequenced packet cannot cross the barrier.
        return watermark.is_none();
    };
    if watermark.is_some_and(|previous| !sequence_is_newer(sequence, previous)) {
        return false;
    }
    *watermark = Some(sequence);
    true
}

fn advance_sequence(watermark: &mut Option<u32>, sequence: u32) {
    if watermark.map_or(true, |previous| sequence_is_newer(sequence, previous)) {
        *watermark = Some(sequence);
    }
}

pub struct InputWorker {
    pub sender: SyncSender<InputCommand>,
    stopped: Arc<AtomicBool>,
    pub release_requested: Arc<AtomicBool>,
    queue: InputQueue,
    thread: Option<JoinHandle<()>>,
}

impl InputWorker {
    pub fn queue(&self) -> InputQueue {
        self.queue.clone()
    }

    pub fn start(pid: u32, hwnd: HWND) -> Self {
        Self::start_with_target(pid, hwnd, None)
    }

    pub(crate) fn start_scoped(target: Arc<GameWindowTarget>) -> Self {
        Self::start_with_target(target.pid(), target.current(), Some(target))
    }

    fn start_with_target(pid: u32, hwnd: HWND, target: Option<Arc<GameWindowTarget>>) -> Self {
        let (sender, receiver) = mpsc::sync_channel(256);
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_flag = stopped.clone();
        let release_requested = Arc::new(AtomicBool::new(false));
        let release_flag = release_requested.clone();
        let queue = InputQueue {
            wake_thread: Arc::new(Mutex::new(None)),
            sender: sender.clone(),
            replaceable: Arc::new(Mutex::new(ReplaceableInputs::default())),
            enqueue_gate: Arc::new(Mutex::new(())),
            release_requested: release_requested.clone(),
            dropped_state: Arc::new(AtomicU64::new(0)),
            dropped_transitions: Arc::new(AtomicU64::new(0)),
        };
        let worker_queue = queue.clone();
        let hwnd_id = hwnd as usize;
        let thread = std::thread::Builder::new()
            .name("p2play-scoped-input".into())
            .spawn(move || {
                *worker_queue.wake_thread.lock().unwrap_or_else(|p| p.into_inner()) = Some(std::thread::current());
                let hwnd = hwnd_id as HWND;
                let mut state = InputState::new(pid, hwnd);
                let mut warned_unfocused = false;
                // A session starts from another device, so the game cannot rely
                // on a local click to become foreground. Request focus once at
                // launch; afterwards switching apps belongs to the host.
                focus_game_window(pid, hwnd);
                while !stop_flag.load(Ordering::SeqCst) {
                    if release_flag.swap(false, Ordering::SeqCst) {
                        state.release_controls();
                        worker_queue.clear_replaceable();
                        // A dropped key/button edge invalidates every queued
                        // transition behind it. Replaying that stale queue
                        // after releasing controls could press a key again
                        // without its matching key-up. Start from neutral and
                        // let fresh events arrive after the browser is warned.
                        if drain_pending_after_overflow(&receiver) {
                            stop_flag.store(true, Ordering::SeqCst);
                        }
                    }
                    if stop_flag.load(Ordering::SeqCst) { break; }
                    let active_hwnd = target.as_ref().map_or(hwnd, |target| target.current());
                    if state.hwnd != active_hwnd {
                        state.release_controls();
                        worker_queue.clear_replaceable();
                        if drain_pending_after_overflow(&receiver) {
                            stop_flag.store(true, Ordering::SeqCst);
                        }
                        state.hwnd = active_hwnd;
                    }
                    let owned = target.as_ref().map_or_else(
                        || window_belongs_to(pid, active_hwnd),
                        |target| target.owns(active_hwnd),
                    );
                    if !owned {
                        state.release_controls();
                        worker_queue.clear_replaceable();
                        if drain_pending_after_overflow(&receiver) {
                            stop_flag.store(true, Ordering::SeqCst);
                        }
                        if stop_flag.load(Ordering::SeqCst) { break; }
                        std::thread::sleep(Duration::from_millis(50));
                        continue;
                    }
                    if !foreground_is_game(pid) {
                        state.release_controls();
                        worker_queue.absorb_unfocused_motion(&mut state);
                        match receiver.recv_timeout(Duration::from_millis(8)) {
                            Ok(InputCommand::Shutdown) => break,
                            Ok(InputCommand::Event(_)) => {
                                if !warned_unfocused {
                                    eprintln!("Remote input paused while the host uses another app; return to the game to resume");
                                    warned_unfocused = true;
                                }
                            }
                            Err(_) => {}
                        }
                        continue;
                    }
                    if warned_unfocused { eprintln!("Remote input resumed: game window is foreground"); }
                    warned_unfocused = false;
                    let mut got_transition = false;
                    let mut transition_count = 0usize;
                    loop {
                        if release_flag.load(Ordering::SeqCst) { break; }
                        match receiver.try_recv() {
                            Ok(InputCommand::Shutdown) => { stop_flag.store(true, Ordering::SeqCst); break; }
                            Ok(InputCommand::Event(event)) => {
                                state.apply(event);
                                got_transition = true;
                                transition_count += 1;
                            }
                            Err(mpsc::TryRecvError::Empty) => break,
                            Err(mpsc::TryRecvError::Disconnected) => { stop_flag.store(true, Ordering::SeqCst); break; }
                        }
                        // The transition queue is bounded at 256. Yield between
                        // full batches so a continuous key stream cannot starve
                        // the latest-state slots indefinitely.
                        if transition_count == 256 { break; }
                    }
                    if stop_flag.load(Ordering::SeqCst) { break; }
                    if release_flag.load(Ordering::SeqCst) { continue; }
                    if transition_count == 256 { continue; }
                    // Apply latest pointer/controller state only after ordered
                    // transitions, so ReleaseAll cannot be overtaken by stale
                    // state already waiting in a replaceable slot.
                    worker_queue.apply_replaceable(&mut state);
                    if !got_transition {
                        // A queued transition or replaceable camera snapshot
                        // wakes us immediately. The timeout only runs the focus
                        // watchdog when idle; no busy polling is necessary.
                        std::thread::park_timeout(Duration::from_millis(8));
                    }
                }
                state.release_all();
            })
            .ok();
        Self {
            sender,
            stopped,
            release_requested,
            queue: queue.clone(),
            thread,
        }
    }
}

fn drain_pending_after_overflow(receiver: &mpsc::Receiver<InputCommand>) -> bool {
    while let Ok(command) = receiver.try_recv() {
        if matches!(command, InputCommand::Shutdown) {
            return true;
        }
    }
    false
}

fn foreground_is_game(pid: u32) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    if foreground.is_null() {
        return false;
    }
    let mut foreground_pid = 0;
    unsafe { GetWindowThreadProcessId(foreground, &mut foreground_pid) };
    foreground_pid == pid
}

fn focus_game_window(pid: u32, hwnd: HWND) {
    if hwnd.is_null() || foreground_is_game(pid) {
        return;
    }
    if unsafe { IsIconic(hwnd) } != 0 {
        unsafe { ShowWindow(hwnd, SW_RESTORE) };
    }
    unsafe { SetForegroundWindow(hwnd) };
    if foreground_is_game(pid) {
        return;
    }
    // Windows can refuse focus from a background host process. Temporarily
    // sharing the foreground thread's input queue permits an ordinary focus
    // change while the session is active. Never inject input until the exact
    // verified game HWND is actually foreground.
    let foreground = unsafe { GetForegroundWindow() };
    if foreground.is_null() {
        return;
    }
    let foreground_thread = unsafe { GetWindowThreadProcessId(foreground, std::ptr::null_mut()) };
    let current_thread = unsafe { GetCurrentThreadId() };
    if foreground_thread != 0
        && foreground_thread != current_thread
        && unsafe { AttachThreadInput(current_thread, foreground_thread, 1) } != 0
    {
        unsafe { SetForegroundWindow(hwnd) };
        unsafe { AttachThreadInput(current_thread, foreground_thread, 0) };
    }
    if !foreground_is_game(pid) {
        // The game was launched from a background host while the player is on
        // another device. This Windows switch path handles the normal focus
        // restrictions that SetForegroundWindow can impose on that host.
        unsafe { SwitchToThisWindow(hwnd, 0) };
    }
}

impl Drop for InputWorker {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
        let _ = self.sender.try_send(InputCommand::Shutdown);
        let dropped_state = self.queue.dropped_state.load(Ordering::Relaxed);
        let dropped_transitions = self.queue.dropped_transitions.load(Ordering::Relaxed);
        if dropped_state > 0 || dropped_transitions > 0 {
            eprintln!(
                "Input queue stats: {dropped_state} replaceable states dropped; {dropped_transitions} transitions dropped"
            );
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct InputState {
    camera: crate::camera_motion::CameraMotion,
    pid: u32,
    hwnd: HWND,
    mouse_buttons: u8,
    pointer_buttons: u8,
    fallback_mouse_buttons: u8,
    fallback_keys: HashSet<u16>,
    pressed_keys: HashSet<u16>,
    pointer_sequence: Option<u32>,
    gamepad_sequence: Option<u32>,
    gamepad: Option<Xbox360Wired<Client>>,
}

impl InputState {
    fn new(pid: u32, hwnd: HWND) -> Self {
        let gamepad = Client::connect().ok().and_then(|client| {
            let mut pad = Xbox360Wired::new(client, TargetId::XBOX360_WIRED);
            pad.plugin().ok()?;
            pad.wait_ready().ok()?;
            Some(pad)
        });
        if gamepad.is_none() {
            eprintln!("ViGEmBus unavailable; gamepad controls use limited keyboard fallback");
        }
        Self {
            pid,
            camera: crate::camera_motion::CameraMotion::default(),
            hwnd,
            mouse_buttons: 0,
            pointer_buttons: 0,
            fallback_mouse_buttons: 0,
            fallback_keys: HashSet::new(),
            pressed_keys: HashSet::new(),
            pointer_sequence: None,
            gamepad_sequence: None,
            gamepad,
        }
    }

    fn apply(&mut self, event: InputEvent) {
        match event {
            InputEvent::Camera { epoch, total_x, total_y, sequence } => {
                if sequence.is_none() || !accept_sequence(&mut self.pointer_sequence, sequence) { return; }
                if let Some((dx,dy)) = self.camera.consume(epoch,total_x,total_y) {
                    // Consume totals even when focus is elsewhere: never replay
                    // motion the player made while input was suspended.
                    if foreground_is_game(self.pid) && (dx != 0 || dy != 0) {
                        self.send_mouse(dx,dy,MOUSEEVENTF_MOVE);
                    }
                }
            }
            InputEvent::Key { code, down } => {
                if let Some(vk) = virtual_key(&code) {
                    self.key(vk, down);
                    if down {
                        self.pressed_keys.insert(vk);
                    } else {
                        self.pressed_keys.remove(&vk);
                    }
                }
            }
            InputEvent::Mouse {
                dx,
                dy,
                buttons,
                x,
                y,
            } => {
                if !dx.is_finite() || !dy.is_finite() || dx.abs() > 1000.0 || dy.abs() > 1000.0 {
                    return;
                }
                if !foreground_is_game(self.pid) {
                    return;
                }
                if let (Some(x), Some(y)) = (x, y) {
                    if !x.is_finite()
                        || !y.is_finite()
                        || !(0.0..=1.0).contains(&x)
                        || !(0.0..=1.0).contains(&y)
                    {
                        return;
                    }
                    self.move_mouse_absolute(x, y);
                } else if dx != 0.0 || dy != 0.0 {
                    self.send_mouse(dx.round() as i32, dy.round() as i32, MOUSEEVENTF_MOVE);
                }
                self.pointer_buttons = buttons & 7;
                self.update_mouse_buttons();
            }
            InputEvent::Pointer {
                dx,
                dy,
                sequence,
                x,
                y,
            } => {
                if !accept_sequence(&mut self.pointer_sequence, sequence)
                    || !dx.is_finite()
                    || !dy.is_finite()
                    || dx.abs() > 1000.0
                    || dy.abs() > 1000.0
                    || !foreground_is_game(self.pid)
                {
                    return;
                }
                if let (Some(x), Some(y)) = (x, y) {
                    if !x.is_finite()
                        || !y.is_finite()
                        || !(0.0..=1.0).contains(&x)
                        || !(0.0..=1.0).contains(&y)
                    {
                        return;
                    }
                    self.move_mouse_absolute(x, y);
                } else if dx != 0.0 || dy != 0.0 {
                    self.send_mouse(dx.round() as i32, dy.round() as i32, MOUSEEVENTF_MOVE);
                }
            }
            InputEvent::Gamepad {
                axes,
                buttons,
                sequence,
            } => {
                if !accept_sequence(&mut self.gamepad_sequence, sequence) {
                    return;
                }
                if axes.len() > 8
                    || buttons.len() > 32
                    || axes.iter().any(|n| !n.is_finite())
                    || buttons.iter().any(|n| !n.is_finite())
                {
                    return;
                }
                // The worker's 50 ms focus watchdog neutralizes this global
                // device even when the browser stops sending packets.
                if let Some(pad) = &mut self.gamepad {
                    let _ = pad.update(&to_xgamepad(&axes, &buttons));
                } else {
                    self.fallback_gamepad(&axes, &buttons);
                }
            }
            InputEvent::ReleaseAll { sequence } => {
                self.release_controls();
                if let Some(sequence) = sequence {
                    advance_sequence(&mut self.pointer_sequence, sequence);
                    advance_sequence(&mut self.gamepad_sequence, sequence);
                }
            }
            InputEvent::Stop => {}
        }
    }

    fn key(&self, vk: u16, down: bool) {
        // Many DirectX games read keyboard scan codes and ignore posted window
        // messages. SendInput reaches the actual foreground game. Key-down is
        // discarded if focus moved after the worker's outer focus check.
        if down && !foreground_is_game(self.pid) {
            return;
        }
        let scan = unsafe { MapVirtualKeyW(vk as u32, 0) } as u16;
        if scan == 0 {
            return;
        }
        let extended = matches!(vk, 0x25..=0x28);
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan,
                    dwFlags: KEYEVENTF_SCANCODE
                        | if extended { KEYEVENTF_EXTENDEDKEY } else { 0 }
                        | if down { 0 } else { KEYEVENTF_KEYUP },
                    ..Default::default()
                },
            },
        };
        unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
    }

    fn send_mouse(&self, dx: i32, dy: i32, flags: u32) {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    dwFlags: flags,
                    ..Default::default()
                },
            },
        };
        unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
    }

    fn move_mouse_absolute(&self, x: f64, y: f64) {
        let mut rect = windows_sys::Win32::Foundation::RECT::default();
        let mut origin = POINT { x: 0, y: 0 };
        if unsafe { GetClientRect(self.hwnd, &mut rect) } == 0
            || unsafe { ClientToScreen(self.hwnd, &mut origin) } == 0
        {
            return;
        }
        let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1);
        let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1);
        let px = origin.x + (x * f64::from((rect.right - 1).max(0))).round() as i32;
        let py = origin.y + (y * f64::from((rect.bottom - 1).max(0))).round() as i32;
        let ax =
            ((px - left) as i64 * 65535 / i64::from((width - 1).max(1))).clamp(0, 65535) as i32;
        let ay =
            ((py - top) as i64 * 65535 / i64::from((height - 1).max(1))).clamp(0, 65535) as i32;
        self.send_mouse(
            ax,
            ay,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        );
    }

    fn update_mouse_buttons(&mut self) {
        let wanted = self.pointer_buttons | self.fallback_mouse_buttons;
        for (pressed, flags) in mouse_button_transitions(self.mouse_buttons, wanted) {
            if !pressed || foreground_is_game(self.pid) {
                self.send_mouse(0, 0, flags);
            }
        }
        self.mouse_buttons = wanted;
    }

    fn fallback_gamepad(&mut self, axes: &[f64], buttons: &[f64]) {
        let mut desired = HashSet::new();
        let x = axis(axes, 0);
        let y = axis(axes, 1);
        if x < -0.35 {
            desired.insert(b'A' as u16);
        }
        if x > 0.35 {
            desired.insert(b'D' as u16);
        }
        if y < -0.35 {
            desired.insert(b'W' as u16);
        }
        if y > 0.35 {
            desired.insert(b'S' as u16);
        }
        if button(buttons, 12) {
            desired.insert(0x26);
        } // D-pad -> arrow keys for menus
        if button(buttons, 13) {
            desired.insert(0x28);
        }
        if button(buttons, 14) {
            desired.insert(0x25);
        }
        if button(buttons, 15) {
            desired.insert(0x27);
        }
        if button(buttons, 0) {
            desired.insert(0x20);
        } // A -> Space
        if button(buttons, 1) {
            desired.insert(0x1B);
        } // B -> Escape
        if button(buttons, 2) {
            desired.insert(b'R' as u16);
        } // X -> Reload
        if button(buttons, 3) {
            desired.insert(b'F' as u16);
        } // Y -> Action
        if button(buttons, 4) {
            desired.insert(b'Q' as u16);
        } // LB
        if button(buttons, 5) {
            desired.insert(b'E' as u16);
        } // RB
        if button(buttons, 8) {
            desired.insert(0x09);
        } // Select -> Tab
        if button(buttons, 9) {
            desired.insert(0x0D);
        } // Start -> Enter
        if button(buttons, 10) {
            desired.insert(0x10);
        } // L3 -> Sprint
        if button(buttons, 11) {
            desired.insert(0x11);
        } // R3 -> Crouch
        for vk in self.fallback_keys.difference(&desired) {
            self.key(*vk, false);
        }
        for vk in desired.difference(&self.fallback_keys) {
            self.key(*vk, true);
        }
        self.fallback_keys = desired;
        self.fallback_mouse_buttons =
            (if button(buttons, 7) { 1 } else { 0 }) | (if button(buttons, 6) { 2 } else { 0 }); // RT fire, LT aim
        self.update_mouse_buttons();
        let rx = axis(axes, 2);
        let ry = axis(axes, 3);
        if rx.abs() > 0.08 || ry.abs() > 0.08 {
            self.send_mouse(
                (rx * 18.0).round() as i32,
                (ry * 18.0).round() as i32,
                MOUSEEVENTF_MOVE,
            );
        }
    }

    fn release_controls(&mut self) {
        for vk in &self.fallback_keys {
            self.key(*vk, false);
        }
        for vk in &self.pressed_keys {
            self.key(*vk, false);
        }
        self.fallback_keys.clear();
        self.pressed_keys.clear();
        self.pointer_buttons = 0;
        self.fallback_mouse_buttons = 0;
        self.update_mouse_buttons();
        if let Some(pad) = &mut self.gamepad {
            let _ = pad.update(&XGamepad::default());
        }
    }

    fn release_all(&mut self) {
        self.release_controls();
        if let Some(pad) = &mut self.gamepad {
            let _ = pad.unplug();
        }
    }
}

fn mouse_button_transitions(previous: u8, next: u8) -> Vec<(bool, u32)> {
    [
        (1, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        (2, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        (4, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    ]
    .into_iter()
    .filter_map(|(bit, down, up)| {
        (previous & bit != next & bit).then(|| {
            let pressed = next & bit != 0;
            (pressed, if pressed { down } else { up })
        })
    })
    .collect()
}

fn virtual_key(code: &str) -> Option<u16> {
    if code.len() == 4 && code.starts_with("Key") {
        let letter = code.as_bytes()[3];
        if letter.is_ascii_uppercase() {
            return Some(letter as u16);
        }
    }
    if code.len() == 6 && code.starts_with("Digit") {
        let digit = code.as_bytes()[5];
        if digit.is_ascii_digit() {
            return Some(digit as u16);
        }
    }
    Some(match code {
        "ArrowLeft" => 0x25,
        "ArrowUp" => 0x26,
        "ArrowRight" => 0x27,
        "ArrowDown" => 0x28,
        "Space" => 0x20,
        "Enter" => 0x0D,
        "Escape" => 0x1B,
        "Tab" => 0x09,
        "ShiftLeft" | "ShiftRight" => 0x10,
        "ControlLeft" | "ControlRight" => 0x11,
        _ => return None,
    })
}

fn axis(values: &[f64], index: usize) -> f64 {
    values.get(index).copied().unwrap_or(0.0).clamp(-1.0, 1.0)
}
fn button(values: &[f64], index: usize) -> bool {
    values.get(index).copied().unwrap_or(0.0) > 0.5
}
fn stick(value: f64, invert: bool) -> i16 {
    ((if invert { -value } else { value }).clamp(-1.0, 1.0) * 32767.0) as i16
}
fn trigger(value: f64) -> u8 {
    (value.clamp(0.0, 1.0) * 255.0) as u8
}

fn to_xgamepad(axes: &[f64], buttons: &[f64]) -> XGamepad {
    let mut bits = 0;
    for (index, flag) in [
        (0, XButtons::A),
        (1, XButtons::B),
        (2, XButtons::X),
        (3, XButtons::Y),
        (4, XButtons::LB),
        (5, XButtons::RB),
        (8, XButtons::BACK),
        (9, XButtons::START),
        (10, XButtons::LTHUMB),
        (11, XButtons::RTHUMB),
        (12, XButtons::UP),
        (13, XButtons::DOWN),
        (14, XButtons::LEFT),
        (15, XButtons::RIGHT),
    ] {
        if button(buttons, index) {
            bits |= flag;
        }
    }
    XGamepad {
        buttons: XButtons(bits),
        left_trigger: trigger(buttons.get(6).copied().unwrap_or(0.0)),
        right_trigger: trigger(buttons.get(7).copied().unwrap_or(0.0)),
        thumb_lx: stick(axis(axes, 0), false),
        thumb_ly: stick(axis(axes, 1), true),
        thumb_rx: stick(axis(axes, 2), false),
        thumb_ry: stick(axis(axes, 3), true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue(sender: SyncSender<InputCommand>) -> InputQueue {
        InputQueue {
            wake_thread: Arc::new(Mutex::new(None)),
            sender,
            replaceable: Arc::new(Mutex::new(ReplaceableInputs::default())),
            enqueue_gate: Arc::new(Mutex::new(())),
            release_requested: Arc::new(AtomicBool::new(false)),
            dropped_state: Arc::new(AtomicU64::new(0)),
            dropped_transitions: Arc::new(AtomicU64::new(0)),
        }
    }

    #[test]
    fn never_accepts_os_shortcut_keys() {
        assert_eq!(virtual_key("MetaLeft"), None);
        assert_eq!(virtual_key("AltLeft"), None);
        assert_eq!(virtual_key("F4"), None);
        assert_eq!(virtual_key("KeyW"), Some(b'W' as u16));
    }

    #[test]
    fn all_three_mouse_buttons_hold_and_release_independently() {
        assert_eq!(
            mouse_button_transitions(0, 5),
            vec![(true, MOUSEEVENTF_LEFTDOWN), (true, MOUSEEVENTF_MIDDLEDOWN)]
        );
        assert_eq!(
            mouse_button_transitions(5, 4),
            vec![(false, MOUSEEVENTF_LEFTUP)]
        );
        assert_eq!(mouse_button_transitions(4, 4), vec![]);
        assert_eq!(
            mouse_button_transitions(7, 0),
            vec![
                (false, MOUSEEVENTF_LEFTUP),
                (false, MOUSEEVENTF_RIGHTUP),
                (false, MOUSEEVENTF_MIDDLEUP)
            ]
        );
        assert_eq!(
            mouse_button_transitions(0, 128),
            vec![],
            "unsupported button bits cannot inject extra actions"
        );
    }

    #[test]
    fn release_all_uses_the_release_all_wire_tag() {
        let event: InputEvent = serde_json::from_str(r#"{"type":"release_all"}"#).unwrap();
        assert!(matches!(event, InputEvent::ReleaseAll { sequence: None }));
        let event: InputEvent =
            serde_json::from_str(r#"{"type":"release_all","sequence":42}"#).unwrap();
        assert!(matches!(
            event,
            InputEvent::ReleaseAll { sequence: Some(42) }
        ));
    }

    #[test]
    fn pointer_and_gamepad_floods_coalesce_to_latest_bounded_state() {
        let (sender, _receiver) = mpsc::sync_channel(4);
        let queue = queue(sender);
        for sequence in 0..10_000 {
            let result = queue.enqueue(InputEvent::Pointer {
                dx: f64::from(sequence),
                dy: 0.0,
                sequence: Some(sequence),
                x: None,
                y: None,
            });
            assert_eq!(
                result,
                if sequence == 0 {
                    InputQueueResult::Queued
                } else {
                    InputQueueResult::DroppedState
                }
            );
            let result = queue.enqueue(InputEvent::Gamepad {
                axes: vec![f64::from(sequence)],
                buttons: vec![0.0],
                sequence: Some(sequence),
            });
            assert_eq!(
                result,
                if sequence == 0 {
                    InputQueueResult::Queued
                } else {
                    InputQueueResult::DroppedState
                }
            );
        }
        assert_eq!(queue.dropped_state.load(Ordering::Relaxed), 19_998);

        let latest = queue.take_replaceable();
        assert_eq!(latest.len(), 2);
        assert!(
            matches!(&latest[0], InputEvent::Pointer { dx, sequence: Some(9999), .. } if *dx == 9999.0)
        );
        assert!(
            matches!(&latest[1], InputEvent::Gamepad { axes, sequence: Some(9999), .. } if axes[0] == 9999.0)
        );
        assert!(queue.take_replaceable().is_empty());
    }

    #[test]
    fn cumulative_camera_coalesces_without_consuming_button_queue_and_respects_release() {
        let (sender, receiver) = mpsc::sync_channel(4);
        let q = queue(sender);
        for seq in 1..=100 {
            q.enqueue(InputEvent::Camera { epoch: 0, total_x: seq as f64 * 2.0, total_y: 0.0, sequence: Some(seq) });
        }
        assert!(receiver.try_recv().is_err(), "state motion must not queue reliable transitions");
        let events=q.take_replaceable();
        assert!(matches!(&events[..], [InputEvent::Camera { total_x: 200.0, sequence: Some(100), .. }]));
        assert_eq!(q.enqueue(InputEvent::Camera { epoch:0,total_x:10.0,total_y:0.0,sequence:Some(99) }),InputQueueResult::DroppedState);
        q.enqueue(InputEvent::ReleaseAll { sequence: Some(101) });
        q.enqueue(InputEvent::Camera { epoch:0,total_x:202.0,total_y:0.0,sequence:Some(100) });
        assert!(q.take_replaceable().is_empty());
        assert!(matches!(receiver.try_recv().unwrap(), InputCommand::Event(InputEvent::ReleaseAll { sequence:Some(101) })));
        q.enqueue(InputEvent::Camera { epoch:1,total_x:3.0,total_y:0.0,sequence:Some(102) });
        assert!(matches!(&q.take_replaceable()[..],[InputEvent::Camera { epoch:1,total_x:3.0,.. }]));
    }

    #[test]
    fn transitions_remain_ordered_and_survive_replaceable_state_floods() {
        let (sender, receiver) = mpsc::sync_channel(4);
        let queue = queue(sender);
        for _ in 0..10_000 {
            queue.enqueue(InputEvent::Pointer {
                dx: 1.0,
                dy: 0.0,
                sequence: None,
                x: None,
                y: None,
            });
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.5],
                buttons: vec![],
                sequence: None,
            });
        }
        assert_eq!(
            queue.enqueue(InputEvent::Key {
                code: "KeyW".into(),
                down: true
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Mouse {
                dx: 0.0,
                dy: 0.0,
                buttons: 1,
                x: None,
                y: None
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Key {
                code: "KeyW".into(),
                down: false
            }),
            InputQueueResult::Queued
        );
        let first = receiver.try_recv().unwrap();
        let second = receiver.try_recv().unwrap();
        let third = receiver.try_recv().unwrap();
        assert!(matches!(
            first,
            InputCommand::Event(InputEvent::Key { down: true, .. })
        ));
        assert!(matches!(
            second,
            InputCommand::Event(InputEvent::Mouse { buttons: 1, .. })
        ));
        assert!(matches!(
            third,
            InputCommand::Event(InputEvent::Key { down: false, .. })
        ));
    }

    #[test]
    fn release_all_clears_old_state_but_keeps_later_events_in_order() {
        let (sender, receiver) = mpsc::sync_channel(4);
        let queue = queue(sender);
        assert_eq!(
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.0],
                buttons: vec![1.0],
                sequence: Some(1)
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Pointer {
                dx: 10.0,
                dy: 0.0,
                sequence: Some(2),
                x: None,
                y: None
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::ReleaseAll { sequence: Some(2) }),
            InputQueueResult::Queued
        );
        assert!(queue.take_replaceable().is_empty());
        assert_eq!(
            queue.enqueue(InputEvent::Key {
                code: "KeyW".into(),
                down: true
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.25],
                buttons: vec![0.0],
                sequence: Some(3)
            }),
            InputQueueResult::Queued
        );

        assert!(matches!(
            receiver.try_recv().unwrap(),
            InputCommand::Event(InputEvent::ReleaseAll { sequence: Some(2) })
        ));
        assert!(matches!(
            receiver.try_recv().unwrap(),
            InputCommand::Event(InputEvent::Key { down: true, .. })
        ));
        let later_state = queue.take_replaceable();
        assert!(
            matches!(&later_state[..], [InputEvent::Gamepad { axes, buttons, sequence: Some(3) }] if axes[0] == 0.25 && buttons[0] == 0.0)
        );
    }

    #[test]
    fn delayed_gamepad_packet_after_release_barrier_is_not_reapplied() {
        let (sender, receiver) = mpsc::sync_channel(4);
        let queue = queue(sender);
        assert_eq!(
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.0],
                buttons: vec![1.0],
                sequence: Some(10),
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::ReleaseAll { sequence: Some(11) }),
            InputQueueResult::Queued
        );
        assert!(queue.take_replaceable().is_empty());

        assert_eq!(
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.0],
                buttons: vec![1.0],
                sequence: Some(10),
            }),
            InputQueueResult::DroppedState
        );
        assert!(queue.take_replaceable().is_empty());
        assert!(matches!(
            receiver.try_recv().unwrap(),
            InputCommand::Event(InputEvent::ReleaseAll { sequence: Some(11) })
        ));

        assert_eq!(
            queue.enqueue(InputEvent::Gamepad {
                axes: vec![0.0],
                buttons: vec![0.0],
                sequence: Some(12),
            }),
            InputQueueResult::Queued
        );
        assert!(matches!(
            &queue.take_replaceable()[..],
            [InputEvent::Gamepad { buttons, sequence: Some(12), .. }] if buttons[0] == 0.0
        ));
    }

    #[test]
    fn out_of_order_state_does_not_replace_newer_pointer_snapshot() {
        let (sender, _receiver) = mpsc::sync_channel(4);
        let queue = queue(sender);
        assert_eq!(
            queue.enqueue(InputEvent::Pointer {
                dx: 10.0,
                dy: 0.0,
                sequence: Some(10),
                x: None,
                y: None,
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Pointer {
                dx: 9.0,
                dy: 0.0,
                sequence: Some(9),
                x: None,
                y: None,
            }),
            InputQueueResult::DroppedState
        );
        assert!(matches!(
            &queue.take_replaceable()[..],
            [InputEvent::Pointer { dx, sequence: Some(10), .. }] if *dx == 10.0
        ));
    }

    #[test]
    fn sequence_watermarks_wrap_and_accept_legitimate_new_input() {
        let mut watermark = Some(u32::MAX - 1);
        assert!(accept_sequence(&mut watermark, Some(u32::MAX)));
        assert!(accept_sequence(&mut watermark, Some(0)));
        assert_eq!(watermark, Some(0));
        assert!(!accept_sequence(&mut watermark, Some(u32::MAX)));
        assert!(accept_sequence(&mut watermark, Some(1)));
        assert_eq!(watermark, Some(1));
    }

    #[test]
    fn transition_overflow_requests_release_and_worker_discards_backlog() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let queue = queue(sender);
        assert_eq!(
            queue.enqueue(InputEvent::Key {
                code: "KeyW".into(),
                down: true
            }),
            InputQueueResult::Queued
        );
        assert_eq!(
            queue.enqueue(InputEvent::Key {
                code: "KeyW".into(),
                down: false
            }),
            InputQueueResult::DroppedTransition
        );
        assert!(queue.release_requested.load(Ordering::SeqCst));
        assert_eq!(queue.dropped_transitions.load(Ordering::Relaxed), 1);

        queue.enqueue(InputEvent::Gamepad {
            axes: vec![0.0],
            buttons: vec![1.0],
            sequence: None,
        });
        queue.clear_replaceable();
        assert!(queue.take_replaceable().is_empty());
        assert!(!drain_pending_after_overflow(&receiver));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn overflow_recovery_discards_stale_events_and_preserves_shutdown() {
        let (sender, receiver) = mpsc::sync_channel(4);
        sender
            .send(InputCommand::Event(InputEvent::Key {
                code: "KeyW".into(),
                down: true,
            }))
            .unwrap();
        sender
            .send(InputCommand::Event(InputEvent::Key {
                code: "KeyW".into(),
                down: false,
            }))
            .unwrap();
        assert!(!drain_pending_after_overflow(&receiver));
        assert!(receiver.try_recv().is_err());

        sender.send(InputCommand::Shutdown).unwrap();
        assert!(drain_pending_after_overflow(&receiver));
    }
}
