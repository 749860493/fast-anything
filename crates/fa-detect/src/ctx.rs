//! Small helpers shared by the detectors: number formatting, ids, and the clean-up every finding
//! goes through before it leaves a detector.

use fa_core::finding::{Evidence, Finding, Location, PlayKind};
use fa_core::traits::DetectInput;
use fa_core::units::{ByteSize, Fraction, Seconds};
use fa_core::{Graph, Language, SymbolRef};

/// A duration the way people read it (`42.1ms`, `1.25s`).
pub(crate) fn secs(s: f64) -> String {
    Seconds(s.max(0.0)).human()
}

/// A share of the run (`4.2%`, `37%`).
pub(crate) fn pct(f: f64) -> String {
    Fraction(f.max(0.0)).human()
}

/// A size in bytes (`812 B`, `4.2 KB`, `380 MB`).
pub(crate) fn bytes(b: u64) -> String {
    ByteSize(b).human()
}

/// A whole number with thousands separators (`1,204`).
pub(crate) fn num(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// One label and value pair of evidence.
pub(crate) fn ev(label: &str, value: impl Into<String>) -> Evidence {
    Evidence::new(label, value)
}

/// `<detector>:<key>`.
pub(crate) fn make_id(detector: &str, key: &str) -> String {
    format!("{detector}:{key}")
}

/// A place in the source with a note on why it matters.
pub(crate) fn place(file: &str, line: u32, end_line: u32, note: impl Into<String>) -> Location {
    Location { file: file.to_string(), line, end_line: end_line.max(line), note: note.into() }
}

/// The definition line of the symbol `id`, as a location with `note`, when the code map knows it.
pub(crate) fn def_place(graph: &Graph, id: &str, note: impl Into<String>) -> Option<Location> {
    let (file, sym) = graph.find(id)?;
    Some(place(&file.path, sym.line, sym.end_line, note))
}

/// Cuts a raw example down to one readable line.
pub(crate) fn one_line(text: &str, max: usize) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        flat
    } else {
        let cut: String = flat.chars().take(max.saturating_sub(3)).collect();
        format!("{cut}...")
    }
}

/// The symbol `id` with its real definition line from the code map.
pub(crate) fn symbol_ref(graph: &Graph, id: &str) -> Option<SymbolRef> {
    let (file, sym) = graph.find(id)?;
    Some(SymbolRef::new(&file.path, &sym.name, sym.line))
}

/// `symbol` with its definition line taken from the code map (the map reads the source, so it
/// knows the line better than a profile does).
pub(crate) fn with_line(graph: &Graph, symbol: &SymbolRef) -> SymbolRef {
    symbol_ref(graph, &symbol.id()).unwrap_or_else(|| symbol.clone())
}

/// The language a file is written in, falling back to the first language the run saw.
pub(crate) fn language_of(input: &DetectInput<'_>, file: &str) -> Option<Language> {
    Language::from_path(file).or_else(|| input.profile.languages.first().copied())
}

/// Share of the run, between 0 and 1.
pub(crate) fn share(input: &DetectInput<'_>, seconds: f64) -> f64 {
    input.profile.share(seconds)
}

/// The cures of `wanted` that the project's configuration allows, in the order given. Detectors
/// build their estimate and text for the first one that is left.
pub(crate) fn allowed(input: &DetectInput<'_>, wanted: &[PlayKind]) -> Vec<PlayKind> {
    wanted.iter().copied().filter(|p| input.config.play_enabled(*p)).collect()
}

/// Every finding passes through here: numbers are finite, the range is ordered, and no saving is
/// promised beyond the time the finding touches.
pub(crate) fn finish(mut f: Finding) -> Finding {
    let clean = |v: f64| if v.is_finite() { v.max(0.0) } else { 0.0 };
    f.share = clean(f.share).min(1.0);
    f.estimate.high = clean(f.estimate.high).min(f.share);
    f.estimate.low = clean(f.estimate.low).min(f.estimate.high);
    f
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::finding::Estimate;

    #[test]
    fn numbers_get_thousands_separators() {
        assert_eq!(num(0), "0");
        assert_eq!(num(312), "312");
        assert_eq!(num(1204), "1,204");
        assert_eq!(num(12_345_678), "12,345,678");
    }

    #[test]
    fn one_line_flattens_and_cuts() {
        assert_eq!(one_line("select *\n   from  t", 40), "select * from t");
        assert_eq!(one_line("abcdefghij", 6), "abc...");
    }

    #[test]
    fn finish_keeps_the_range_inside_the_share() {
        let f = finish(Finding {
            share: 0.2,
            estimate: Estimate { low: 0.5, high: f64::NAN, ..Estimate::default() },
            ..Finding::default()
        });
        assert_eq!((f.estimate.low, f.estimate.high), (0.0, 0.0));
        let g = finish(Finding {
            share: 0.2,
            estimate: Estimate { low: 0.1, high: 0.9, ..Estimate::default() },
            ..Finding::default()
        });
        assert_eq!((g.estimate.low, g.estimate.high), (0.1, 0.2));
    }
}
