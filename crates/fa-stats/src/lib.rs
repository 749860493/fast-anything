//! fast-anything: the statistics behind every timing verdict.
//!
//! Pure functions, no I/O, no clock, and deterministic: every random choice comes from a seed the
//! caller passes, so the same numbers and the same seed always give the same verdict, on every
//! platform (index draws use a fixed 32-bit width, not the pointer width).
//!
//! - [`median`], [`mean`], [`quantile`], [`mad`] and [`Summary`]: plain descriptions of a set of runs.
//! - [`bootstrap_ratio`] and [`noise`]: how sure a ratio of medians is, and how far two runs of the
//!   same code drift apart on their own.
//! - [`decide`] and [`ab_result`]: faster, slower or the same, beyond both the noise and the gain
//!   worth having. [`Decision::judged`] and [`was_judged`] say whether a `Same` is a finding or
//!   only "could not tell". [`memory_decide`] does the same job for peak memory.
//! - [`interleave`] and [`interleave_seeded`]: the order to take the runs in.
//! - [`saved_share`] and [`combine_saved`]: what a part of the program is worth to the whole.
//!
//! Times are seconds as `f64`, finite and above zero. Anything else is "cannot tell", never a guess:
//! [`decide`] leaves such runs out and counts them; the ratio functions return NaN.

mod bootstrap;
mod describe;
mod schedule;
mod share;
mod verdict;

pub use bootstrap::{Interval, NOISE_FLOOR, RESAMPLES, bootstrap_ratio, noise};
pub use describe::{Summary, mad, mean, median, quantile, summarize};
pub use schedule::{Side, interleave, interleave_seeded};
pub use share::{combine_saved, saved_share};
pub use verdict::{Decision, MIN_RUNS, ab_result, decide, memory_decide, was_judged};
