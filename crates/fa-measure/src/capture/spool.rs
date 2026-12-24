//! Keep a file offset per recording. A single input with thousands of nested
//! objects can expand to several MB in memory. Selecting and splitting a
//! sample never requires the decoded payloads of two calls at the same time.
use anyhow::{Context as _, Result};
use fa_core::capture::{Case, CaseOrigin, write_case_stream};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) trait Sample: Clone {
    fn usable(&self) -> bool;
    fn input_key(&self) -> String;
    fn origin(&self) -> CaseOrigin;
    fn raised(&self) -> bool;
    fn number(&mut self, id: String);
}
#[cfg(test)]
impl Sample for Case {
    fn usable(&self) -> bool {
        Case::usable(self)
    }
    fn input_key(&self) -> String {
        self.input_hash()
    }
    fn origin(&self) -> CaseOrigin {
        self.origin
    }
    fn raised(&self) -> bool {
        self.raised.is_some()
    }
    fn number(&mut self, id: String) {
        self.id = id;
    }
}
#[derive(Clone, Debug)]
pub(super) struct Record {
    path: Arc<PathBuf>,
    offset: u64,
    length: usize,
    id: String,
    pub target: String,
    pub origin: CaseOrigin,
    key: Option<String>,
    raised: bool,
    pub mutates: bool,
    pub effects: bool,
}
impl Sample for Record {
    fn usable(&self) -> bool {
        self.key.is_some()
    }
    fn input_key(&self) -> String {
        self.key.clone().unwrap_or_default()
    }
    fn origin(&self) -> CaseOrigin {
        self.origin
    }
    fn raised(&self) -> bool {
        self.raised
    }
    fn number(&mut self, id: String) {
        self.id = id;
    }
}

pub(super) fn index(path: &Path, rows: &mut Vec<Record>) -> Result<()> {
    let source = Arc::new(path.to_owned());
    let mut input = BufReader::new(File::open(path).with_context(|| format!("opening {}", path.display()))?);
    let mut offset = 0;
    let mut line = Vec::new();
    loop {
        line.clear();
        let length = input.read_until(b'\n', &mut line)?;
        if length == 0 {
            break;
        }
        let from = offset;
        offset += length as u64;
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let case: Case = serde_json::from_slice(&line)
            .with_context(|| format!("invalid case at byte {from} in {}", path.display()))?;
        rows.push(Record {
            path: source.clone(),
            offset: from,
            length,
            id: String::new(),
            key: case.usable().then(|| case.input_hash()),
            raised: case.raised.is_some(),
            mutates: case.args_after.is_some() || case.kwargs_after.is_some() || case.this_after.is_some(),
            effects: case.has_effects(),
            origin: case.origin,
            target: case.target,
        });
    }
    Ok(())
}

pub(super) fn write(path: &Path, rows: Vec<Record>) -> Result<()> {
    let mut current: Option<(Arc<PathBuf>, BufReader<File>)> = None;
    let mut bytes = Vec::new();
    write_case_stream(
        path,
        rows.into_iter().map(|record| {
            if current.as_ref().is_none_or(|(name, _)| name != &record.path) {
                current = Some((record.path.clone(), BufReader::new(File::open(&*record.path)?)))
            }
            let (_, reader) = current.as_mut().context("missing recording file")?;
            reader.seek(SeekFrom::Start(record.offset))?;
            bytes.resize(record.length, 0);
            reader.read_exact(&mut bytes)?;
            let mut case: Case = serde_json::from_slice(&bytes)?;
            // A test script may have changed a recording from an earlier process.
            anyhow::ensure!(
                case.target == record.target && case.usable() && case.input_hash() == record.input_key(),
                "a recording changed while collecting inputs"
            );
            case.id = record.id;
            case.origin = record.origin;
            Ok(case)
        }),
    )
}
