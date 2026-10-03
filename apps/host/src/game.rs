//! A bounded process tree and a disposable profile prototype. This is not a
//! complete filesystem sandbox; see README before using third-party games.
use crate::config::{validate_steam_launcher, LaunchMethod, LaunchStrategy};
use anyhow::{bail, Context, Result};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{c_void, OsStr, OsString};
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, RECT};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
    ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, STARTUPINFOW,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClientRect, GetWindow, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsWindowVisible, PostMessageW, GW_OWNER, WM_CLOSE,
};

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

pub struct GameProcess {
    job: Option<HANDLE>,
    process: HANDLE,
    root_pid: u32,
    window_process: Option<HANDLE>,
    window_process_created: Option<u64>,
    pub hwnd: HWND,
    window_pid: u32,
    disposable_profile: Option<PathBuf>,
    display_profile: Option<crate::display_profile::DisplayProfileGuard>,
}

// Handles are only closed by Drop after the app has stopped all input/media tasks.
unsafe impl Send for GameProcess {}

impl GameProcess {
    pub fn launch(
        executable: &Path,
        launch_args: &[String],
        window_process: Option<&str>,
        launch_strategy: &LaunchStrategy,
        install_root: Option<&Path>,
        session_id: &str,
        trusted_profile: bool,
    ) -> Result<Self> {
        Self::launch_inner(
            executable,
            launch_args,
            window_process,
            launch_strategy,
            install_root,
            session_id,
            trusted_profile,
            None,
        )
    }

    pub fn launch_cancellable(
        executable: &Path,
        launch_args: &[String],
        window_process: Option<&str>,
        launch_strategy: &LaunchStrategy,
        install_root: Option<&Path>,
        session_id: &str,
        trusted_profile: bool,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        Self::launch_inner(
            executable,
            launch_args,
            window_process,
            launch_strategy,
            install_root,
            session_id,
            trusted_profile,
            Some(cancel),
        )
    }

    fn launch_inner(
        executable: &Path,
        launch_args: &[String],
        window_process: Option<&str>,
        launch_strategy: &LaunchStrategy,
        install_root: Option<&Path>,
        session_id: &str,
        trusted_profile: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<Self> {
        launch_strategy.validate()?;
        if !store_launch_allowed_for_profile(&launch_strategy.method, trusted_profile) {
            bail!("Steam and Epic launches need the host's signed-in game profile. The owner must explicitly publish this game for community play or play it privately.");
        }
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            bail!("Game launch was cancelled before it started");
        }
        let executable = executable.canonicalize()?;
        let working_dir = executable
            .parent()
            .context("Executable has no parent directory")?;
        let is_sims4_target = crate::display_profile::DisplayProfileGuard::is_sims4_target(
            &executable,
            launch_strategy,
            install_root,
        );
        let sims4_already_running = is_sims4_target && process_name_is_running("TS4_x64.exe")?;
        let display_profile = crate::display_profile::DisplayProfileGuard::prepare(
            &executable,
            launch_strategy,
            install_root,
            sims4_already_running,
        )?;
        match &launch_strategy.method {
            LaunchMethod::CustomExe => {}
            LaunchMethod::SteamApp {
                app_id,
                launcher_exe,
            } => {
                validate_launcher_target(&executable, install_root)?;
                let request = if let Some(launcher_exe) = launcher_exe {
                    LauncherRequest::SteamApp(launcher_exe.clone(), app_id.clone())
                } else {
                    LauncherRequest::Uri(format!("steam://rungameid/{app_id}"))
                };
                return Self::launch_via_launcher(
                    &executable,
                    request,
                    window_process,
                    display_profile,
                    Duration::from_secs(180),
                    cancel,
                );
            }
            LaunchMethod::EpicApp {
                app_name,
                launch_uri,
                ..
            } => {
                validate_launcher_target(&executable, install_root)?;
                let uri = launch_uri.clone().with_context(|| format!(
                    "Epic found {app_name}, but there is no matching installed Epic shortcut. Create its launcher shortcut or choose Custom EXE in Advanced settings."
                ))?;
                return Self::launch_via_launcher(
                    &executable,
                    LauncherRequest::Uri(uri),
                    window_process,
                    display_profile,
                    Duration::from_secs(180),
                    cancel,
                );
            }
        }
        if trusted_profile {
            let mut game = Self::launch_trusted(
                &executable,
                working_dir,
                launch_args,
                window_process,
                cancel,
            )?;
            game.display_profile = display_profile;
            return Ok(game);
        }
        if window_process.is_some() {
            bail!("Separate-process window matching is available only for owner-approved personal games");
        }
        let disposable_profile = if trusted_profile {
            None
        } else {
            let profile = std::env::temp_dir()
                .join("p2play-sessions")
                .join(session_id);
            for subdir in ["", "Temp", "Roaming", "Local"] {
                fs::create_dir_all(profile.join(subdir))?;
            }
            Some(profile)
        };
        let env_block = disposable_profile.as_deref().map(session_environment);
        let mut command_line = quote_windows_argument(&executable.to_string_lossy());
        for arg in launch_args {
            command_line.push(' ');
            command_line.push_str(&quote_windows_argument(arg));
        }
        let mut command = wide(OsStr::new(&command_line));
        let executable_wide = wide(executable.as_os_str());
        let working_dir_wide = wide(working_dir.as_os_str());

        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            bail!(
                "Could not create session job object: {}",
                std::io::Error::last_os_error()
            );
        }
        let set = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const c_void,
                std::mem::size_of_val(&limits) as u32,
            )
        };
        if set == 0 {
            unsafe { CloseHandle(job) };
            bail!(
                "Could not set session process limit: {}",
                std::io::Error::last_os_error()
            );
        }

        let startup = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut info = PROCESS_INFORMATION::default();
        let created = unsafe {
            CreateProcessW(
                executable_wide.as_ptr(),
                command.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_SUSPENDED
                    | if env_block.is_some() {
                        CREATE_UNICODE_ENVIRONMENT
                    } else {
                        0
                    },
                env_block
                    .as_ref()
                    .map_or(std::ptr::null(), |block| block.as_ptr() as *const c_void),
                working_dir_wide.as_ptr(),
                &startup,
                &mut info,
            )
        };
        if created == 0 {
            unsafe { CloseHandle(job) };
            bail!("Game launch failed: {}", std::io::Error::last_os_error());
        }
        let assigned = unsafe { AssignProcessToJobObject(job, info.hProcess) };
        if assigned == 0 {
            unsafe {
                windows_sys::Win32::System::Threading::TerminateProcess(info.hProcess, 1);
                CloseHandle(info.hThread);
                CloseHandle(info.hProcess);
                CloseHandle(job);
            }
            bail!(
                "Could not contain game process in job object: {}",
                std::io::Error::last_os_error()
            );
        }
        unsafe {
            ResumeThread(info.hThread);
            CloseHandle(info.hThread);
        }

        let mut game = Self {
            job: Some(job),
            process: info.hProcess,
            root_pid: info.dwProcessId,
            window_process: None,
            window_process_created: None,
            hwnd: std::ptr::null_mut(),
            window_pid: 0,
            disposable_profile,
            display_profile,
        };
        game.wait_for_window(Duration::from_secs(30), None, &HashMap::new(), cancel)?;
        Ok(game)
    }

    fn launch_via_launcher(
        executable: &Path,
        request: LauncherRequest,
        window_process: Option<&str>,
        display_profile: Option<crate::display_profile::DisplayProfileGuard>,
        timeout: Duration,
        cancel: Option<&AtomicBool>,
    ) -> Result<Self> {
        if let Some(process) = window_process {
            if !Path::new(process).file_name().is_some_and(|name| {
                name.eq_ignore_ascii_case(executable.file_name().unwrap_or_default())
            }) {
                bail!("Store launch tracks the selected game executable; clear the separate process override and try again");
            }
        }
        let matcher = ProcessMatcher::ExactPath(executable.to_path_buf());
        let existing = process_ids_matching(&matcher);
        if !existing.is_empty() {
            bail!("The selected game is already running. Close it and try again so the Host can attach only to the game session it starts.");
        }
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            bail!("Game launch was cancelled before the launcher started");
        }
        match &request {
            LauncherRequest::SteamApp(launcher, app_id) => launch_steam_app(launcher, app_id)?,
            LauncherRequest::Uri(uri) => open_launcher_uri(uri)?,
        }
        let (hwnd, pid) = wait_for_external_game_window(&matcher, &existing, timeout, cancel)?;
        let process = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if process.is_null() {
            bail!(
                "Could not track the game process started by its launcher: {}",
                std::io::Error::last_os_error()
            );
        }
        let game = Self {
            job: None,
            process,
            root_pid: pid,
            window_process: None,
            window_process_created: None,
            hwnd,
            window_pid: pid,
            disposable_profile: None,
            display_profile,
        };
        game.report_native_capture_size();
        Ok(game)
    }

    fn launch_trusted(
        executable: &Path,
        working_dir: &Path,
        launch_args: &[String],
        window_process: Option<&str>,
        cancel: Option<&AtomicBool>,
    ) -> Result<Self> {
        // Personal games are owner-only, so use the ordinary Windows process
        // launch path and inherit the owner's environment. Some games reject
        // suspended/job-contained startup even when the account profile is valid.
        let existing_target_processes = window_process.map(process_ids_by_name).unwrap_or_default();
        let mut child = Command::new(executable)
            .args(launch_args)
            .current_dir(working_dir)
            .spawn()
            .with_context(|| {
                format!(
                    "Could not launch trusted personal game {}",
                    executable.display()
                )
            })?;
        let pid = child.id();
        let process = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if process.is_null() {
            let _ = child.kill();
            let _ = child.wait();
            bail!(
                "Could not track trusted game process: {}",
                std::io::Error::last_os_error()
            );
        }
        drop(child);
        let mut game = Self {
            job: None,
            process,
            root_pid: pid,
            window_process: None,
            window_process_created: None,
            hwnd: std::ptr::null_mut(),
            window_pid: 0,
            disposable_profile: None,
            display_profile: None,
        };
        game.wait_for_window(
            Duration::from_secs(60),
            window_process,
            &existing_target_processes,
            cancel,
        )?;
        Ok(game)
    }

    pub fn pid(&self) -> u32 {
        if self.window_pid == 0 {
            self.root_pid
        } else {
            self.window_pid
        }
    }

    pub fn launched_pid(&self) -> u32 {
        self.root_pid
    }

    pub fn client_size(&self) -> Option<(i32, i32)> {
        let mut rect = RECT::default();
        if unsafe { GetClientRect(self.hwnd, &mut rect) } == 0 {
            return None;
        }
        Some((rect.right - rect.left, rect.bottom - rect.top))
    }

    pub fn window_title(&self) -> String {
        let length = unsafe { GetWindowTextLengthW(self.hwnd) }.max(0) as usize;
        let mut title = vec![0u16; length.saturating_add(1)];
        let written = unsafe { GetWindowTextW(self.hwnd, title.as_mut_ptr(), title.len() as i32) }
            .max(0) as usize;
        String::from_utf16_lossy(&title[..written])
    }

    pub fn window_process_id(&self) -> u32 {
        self.window_pid
    }

    pub fn alive(&self) -> bool {
        let mut exit_code = 0;
        let process = self.window_process.unwrap_or(self.process);
        unsafe { GetExitCodeProcess(process, &mut exit_code) != 0 && exit_code == 259 }
    }

    pub fn exit_code(&self) -> Option<u32> {
        let mut exit_code = 259;
        let process = self.window_process.unwrap_or(self.process);
        (unsafe { GetExitCodeProcess(process, &mut exit_code) } != 0 && exit_code != 259)
            .then_some(exit_code)
    }

    fn wait_for_window(
        &mut self,
        timeout: Duration,
        window_process: Option<&str>,
        existing_processes: &HashMap<u32, u64>,
        cancel: Option<&AtomicBool>,
    ) -> Result<()> {
        let until = Instant::now() + timeout;
        while Instant::now() < until {
            if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                bail!("Game launch was cancelled");
            }
            if window_process.is_none() && !process_is_running(self.process) {
                bail!("Game exited before opening a window");
            }
            let mut pids = if let Some(name) = window_process {
                process_ids_by_name(name)
                    .into_iter()
                    .filter(|(pid, created)| existing_processes.get(pid) != Some(created))
                    .map(|(pid, _)| pid)
                    .collect::<HashSet<_>>()
            } else {
                descendants(self.root_pid)
            };
            if window_process.is_none() && self.root_pid != 0 {
                pids.insert(self.root_pid);
            }
            let mut windows: Vec<(HWND, i64)> = Vec::new();
            unsafe { EnumWindows(Some(collect_window), &mut windows as *mut _ as LPARAM) };
            let mut best = None;
            for (hwnd, area) in windows {
                let mut pid = 0;
                unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
                if pids.contains(&pid)
                    && area >= 320 * 200
                    && best.map(|(_, a)| area > a).unwrap_or(true)
                {
                    best = Some((hwnd, area));
                }
            }
            if let Some((hwnd, _)) = best {
                self.hwnd = hwnd;
                unsafe {
                    GetWindowThreadProcessId(hwnd, &mut self.window_pid);
                }
                if self.window_pid != self.root_pid {
                    let handle = unsafe {
                        OpenProcess(
                            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                            0,
                            self.window_pid,
                        )
                    };
                    if handle.is_null() {
                        bail!(
                            "Could not track game window process {}: {}",
                            self.window_pid,
                            std::io::Error::last_os_error()
                        );
                    }
                    self.window_process_created = process_creation_time(handle);
                    self.window_process = Some(handle);
                }
                self.report_native_capture_size();
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if let Some(name) = window_process {
            bail!("No new visible window from {name} appeared within {} seconds. If the launcher opened and is waiting for a Play click, this host cannot stream that launcher step yet.", timeout.as_secs())
        }
        bail!(
            "No visible game window appeared within {} seconds",
            timeout.as_secs()
        )
    }

    fn report_native_capture_size(&self) {
        let mut previous = self.client_size();
        let mut stable = None;
        for delay in [450, 350, 350] {
            std::thread::sleep(Duration::from_millis(delay));
            let current = self.client_size();
            if current.is_some() && current == previous {
                stable = current;
                break;
            }
            previous = current;
        }
        match (stable, self.client_size()) {
            (Some((width, height)), _) => eprintln!(
                "Game window ready at native {width}x{height} client size; capture will fit this size without changing the game display mode"
            ),
            (None, Some((width, height))) => eprintln!(
                "Game window client size is still changing; current native size is {width}x{height}"
            ),
            (None, None) => eprintln!(
                "Game window client size is not available yet; capture will read it again before starting"
            ),
        }
    }
}

fn validate_launcher_target(executable: &Path, install_root: Option<&Path>) -> Result<()> {
    let root = install_root
        .context("This store launch is missing its detected local game folder")?
        .canonicalize()
        .context("The detected game folder is no longer available")?;
    if !executable.starts_with(&root) {
        bail!("The selected game executable must be inside its detected installation folder");
    }
    Ok(())
}

fn store_launch_allowed_for_profile(method: &LaunchMethod, host_profile_approved: bool) -> bool {
    host_profile_approved || matches!(method, LaunchMethod::CustomExe)
}

enum ProcessMatcher {
    ExactPath(PathBuf),
}

enum LauncherRequest {
    Uri(String),
    SteamApp(PathBuf, String),
}

fn launch_steam_app(launcher_exe: &Path, app_id: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let launcher = validate_steam_launcher(launcher_exe)?;
    std::process::Command::new(&launcher)
        .arg("-applaunch")
        .arg(app_id)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .with_context(|| {
            format!(
                "Could not start the installed Steam client at {}",
                launcher.display()
            )
        })?;
    Ok(())
}

fn open_launcher_uri(uri: &str) -> Result<()> {
    let open = wide(OsStr::new("open"));
    let target = wide(OsStr::new(uri));
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            open.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if (result as isize) <= 32 {
        bail!("The normal game launcher could not open this title. Sign in to its launcher, finish any required update, then retry.");
    }
    Ok(())
}

fn process_ids_matching(matcher: &ProcessMatcher) -> HashMap<u32, u64> {
    process_entries()
        .into_iter()
        .filter_map(|(pid, _, _image)| {
            let process = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if process.is_null() {
                return None;
            }
            let matches = match matcher {
                ProcessMatcher::ExactPath(path) => process_image_path(process)
                    .is_some_and(|image_path| same_windows_path(&image_path, path)),
            };
            let created = matches.then(|| process_creation_time(process)).flatten();
            unsafe { CloseHandle(process) };
            created.map(|created| (pid, created))
        })
        .collect()
}

fn process_image_path(process: HANDLE) -> Option<PathBuf> {
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) } == 0 {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(
        &buffer[..length as usize],
    )))
}

fn same_windows_path(left: &Path, right: &Path) -> bool {
    fn normalized(path: &Path) -> String {
        let value = path
            .canonicalize()
            .unwrap_or_else(|_| path.to_path_buf())
            .to_string_lossy()
            .replace('/', "\\");
        value
            .strip_prefix("\\\\?\\")
            .unwrap_or(&value)
            .to_ascii_lowercase()
    }
    normalized(left) == normalized(right)
}

fn wait_for_external_game_window(
    matcher: &ProcessMatcher,
    existing: &HashMap<u32, u64>,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<(HWND, u32)> {
    let until = Instant::now() + timeout;
    let mut prior_candidate: Option<(HWND, u32, i64, Instant)> = None;
    let mut draining_cancelled_launch = false;
    while Instant::now() < until {
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            draining_cancelled_launch = true;
        }
        let matching = process_ids_matching(matcher);
        if draining_cancelled_launch {
            close_new_matching_processes(matcher, existing, &matching);
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        let pids: HashSet<u32> = matching
            .into_iter()
            .filter(|(pid, created)| existing.get(pid) != Some(created))
            .map(|(pid, _)| pid)
            .collect();
        let mut windows: Vec<(HWND, i64)> = Vec::new();
        unsafe { EnumWindows(Some(collect_window), &mut windows as *mut _ as LPARAM) };
        let mut best: Option<(HWND, u32, i64)> = None;
        for (hwnd, area) in windows {
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
            if pids.contains(&pid)
                && area >= 320 * 200
                && best.is_none_or(|(_, _, best_area)| area > best_area)
            {
                best = Some((hwnd, pid, area));
            }
        }
        if let Some((hwnd, pid, area)) = best {
            match prior_candidate {
                Some((previous, previous_pid, previous_area, since))
                    if previous == hwnd
                        && previous_pid == pid
                        && previous_area == area
                        && since.elapsed() >= Duration::from_secs(2) =>
                {
                    return Ok((hwnd, pid));
                }
                Some((previous, previous_pid, previous_area, since))
                    if previous == hwnd && previous_pid == pid && previous_area == area =>
                {
                    prior_candidate = Some((previous, previous_pid, previous_area, since));
                }
                _ => prior_candidate = Some((hwnd, pid, area, Instant::now())),
            }
        } else {
            prior_candidate = None;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if draining_cancelled_launch {
        bail!("Game launch was cancelled; its bounded launch watch has finished");
    }
    bail!("The normal launcher opened, but no new stable game window appeared within {} seconds. Sign in, finish any update, launch the game once manually if it requires a Play click, then retry.", timeout.as_secs())
}

fn close_new_matching_processes(
    matcher: &ProcessMatcher,
    existing: &HashMap<u32, u64>,
    matching: &HashMap<u32, u64>,
) {
    for (&pid, &created) in matching {
        if existing.get(&pid) == Some(&created) {
            continue;
        }
        let process = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if process.is_null() {
            continue;
        }
        let still_target = process_creation_time(process) == Some(created)
            && match matcher {
                ProcessMatcher::ExactPath(path) => process_image_path(process)
                    .is_some_and(|actual| same_windows_path(&actual, path)),
            };
        if still_target {
            let mut windows: Vec<(HWND, i64)> = Vec::new();
            unsafe { EnumWindows(Some(collect_window), &mut windows as *mut _ as LPARAM) };
            for (hwnd, _) in windows {
                let mut window_pid = 0;
                unsafe { GetWindowThreadProcessId(hwnd, &mut window_pid) };
                if window_pid == pid {
                    unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) };
                }
            }
            if unsafe { WaitForSingleObject(process, 2500) } != 0 {
                if process_creation_time(process) == Some(created)
                    && process_image_path(process).is_some_and(|actual| {
                        matches!(matcher, ProcessMatcher::ExactPath(path) if same_windows_path(&actual, path))
                    })
                {
                    unsafe {
                        TerminateProcess(process, 0);
                        WaitForSingleObject(process, 3000);
                    }
                }
            }
        }
        unsafe { CloseHandle(process) };
    }
}

/// Choose an even 16:9 display resolution for the identified RE9 profile.
/// Generic games keep their native client size and are fitted by the capture path.
pub(crate) fn capture_dimensions(max_width: i32, max_height: i32) -> (i32, i32) {
    const COMMON_SIZES: [(i32, i32); 6] = [
        (1920, 1080),
        (1600, 900),
        (1280, 720),
        (1024, 576),
        (960, 540),
        (640, 360),
    ];
    if let Some(size) = COMMON_SIZES
        .into_iter()
        .find(|(width, height)| *width <= max_width && *height <= max_height)
    {
        return size;
    }
    let width_bound = max_width.max(2) & !1;
    let height_bound = max_height.max(2) & !1;
    let width = width_bound
        .min(((height_bound as i64 * 16 / 9) as i32) & !1)
        .max(2);
    let height = height_bound
        .min(((width as i64 * 9 / 16) as i32) & !1)
        .max(2);
    (width, height)
}

fn quote_windows_argument(argument: &str) -> String {
    let mut quoted = String::from("\"");
    let mut slashes = 0;
    for ch in argument.chars() {
        match ch {
            '\\' => slashes += 1,
            '"' => {
                quoted.extend(std::iter::repeat('\\').take(slashes * 2 + 1));
                quoted.push('"');
                slashes = 0;
            }
            _ => {
                quoted.extend(std::iter::repeat('\\').take(slashes));
                quoted.push(ch);
                slashes = 0;
            }
        }
    }
    quoted.extend(std::iter::repeat('\\').take(slashes * 2));
    quoted.push('"');
    quoted
}

impl Drop for GameProcess {
    fn drop(&mut self) {
        if let Some(job) = self.job {
            unsafe {
                TerminateJobObject(job, 0);
                CloseHandle(job);
            }
        } else {
            // Snapshot child identities before sending WM_CLOSE. If a PID exits
            // and Windows recycles it during shutdown, never terminate the new
            // unrelated process that happens to reuse that number.
            let children = descendant_creation_times(self.root_pid);
            if !self.hwnd.is_null() {
                unsafe { PostMessageW(self.hwnd, WM_CLOSE, 0, 0) };
                unsafe { WaitForSingleObject(self.process, 3000) };
            }
            if let Some(window_process) = self.window_process {
                unsafe { WaitForSingleObject(window_process, 3000) };
                if process_is_running(window_process) {
                    if let (Some(expected), Some(actual)) = (
                        self.window_process_created,
                        process_creation_time(window_process),
                    ) {
                        if expected == actual {
                            terminate_pid_if_unchanged(self.window_pid, expected);
                        }
                    }
                }
            }
            for (pid, created) in children
                .into_iter()
                .filter(|(pid, _)| *pid != self.root_pid)
            {
                terminate_pid_if_unchanged(pid, created);
            }
            if process_is_running(self.process) {
                unsafe {
                    TerminateProcess(self.process, 0);
                    WaitForSingleObject(self.process, 3000);
                }
            }
        }
        if let Some(window_process) = self.window_process {
            unsafe { CloseHandle(window_process) };
        }
        unsafe { CloseHandle(self.process) };
        // A crashed game's files can be locked briefly; startup also sweeps old profiles.
        if let Some(profile) = &self.disposable_profile {
            let _ = fs::remove_dir_all(profile);
        }
    }
}

fn process_creation_time(process: HANDLE) -> Option<u64> {
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    if unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    Some(((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64)
}

fn process_is_running(process: HANDLE) -> bool {
    let mut exit_code = 0;
    unsafe { GetExitCodeProcess(process, &mut exit_code) != 0 && exit_code == 259 }
}

fn process_name_is_running(name: &str) -> Result<bool> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot as isize == -1 {
        bail!("Cannot verify whether The Sims 4 is already running; display settings were not changed");
    }
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot, &mut entry) } == 0 {
        unsafe { CloseHandle(snapshot) };
        bail!("Cannot verify whether The Sims 4 is already running; display settings were not changed");
    }
    let mut running = false;
    loop {
        let end = entry
            .szExeFile
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(entry.szExeFile.len());
        let image = OsString::from_wide(&entry.szExeFile[..end]);
        if image.to_string_lossy().eq_ignore_ascii_case(name) {
            running = true;
            break;
        }
        if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
            break;
        }
    }
    unsafe { CloseHandle(snapshot) };
    Ok(running)
}

fn process_ids_by_name(name: &str) -> HashMap<u32, u64> {
    process_entries()
        .into_iter()
        .filter(|(_, _, image)| image.eq_ignore_ascii_case(name))
        .filter_map(|(pid, _, _)| {
            let process = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if process.is_null() {
                return None;
            }
            let created = process_creation_time(process);
            unsafe { CloseHandle(process) };
            created.map(|created| (pid, created))
        })
        .collect()
}

fn descendant_creation_times(root: u32) -> HashMap<u32, u64> {
    descendants(root)
        .into_iter()
        .filter_map(|pid| {
            let process = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if process.is_null() {
                return None;
            }
            let created = process_creation_time(process);
            unsafe { CloseHandle(process) };
            created.map(|time| (pid, time))
        })
        .collect()
}

fn terminate_pid_if_unchanged(pid: u32, expected_creation_time: u64) {
    let process = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if !process.is_null() {
        if process_creation_time(process) == Some(expected_creation_time) {
            unsafe {
                TerminateProcess(process, 0);
                WaitForSingleObject(process, 3000);
            }
        }
        unsafe { CloseHandle(process) };
    }
}

unsafe extern "system" fn collect_window(hwnd: HWND, data: LPARAM) -> i32 {
    if unsafe { IsWindowVisible(hwnd) } == 0 || !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null() {
        return 1;
    }
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) } == 0 {
        return 1;
    }
    let area = (rect.right - rect.left).max(0) as i64 * (rect.bottom - rect.top).max(0) as i64;
    let windows = unsafe { &mut *(data as *mut Vec<(HWND, i64)>) };
    windows.push((hwnd, area));
    1
}

fn descendants(root: u32) -> HashSet<u32> {
    let mut ids = HashSet::from([root]);
    let entries = process_entries();
    loop {
        let before = ids.len();
        for (pid, parent, _) in &entries {
            if ids.contains(parent) {
                ids.insert(*pid);
            }
        }
        if ids.len() == before {
            break;
        }
    }
    ids
}

fn process_entries() -> Vec<(u32, u32, String)> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot as isize == -1 {
        return Vec::new();
    }
    let mut entries = Vec::new();
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
        loop {
            let end = entry
                .szExeFile
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(entry.szExeFile.len());
            let image = OsString::from_wide(&entry.szExeFile[..end])
                .to_string_lossy()
                .into_owned();
            entries.push((entry.th32ProcessID, entry.th32ParentProcessID, image));
            if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }
    unsafe { CloseHandle(snapshot) };
    entries
}

#[cfg(test)]
mod tests {
    use super::{
        capture_dimensions, quote_windows_argument, same_windows_path,
        store_launch_allowed_for_profile,
    };
    use crate::config::LaunchMethod;
    use std::path::Path;

    #[test]
    fn re9_display_profile_uses_a_standard_resolution_that_fits_the_display() {
        assert_eq!(capture_dimensions(2560, 1440), (1920, 1080));
        assert_eq!(capture_dimensions(1920, 1080), (1920, 1080));
        assert_eq!(capture_dimensions(1366, 768), (1280, 720));
        assert_eq!(capture_dimensions(1024, 768), (1024, 576));
    }

    #[test]
    fn re9_display_profile_bounds_unusual_display_size_to_even_16_by_9() {
        let (width, height) = capture_dimensions(1137, 641);
        assert!(width <= 1137 && height <= 641);
        assert_eq!(width % 2, 0);
        assert_eq!(height % 2, 0);
        assert!((width as f32 / height as f32 - 16.0 / 9.0).abs() < 0.02);
    }

    #[test]
    fn windows_arguments_preserve_spaces_quotes_and_trailing_slashes() {
        assert_eq!(quote_windows_argument("plain"), "\"plain\"");
        assert_eq!(
            quote_windows_argument("C:\\Riot Client\\RiotClientServices.exe"),
            "\"C:\\Riot Client\\RiotClientServices.exe\""
        );
        assert_eq!(quote_windows_argument("--name=a\"b"), "\"--name=a\\\"b\"");
        assert_eq!(
            quote_windows_argument("C:\\Folder Name\\"),
            "\"C:\\Folder Name\\\\\""
        );
    }

    #[test]
    fn process_image_matching_uses_exact_windows_path_case_insensitively() {
        assert!(same_windows_path(
            Path::new(r"C:\Games\Warframe\Warframe.x64.exe"),
            Path::new(r"c:\games\warframe\WARFRAME.X64.EXE")
        ));
        assert!(!same_windows_path(
            Path::new(r"C:\Games\Warframe\Warframe.x64.exe"),
            Path::new(r"C:\Other\Warframe.x64.exe")
        ));
    }

    #[test]
    fn store_launches_fail_closed_for_non_private_sessions() {
        let steam = LaunchMethod::SteamApp {
            app_id: "230410".into(),
            launcher_exe: None,
        };
        let epic = LaunchMethod::EpicApp {
            namespace: "ns".into(),
            catalog_item_id: "item".into(),
            app_name: "Example".into(),
            launch_uri: None,
        };
        assert!(store_launch_allowed_for_profile(
            &LaunchMethod::CustomExe,
            false
        ));
        assert!(!store_launch_allowed_for_profile(&steam, false));
        assert!(!store_launch_allowed_for_profile(&epic, false));
        assert!(store_launch_allowed_for_profile(&steam, true));
        assert!(store_launch_allowed_for_profile(&epic, true));
    }
}

pub fn window_belongs_to(root: u32, hwnd: HWND) -> bool {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid != 0 && descendants(root).contains(&pid)
}

fn session_environment(profile: &Path) -> Vec<u16> {
    let mut vars = BTreeMap::<String, String>::new();
    for (key, value) in std::env::vars_os() {
        let key = key.to_string_lossy().into_owned();
        // Win32 environment blocks have hidden entries such as =C: that cannot
        // be represented by regular key/value pairs. They are not required here.
        if !key.starts_with('=') {
            vars.insert(
                key.to_ascii_uppercase(),
                value.to_string_lossy().into_owned(),
            );
        }
    }
    for (key, value) in [
        ("USERPROFILE", profile.to_path_buf()),
        ("APPDATA", profile.join("Roaming")),
        ("LOCALAPPDATA", profile.join("Local")),
        ("TEMP", profile.join("Temp")),
        ("TMP", profile.join("Temp")),
    ] {
        vars.insert(key.to_owned(), value.to_string_lossy().into_owned());
    }
    let mut block = Vec::new();
    for (key, value) in vars {
        block.extend(OsStr::new(&format!("{key}={value}")).encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}
