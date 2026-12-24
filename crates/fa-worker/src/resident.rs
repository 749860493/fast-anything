//! Private streaming protocol for checkpoints in one service process.
use fa_sys::resident::Monitor;
use std::io::{self, BufRead, Read, Write};

pub(super) fn run() -> io::Result<()> {
    let mut args = std::env::args_os().skip(2);
    let pid = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&pid| pid != 0 && args.next().is_none())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let process = Monitor::start(pid).ok_or_else(|| io::Error::other("process counter unavailable"))?;
    serve(process, io::stdin().lock(), io::stdout().lock())
}

fn serve(mut process: Monitor, mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    const REQUEST: &[u8] = b"sample\n";
    let mut command = Vec::with_capacity(REQUEST.len());
    loop {
        command.clear();
        if (&mut input).take(REQUEST.len() as u64).read_until(b'\n', &mut command)? == 0 {
            return Ok(());
        }
        if command != REQUEST {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let sample = process.sample().ok_or_else(|| io::Error::other("process counter unavailable"))?;
        let row = serde_json::json!({"bytes":sample.bytes,"counter":sample.counter});
        writeln!(output, "{row}")?;
        output.flush()?;
    }
}

#[cfg(all(test, any(windows, target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn only_complete_requests_generate_replies() {
        let open = || Monitor::start(std::process::id()).unwrap();
        let mut output = Vec::new();
        serve(open(), &b"sample\nsample\n"[..], &mut output).unwrap();
        let lines = String::from_utf8(output).unwrap();
        assert_eq!(lines.lines().count(), 2);
        for line in lines.lines() {
            let row: serde_json::Value = serde_json::from_str(line).unwrap();
            assert!(row["bytes"].as_u64().unwrap() > 0);
            assert_eq!(row["counter"], if cfg!(windows) { "private" } else { "rss" });
        }
        for invalid in ["sample", "sample\r\n", "sample more\n", "x\n", "\n"] {
            let mut output = Vec::new();
            assert!(serve(open(), invalid.as_bytes(), &mut output).is_err());
            assert!(output.is_empty());
        }
    }
}
