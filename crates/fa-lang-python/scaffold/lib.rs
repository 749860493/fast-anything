//! The native part of this project: Python extension module `_fast_native`.
//!
//! Add one `#[pyfunction]` per hot function that moves to Rust and list it in the module function at
//! the bottom. Rules that keep the port safe:
//!   * take big data as `&[u8]` / `bytes` (the buffer protocol), not as a Python list of numbers: crossing
//!     the boundary once per element costs more than the work saved;
//!   * release the interpreter lock around long pure loops with `py.detach(|| ...)`;
//!   * return the same types, raise the same exception types with the same messages as the Python original.

use pyo3::prelude::*;

/// The version of this crate. Lets Python code (and tests) check that the module really loaded.
#[pyfunction]
fn native_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[pymodule]
fn _fast_native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(native_version, module)?)?;
    Ok(())
}
