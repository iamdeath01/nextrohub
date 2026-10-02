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
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, SetLastError, FILETIME, HANDLE, HWND, LPARAM, RECT,
};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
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
    AdjustWindowRectEx, EnumWindows, GetClientRect, GetWindow, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
    SetWindowLongW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOZORDER, WM_CLOSE, WS_OVERLAPPEDWINDOW, WS_POPUP,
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
            bail!("Steam and Epic store launches use the signed-in Windows profile and are available only for private, owner-only play on this PC");
        }
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            bail!("Game launch was cancelled before it started");
        }
        let executable = executable.canonicalize()?;
        let working_dir = executable
            .parent()
            .context("Executable has no parent directory")?;
        let display_profile = crate::display_profile::DisplayProfileGuard::prepare(&executable)?;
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
        let mut game = Self {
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
        game.prepare_captured_window()?;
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
                let mut requested_size = None;
                for attempt in 0..3 {
                    if attempt > 0 {
                        std::thread::sleep(Duration::from_millis(350));
                    }
                    match prepare_window_for_capture(hwnd) {
                        Ok(size) => {
                            requested_size = Some(size);
                            if self.client_size() == Some(size) {
                                if attempt == 0 {
                                    std::thread::sleep(Duration::from_millis(450));
                                    if self.client_size() == Some(size) {
                                        break;
                                    }
                                } else {
                                    break;
                                }
                            }
                        }
                        Err(error) => {
                            if attempt == 2 {
                                eprintln!("Could not set game to a bordered capture resolution: {error:#}");
                            }
                        }
                    }
                }
                if let Some(size) = requested_size {
                    if self.client_size() != Some(size) {
                        eprintln!("Game changed its window size during startup; requested {}x{}, actual {:?}", size.0, size.1, self.client_size());
                    } else {
                        eprintln!(
                            "Game window prepared as a bordered {}x{} client",
                            size.0, size.1
                        );
                    }
                }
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

    fn prepare_captured_window(&mut self) -> Result<()> {
        let mut requested_size = None;
        for attempt in 0..3 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(350));
            }
            match prepare_window_for_capture(self.hwnd) {
                Ok(size) => {
                    requested_size = Some(size);
                    if self.client_size() == Some(size) {
                        std::thread::sleep(Duration::from_millis(450));
                        if self.client_size() == Some(size) {
                            break;
                        }
                    }
                }
                Err(error) if attempt == 2 => {
                    eprintln!("Could not set game to a bordered capture resolution: {error:#}");
                }
                Err(_) => {}
            }
        }
        if let Some(size) = requested_size {
            if self.client_size() != Some(size) {
                eprintln!(
                    "Game changed its window size during startup; requested {}x{}, actual {:?}",
                    size.0,
                    size.1,
                    self.client_size()
                );
            } else {
                eprintln!(
                    "Game window prepared as a bordered {}x{} client",
                    size.0, size.1
                );
            }
        }
        Ok(())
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

fn store_launch_allowed_for_profile(method: &LaunchMethod, owner_private: bool) -> bool {
    owner_private || matches!(method, LaunchMethod::CustomExe)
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

/// Give captured games a standard bordered 16:9 client size that fits the
/// monitor, up to 1920x1080. Some games reassert fullscreen after startup.
fn prepare_window_for_capture(hwnd: HWND) -> Result<(i32, i32)> {
    let monitor = monitor_bounds(hwnd);
    let (max_width, max_height) = monitor
        .map(|bounds| (bounds.right - bounds.left, bounds.bottom - bounds.top))
        .unwrap_or((1920, 1080));
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 };
    let windowed_style = (style | WS_OVERLAPPEDWINDOW) & !WS_POPUP;
    let mut border = RECT::default();
    if unsafe { AdjustWindowRectEx(&mut border, windowed_style, 0, ex_style) } == 0 {
        bail!("Could not calculate game-window borders");
    }
    let (target_width, target_height) = capture_dimensions(
        max_width - (border.right - border.left),
        max_height - (border.bottom - border.top),
    );
    let mut frame = RECT {
        left: 0,
        top: 0,
        right: target_width,
        bottom: target_height,
    };
    if unsafe { AdjustWindowRectEx(&mut frame, windowed_style, 0, ex_style) } == 0 {
        bail!(
            "Could not calculate the bordered game window size: {}",
            std::io::Error::last_os_error()
        );
    }
    let (frame_width, frame_height) = (frame.right - frame.left, frame.bottom - frame.top);
    let (x, y) = if let Some(bounds) = monitor {
        (
            bounds.left + ((bounds.right - bounds.left) - frame_width) / 2,
            bounds.top + ((bounds.bottom - bounds.top) - frame_height) / 2,
        )
    } else {
        let mut current = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut current) } != 0 {
            (current.left, current.top)
        } else {
            (0, 0)
        }
    };
    unsafe {
        SetLastError(0);
    }
    let prior_style = unsafe { SetWindowLongW(hwnd, GWL_STYLE, windowed_style as i32) };
    if prior_style == 0 && unsafe { GetLastError() } != 0 {
        bail!(
            "Could not apply the standard window border: {}",
            std::io::Error::last_os_error()
        );
    }
    let mut width = frame_width;
    let mut height = frame_height;
    for _ in 0..3 {
        if unsafe {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                x,
                y,
                width,
                height,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            )
        } == 0
        {
            bail!(
                "Could not resize game window: {}",
                std::io::Error::last_os_error()
            );
        }
        let mut client = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut client) } == 0 {
            break;
        }
        let delta_width = target_width - (client.right - client.left);
        let delta_height = target_height - (client.bottom - client.top);
        if delta_width == 0 && delta_height == 0 {
            break;
        }
        width += delta_width;
        height += delta_height;
    }
    let mut client = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut client) } == 0 {
        bail!(
            "Could not verify the game window size: {}",
            std::io::Error::last_os_error()
        );
    }
    let actual = (client.right - client.left, client.bottom - client.top);
    if actual != (target_width, target_height) {
        bail!(
            "Game window accepted {}x{} but reports {}x{}",
            target_width,
            target_height,
            actual.0,
            actual.1
        );
    }
    Ok((target_width, target_height))
}

fn monitor_bounds(hwnd: HWND) -> Option<RECT> {
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return None;
    }
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        None
    } else {
        Some(info.rcWork)
    }
}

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
    fn capture_size_uses_a_standard_resolution_that_fits_the_monitor() {
        assert_eq!(capture_dimensions(2560, 1440), (1920, 1080));
        assert_eq!(capture_dimensions(1920, 1080), (1920, 1080));
        assert_eq!(capture_dimensions(1366, 768), (1280, 720));
        assert_eq!(capture_dimensions(1024, 768), (1024, 576));
    }

    #[test]
    fn unusual_monitor_size_keeps_a_bounded_even_16_by_9_client() {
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
