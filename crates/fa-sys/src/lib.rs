//! fast-anything: processes, git and the file system.
//!
//! - [`proc`]: run programs in their own process tree, with timeouts, bounded output, CPU time and
//!   peak memory.
//! - [`git`]: everything through the `git` command line, never touching the user's branch, index
//!   or files unless a function says so.
//! - [`fs`]: atomic writes, hashes, links, locks and glob matching.
//!
//! This is the only v2 crate that uses `unsafe`: the Job Object and junction calls on Windows and
//! the signal and `wait4` calls on Unix, each in its own module with a safety note per block.

pub mod fs;
pub mod git;
pub mod gpu;
pub mod proc;
pub mod resident;

mod glob;
#[cfg(windows)]
mod junction;
