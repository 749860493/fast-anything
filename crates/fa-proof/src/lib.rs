//! fast-anything: the referee (checks, replay, fuzzing, A/B timing, verdict).
//!
//! This crate holds the judging material. Every comparison in it is read against a control (the
//! original against itself), because a verdict without a control proves nothing:
//!
//! - [`compare`]: are two answers of a function the same, under the `[compare]` rules?
//! - [`fuzz`]: new inputs made from recorded ones, on wire values.
//! - [`output`]: does a run print and write what the original does?
//! - [`dbstate`]: a SQLite database read and compared by content.
//! - [`scope`]: what a candidate may touch, and whether it looks at the referee.
//! - [`writes`]: did the run change the outside world the same way?
//! - [`session`]: one running harness.
//! - [`verdict`]: from checks and timings to a verdict and its reasons.
//!
//! Nothing here drives trees, git or timing runs: that is the referee's job, built on top of
//! these blocks.

mod b64;
pub mod compare;
pub mod dbstate;
pub mod fuzz;
pub mod output;
pub mod scope;
pub mod session;
pub mod verdict;
pub mod writes;
