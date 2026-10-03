//! Tracks one live game process across replacement render windows. Never falls
//! back to the desktop, another process, or a recycled PID.
use anyhow::{bail, Context, Result};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClientRect, GetWindow, GetWindowThreadProcessId, IsWindow, IsWindowVisible,
    GW_OWNER,
};

pub(crate) struct GameWindowTarget {
    pid: u32,
    // Keeping the original process handle open and checking it is still running
    // prevents a replacement HWND from being accepted from a later PID reuse.
    process: HANDLE,
    current: AtomicUsize,
}

// The process handle is queried, never mutated, and closed after the last Arc.
unsafe impl Send for GameWindowTarget {}
unsafe impl Sync for GameWindowTarget {}

impl GameWindowTarget {
    pub(crate) fn new(pid: u32, hwnd: HWND) -> Result<Arc<Self>> {
        let process = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if process.is_null() {
            bail!(
                "Cannot track the selected game process: {}",
                std::io::Error::last_os_error()
            );
        }
        let target = Arc::new(Self {
            pid,
            process,
            current: AtomicUsize::new(hwnd as usize),
        });
        if !target.owns(hwnd) && target.refresh()?.is_none() {
            bail!("The live game has not opened its replacement render window yet");
        }
        Ok(target)
    }

    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }
    pub(crate) fn current(&self) -> HWND {
        self.current.load(Ordering::Acquire) as HWND
    }

    pub(crate) fn owns(&self, hwnd: HWND) -> bool {
        let mut code = 0;
        if unsafe { WaitForSingleObject(self.process, 0) } != WAIT_TIMEOUT
            || unsafe { GetExitCodeProcess(self.process, &mut code) } == 0
            || code != 259
        {
            return false;
        }
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        !hwnd.is_null() && unsafe { IsWindow(hwnd) } != 0 && pid == self.pid
    }

    pub(crate) fn refresh(&self) -> Result<Option<HWND>> {
        let mut code = 0;
        if unsafe { GetExitCodeProcess(self.process, &mut code) } == 0 {
            return Err(std::io::Error::last_os_error())
                .context("Cannot read the tracked game process");
        }
        if unsafe { WaitForSingleObject(self.process, 0) } != WAIT_TIMEOUT || code != 259 {
            bail!("Game process exited during capture (exit code {code})");
        }
        let current = self.current();
        if self.owns(current) {
            return Ok(Some(current));
        }
        let mut search = WindowSearch {
            pid: self.pid,
            best: None,
        };
        unsafe { EnumWindows(Some(collect), &mut search as *mut _ as LPARAM) };
        let next = search.best.map(|(window, _)| window);
        self.current
            .store(next.map_or(0, |window| window as usize), Ordering::Release);
        Ok(next)
    }
}

impl Drop for GameWindowTarget {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.process) };
    }
}

struct WindowSearch {
    pid: u32,
    best: Option<(HWND, i64)>,
}
unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> i32 {
    let search = unsafe { &mut *(data as *mut WindowSearch) };
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    if pid != search.pid
        || unsafe { IsWindowVisible(hwnd) } == 0
        || !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null()
    {
        return 1;
    }
    let mut rect = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) } == 0 {
        return 1;
    }
    let area =
        i64::from((rect.right - rect.left).max(0)) * i64::from((rect.bottom - rect.top).max(0));
    if eligible_replacement(area, search.best.map(|(_, best)| best)) {
        search.best = Some((hwnd, area));
    }
    1
}

fn eligible_replacement(area: i64, best: Option<i64>) -> bool {
    area >= 320 * 200 && best.is_none_or(|best| area > best)
}

#[cfg(test)]
mod tests {
    use super::eligible_replacement;
    #[test]
    fn replacement_requires_a_game_sized_surface_and_preserves_best_candidate() {
        assert!(!eligible_replacement(300 * 100, None));
        assert!(eligible_replacement(1920 * 1080, Some(640 * 480)));
        assert!(!eligible_replacement(640 * 480, Some(1920 * 1080)));
    }
}
