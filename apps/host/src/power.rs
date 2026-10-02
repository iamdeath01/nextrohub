use anyhow::{Context, Result};
use std::io;
use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Power::{
    PowerClearRequest, PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest,
};
use windows_sys::Win32::System::Threading::{
    POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
};

/// A process-scoped request that prevents idle timeout from sleeping the PC.
/// Windows still honors explicit sleep, lid-close, and battery policy actions.
pub(crate) struct SystemSleepRequest {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

impl SystemSleepRequest {
    pub(crate) fn acquire() -> Result<Self> {
        let mut reason: Vec<u16> = "P2Playr Host is accepting game sessions"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let context = REASON_CONTEXT {
            Version: 0,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: reason.as_mut_ptr(),
            },
        };

        let handle = unsafe { PowerCreateRequest(&context) };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error()).context("PowerCreateRequest failed");
        }
        if unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } == 0 {
            let error = io::Error::last_os_error();
            unsafe {
                CloseHandle(handle);
            }
            return Err(error).context("PowerSetRequest(PowerRequestSystemRequired) failed");
        }

        Ok(Self { handle })
    }
}

impl Drop for SystemSleepRequest {
    fn drop(&mut self) {
        if unsafe { PowerClearRequest(self.handle, PowerRequestSystemRequired) } == 0 {
            eprintln!(
                "Could not clear the Windows hosting sleep request: {}",
                io::Error::last_os_error()
            );
        }
        if unsafe { CloseHandle(self.handle) } == 0 {
            eprintln!(
                "Could not close the Windows hosting power request handle: {}",
                io::Error::last_os_error()
            );
        }
    }
}
