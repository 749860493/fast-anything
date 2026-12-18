//! `cargo install fast-anything` installs this. Fast Anything itself ships on npm, so the command runs the npm
//! release with the same version as this crate and hands it the arguments, the folder and the terminal.

use std::process::{Command, ExitCode};

const PACKAGE: &str = concat!("@el4cteo/fast-anything@", env!("CARGO_PKG_VERSION"));

fn main() -> ExitCode {
    let npx = if cfg!(windows) { "npx.cmd" } else { "npx" };
    match Command::new(npx).args(["--yes", PACKAGE]).args(std::env::args_os().skip(1)).status() {
        Ok(status) => ExitCode::from(status.code().and_then(|c| u8::try_from(c).ok()).unwrap_or(1)),
        Err(e) => {
            eprintln!("fast-anything: cannot start npx: {e}\nInstall Node 24.14 or newer from https://nodejs.org");
            ExitCode::from(127)
        }
    }
}
