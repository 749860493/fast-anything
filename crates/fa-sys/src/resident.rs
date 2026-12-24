//! Current memory for one service process. Never inspect the target's address space.

/// A process identity retained across checkpoints.
#[derive(Debug)]
pub struct Monitor(platform::Process);

/// One current, process-wide measurement, in bytes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sample {
    pub bytes: u64,
    pub counter: &'static str,
}

impl Monitor {
    pub fn start(pid: u32) -> Option<Self> {
        if pid == 0 {
            return None;
        }
        platform::Process::open(pid).map(Self)
    }

    pub fn sample(&mut self) -> Option<Sample> {
        let bytes = self.0.bytes()?;
        (bytes > 0).then_some(Sample { bytes, counter: platform::COUNTER })
    }
}

#[cfg(windows)]
mod platform {
    #![allow(unsafe_code)]
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    pub const COUNTER: &str = "private";

    #[derive(Debug)]
    pub struct Process(OwnedHandle);

    impl Process {
        pub fn open(pid: u32) -> Option<Self> {
            // SAFETY: request only limited metadata and exit notification.
            // No permission to read process memory, no handle inheritance.
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
            if handle.is_null() {
                return None;
            }
            // SAFETY: OpenProcess returned a new kernel handle owned by us.
            Some(Self(unsafe { OwnedHandle::from_raw_handle(handle) }))
        }

        pub fn bytes(&self) -> Option<u64> {
            let process = self.0.as_raw_handle();
            let cb = u32::try_from(size_of::<PROCESS_MEMORY_COUNTERS_EX>()).ok()?;
            let mut counters = PROCESS_MEMORY_COUNTERS_EX { cb, ..Default::default() };
            // SAFETY: this live handle remains owned throughout both calls.
            // The API accepts the extended counters with its exact byte size.
            // Reject retained accounting if the process has already exited.
            unsafe {
                if K32GetProcessMemoryInfo(process, (&raw mut counters).cast(), cb) == 0
                    || WaitForSingleObject(process, 0) != WAIT_TIMEOUT
                {
                    return None;
                }
            }
            u64::try_from(counters.PrivateUsage).ok()
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::fs::File;
    use std::io::{Read, Seek};

    pub const COUNTER: &str = "rss";

    #[derive(Debug)]
    pub struct Process(File);

    impl Process {
        pub fn open(pid: u32) -> Option<Self> {
            // An open procfs file is bound to the original task, even if a
            // different task is later assigned the same numeric PID.
            File::open(format!("/proc/{pid}/status")).ok().map(Self)
        }

        pub fn bytes(&mut self) -> Option<u64> {
            self.0.rewind().ok()?;
            let mut data = Vec::new();
            self.0.by_ref().take(65537).read_to_end(&mut data).ok()?;
            if data.len() > 65536 {
                return None;
            }
            super::rss(&data)
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn rss(status: &[u8]) -> Option<u64> {
    // Decode just the counters. Process names may contain non-UTF-8 bytes.
    let field = |key: &[u8]| status.split(|&b| b == b'\n').find_map(|line| line.strip_prefix(key));
    let state = field(b"State:")?.iter().find(|b| !b.is_ascii_whitespace())?;
    if !matches!(state, b'R' | b'S' | b'D' | b'T' | b't' | b'I') {
        return None;
    }
    let mut parts = std::str::from_utf8(field(b"VmRSS:")?).ok()?.split_ascii_whitespace();
    let kb = parts.next()?.parse::<u64>().ok()?;
    if parts.next()? != "kB" || parts.next().is_some() {
        return None;
    }
    kb.checked_mul(1024)
}

#[cfg(target_os = "macos")]
mod platform {
    #![allow(unsafe_code)]

    pub const COUNTER: &str = "rss";

    #[derive(Debug)]
    pub struct Process {
        pid: i32,
        start: u64,
    }

    fn usage(pid: i32) -> Option<libc::rusage_info_v0> {
        let mut info = std::mem::MaybeUninit::<libc::rusage_info_v0>::zeroed();
        // SAFETY: proc_pid_rusage writes the structure indicated by its
        // flavor. The buffer is exclusively owned and correctly sized.
        let result = unsafe {
            if libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V0, info.as_mut_ptr().cast()) != 0 {
                return None;
            }
            info.assume_init()
        };
        (result.ri_proc_start_abstime != 0 && result.ri_proc_exit_abstime == 0).then_some(result)
    }

    impl Process {
        pub fn open(pid: u32) -> Option<Self> {
            let pid = i32::try_from(pid).ok()?;
            Some(Self { pid, start: usage(pid)?.ri_proc_start_abstime })
        }

        pub fn bytes(&self) -> Option<u64> {
            // Identity and size come from a single kernel snapshot.
            let info = usage(self.pid)?;
            (info.ri_proc_start_abstime == self.start).then_some(info.ri_resident_size)
        }
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod platform {
    pub const COUNTER: &str = "unsupported";
    #[derive(Debug)]
    pub struct Process;
    impl Process {
        pub fn open(_: u32) -> Option<Self> {
            None
        }
        pub fn bytes(&self) -> Option<u64> {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_rss_excludes_peaks_and_unavailable_processes() {
        let status = b"Name:\t\xff\nState: S (sleeping)\nVmHWM: 9999 kB\nVmRSS:\t17 kB\n";
        assert_eq!(rss(status), Some(17 * 1024));
        assert_eq!(rss(b"State: Z (zombie)\nVmRSS: 21 kB\n"), None);
        assert_eq!(rss(b"State: R\nVmHWM: 123 kB\n"), None);
        assert_eq!(rss(b"State: R\nVmRSS: 7 MB\n"), None);
        assert_eq!(rss(b"State: R\nVmRSS: 18446744073709551615 kB\n"), None);
        assert!(Monitor::start(0).is_none());
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn live_process_has_a_current_measurement() {
        let mut process = Monitor::start(std::process::id()).unwrap();
        for _ in 0..2 {
            let sample = process.sample().unwrap();
            assert!(sample.bytes > 0);
            assert_eq!(sample.counter, if cfg!(windows) { "private" } else { "rss" });
        }
    }
}
