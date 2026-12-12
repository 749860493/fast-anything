//! Windows process trees: one Job Object per command, so the whole tree dies with it and its CPU
//! time and peak memory can be read from the job.
#![allow(unsafe_code)]

use std::io;
use std::os::windows::io::{AsHandle, AsRawHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, INFINITE, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME, WaitForSingleObject,
};

/// How a program ended, as the OS reported it.
#[derive(Debug, Clone, Copy)]
pub(super) struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// When the program really exited (not when somebody asked about it).
    pub at: Instant,
}

/// What a run cost, where the OS says.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Usage {
    pub cpu_s: Option<f64>,
    pub peak_rss_bytes: Option<u64>,
}

/// The pipes of a freshly started program.
#[derive(Debug)]
pub(super) struct Pipes {
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

/// An owned kernel handle.
#[derive(Debug)]
struct Handle(HANDLE);

// SAFETY: a kernel handle is just an id the kernel looks up; it can be used and closed from any thread.
unsafe impl Send for Handle {}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is valid and owned by this value, and is closed exactly once.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

/// A started program and the job that holds its tree.
#[derive(Debug)]
pub(super) struct Tree {
    /// Closing the job kills everything left in it (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).
    job: Handle,
    child: Child,
    /// Receives the instant the program exited, from a thread that waits on the process handle.
    exited: Receiver<Instant>,
    exit: Option<Exit>,
}

impl Tree {
    /// Starts `cmd` suspended, puts it in a new job, then lets it run: no code of the program,
    /// and so no process it starts, can ever be outside the job.
    pub fn spawn(cmd: &mut std::process::Command) -> io::Result<(Tree, Pipes)> {
        let job = new_job()?;
        cmd.creation_flags(CREATE_SUSPENDED);
        let mut child = cmd.spawn()?;
        let pipes = Pipes { stdin: child.stdin.take(), stdout: child.stdout.take(), stderr: child.stderr.take() };
        let started = assign_watch_and_resume(&job, &child);
        match started {
            Ok(exited) => Ok((Tree { job, child, exited, exit: None }, pipes)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Waits up to `limit` (forever for `None`) for the program to exit.
    pub fn wait(&mut self, limit: Option<Duration>) -> io::Result<Option<Exit>> {
        if let Some(exit) = self.exit {
            return Ok(Some(exit));
        }
        let lost = || io::Error::other("the process watcher stopped");
        let at = match limit {
            Some(limit) => match self.exited.recv_timeout(limit) {
                Ok(at) => at,
                Err(RecvTimeoutError::Timeout) => return Ok(None),
                Err(RecvTimeoutError::Disconnected) => return Err(lost()),
            },
            None => self.exited.recv().map_err(|_| lost())?,
        };
        let status =
            self.child.try_wait()?.ok_or_else(|| io::Error::other("the program ended but has no exit status"))?;
        let exit = Exit { code: status.code(), signal: None, at };
        self.exit = Some(exit);
        Ok(Some(exit))
    }

    /// An exit for when the OS could not tell us how the program ended.
    pub fn lost(&self) -> Exit {
        Exit { code: None, signal: None, at: Instant::now() }
    }

    /// CPU time of every process the job has ever held, and the peak memory of the biggest one.
    pub fn usage(&self) -> Usage {
        let mut usage = Usage::default();
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the buffer is a valid `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION` and the size passed is its size.
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectBasicAccountingInformation,
                std::ptr::from_mut(&mut accounting).cast(),
                size_of_u32::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            // The counters are in units of 100 nanoseconds.
            let ticks = accounting.TotalUserTime.saturating_add(accounting.TotalKernelTime);
            usage.cpu_s = Some(ticks as f64 / 10_000_000.0);
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // SAFETY: the buffer is a valid `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` and the size passed is its size.
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::from_mut(&mut limits).cast(),
                size_of_u32::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 {
            usage.peak_rss_bytes = Some(limits.PeakProcessMemoryUsed as u64);
        }
        usage
    }

    /// Terminates every process in the job. Windows has no gentle signal for a console program,
    /// so the grace period is not used.
    pub fn kill(&mut self, _grace: Option<Duration>) {
        // SAFETY: the job handle is valid while `self` lives. Failure means the job is already empty.
        unsafe {
            TerminateJobObject(self.job.0, 1);
        }
    }
}

/// The size of `T` as the `u32` the Windows API wants.
fn size_of_u32<T>() -> u32 {
    u32::try_from(size_of::<T>()).unwrap_or(u32::MAX)
}

/// A new job that kills its processes when its last handle closes.
fn new_job() -> io::Result<Handle> {
    // SAFETY: no security attributes and no name: an anonymous job owned by this process.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = Handle(raw);
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the buffer is a valid `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` and the size passed is its size.
    let ok = unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of_u32::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

/// Puts the suspended `child` in `job`, starts the thread that notes the instant it exits, then
/// resumes its only thread.
fn assign_watch_and_resume(job: &Handle, child: &Child) -> io::Result<Receiver<Instant>> {
    // SAFETY: both handles are valid: the job is owned by the caller, the process by `child`.
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let process = child.as_handle().try_clone_to_owned()?;
    let (send, exited) = mpsc::channel();
    // Ends when the program does: dropping the tree kills the job, so it never waits forever.
    thread::Builder::new().name("fa-sys-watcher".into()).spawn(move || {
        // SAFETY: `process` is an owned, valid process handle that stays open for the whole call.
        unsafe {
            WaitForSingleObject(process.as_raw_handle(), INFINITE);
        }
        let _ = send.send(Instant::now());
    })?;
    resume_threads(child.id())?;
    Ok(exited)
}

/// Resumes the threads of the suspended process `pid` (a new process has exactly one).
fn resume_threads(pid: u32) -> io::Result<()> {
    // SAFETY: a snapshot of the system's threads; the handle is checked and closed below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = Handle(snapshot);
    let mut entry = THREADENTRY32 { dwSize: size_of_u32::<THREADENTRY32>(), ..Default::default() };
    let mut resumed = false;
    // SAFETY: `entry` is a valid `THREADENTRY32` with `dwSize` set, valid for writes for the call.
    let mut more = unsafe { Thread32First(snapshot.0, &mut entry) } != 0;
    while more {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: opens a handle to a thread of the program we just started; it is closed right after.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                return Err(io::Error::last_os_error());
            }
            let thread = Handle(thread);
            // SAFETY: the thread handle is valid and has the suspend/resume right.
            if unsafe { ResumeThread(thread.0) } == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            resumed = true;
        }
        // SAFETY: as for `Thread32First`.
        more = unsafe { Thread32Next(snapshot.0, &mut entry) } != 0;
    }
    if resumed { Ok(()) } else { Err(io::Error::other("could not find the first thread of the new process")) }
}
