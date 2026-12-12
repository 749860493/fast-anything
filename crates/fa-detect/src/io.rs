//! Outside calls (queries, requests) that happen inside a loop, grouped by the function a fix has
//! to preserve. Shared by the `n-plus-one` and `repeated-io` detectors.

use crate::ctx::{place, with_line};
use fa_core::SymbolRef;
use fa_core::finding::Location;
use fa_core::graph::{SmellKind, Symbol};
use fa_core::profile::{IoGroup, IoKind};
use fa_core::traits::DetectInput;
use std::collections::BTreeMap;

/// The outside calls one target function is responsible for, from one loop.
#[derive(Debug)]
pub(crate) struct Bundle<'a> {
    /// The function that contains the loop (outermost first, so this is what a fix must preserve).
    pub target: SymbolRef,
    /// The function whose line makes the call.
    pub site: SymbolRef,
    /// The loop is in the site function itself, not in a caller.
    pub in_site: bool,
    /// The probe said which line makes the calls, so the loop around that line is certain. When
    /// it did not, the loop was inferred from the function's other marks.
    pub line_known: bool,
    /// The qualifying groups, the one with the most time first.
    pub groups: Vec<&'a IoGroup>,
    pub locations: Vec<Location>,
}

impl Bundle<'_> {
    /// The group with the most time: it names the kind of call and the count.
    pub fn primary(&self) -> &IoGroup {
        self.groups[0]
    }

    pub fn total_s(&self) -> f64 {
        self.groups.iter().map(|g| g.total_s).sum()
    }

    /// How many outside calls the whole bundle makes.
    pub fn count(&self) -> u64 {
        self.groups.iter().map(|g| g.count).sum()
    }

    /// How many different parameter sets the bundle saw, when every group says.
    pub fn distinct(&self) -> Option<u64> {
        self.groups.iter().map(|g| g.distinct).sum()
    }

    /// Plain words for the bundle's calls: the kind's own words when every group is of one kind,
    /// the general ones when Sql and Http are mixed.
    pub fn words(&self) -> (&'static str, &'static str, &'static str) {
        let kind = self.primary().kind;
        if self.groups.iter().all(|g| g.kind == kind) { words(kind) } else { words(IoKind::Other) }
    }
}

/// Where the loop is, for one group of outside calls.
struct Hit {
    target: SymbolRef,
    site: SymbolRef,
    in_site: bool,
    line_known: bool,
    locations: Vec<Location>,
}

fn line_in_loop(sym: &Symbol, line: u32) -> Option<(u32, u32)> {
    if let Some(l) = sym.loops.iter().filter(|l| l.line <= line && line <= l.end_line).max_by_key(|l| l.depth) {
        return Some((l.line, l.end_line));
    }
    let shown = sym.calls.iter().any(|c| c.line == line && c.loop_depth >= 1)
        || sym.smells.iter().any(|s| s.line == line && matches!(s.kind, SmellKind::IoInLoop | SmellKind::AwaitInLoop));
    shown.then_some((line, line))
}

/// The loop and the line of an outside call inside it, for a function whose profile gave no line:
/// the first `IoInLoop` or `AwaitInLoop` smell, else the first call in a loop that is not a
/// project function (a project call is not an outside call).
fn loop_without_line(sym: &Symbol) -> Option<(u32, u32, u32)> {
    let line = sym
        .smells
        .iter()
        .find(|s| matches!(s.kind, SmellKind::IoInLoop | SmellKind::AwaitInLoop))
        .map(|s| s.line)
        .or_else(|| sym.calls.iter().find(|c| c.loop_depth >= 1 && c.resolved.is_none()).map(|c| c.line))?;
    let (from, to) = line_in_loop(sym, line).unwrap_or((line, line));
    Some((from, to, line))
}

fn hit_for(input: &DetectInput<'_>, g: &IoGroup) -> Option<Hit> {
    let site = g.site.as_ref()?;
    let id = site.id();
    let (file, sym) = input.graph.find(&id)?;
    let site_ref = with_line(input.graph, site);
    let noun = match g.kind {
        IoKind::Sql => "asks the database",
        IoKind::Http => "calls the server",
        _ => "waits on the outside world",
    };
    if let Some(line) = g.site_line
        && let Some((from, to)) = line_in_loop(sym, line)
    {
        let mut locations = Vec::new();
        if to > from {
            locations.push(place(&file.path, from, to, "the loop"));
        }
        locations.push(place(&file.path, line, line, format!("`{}` {noun} here, once per pass", sym.name)));
        return Some(Hit { target: site_ref.clone(), site: site_ref, in_site: true, line_known: true, locations });
    }
    // The probe did not say which line made the calls: when the function itself marks an outside
    // call inside a loop (a smell, or a call that is not a project function), that is the loop.
    if g.site_line.is_none()
        && let Some((from, to, call_line)) = loop_without_line(sym)
    {
        let mut locations = Vec::new();
        if to > from {
            locations.push(place(&file.path, from, to, "the loop"));
        }
        locations.push(place(
            &file.path,
            call_line,
            call_line,
            format!("`{}` {noun} from inside this loop (the exact line was not recorded)", sym.name),
        ));
        return Some(Hit { target: site_ref.clone(), site: site_ref, in_site: true, line_known: false, locations });
    }
    // The site is not looping itself: look for a project caller that calls it from inside a loop.
    let mut best: Option<(String, u32, f64)> = None;
    for (caller_id, call) in input.graph.callers(&id) {
        if call.loop_depth == 0 || caller_id == id {
            continue;
        }
        let total = input.profile.function(&caller_id).map_or(0.0, |f| f.total_s);
        if best.as_ref().is_none_or(|(_, _, t)| total > *t) {
            best = Some((caller_id, call.line, total));
        }
    }
    let (caller_id, call_line, _) = best?;
    let caller = crate::ctx::symbol_ref(input.graph, &caller_id)?;
    let mut locations =
        vec![place(&caller.file, call_line, call_line, format!("`{}` is called from inside a loop here", sym.name))];
    if let Some(line) = g.site_line {
        locations.push(place(&file.path, line, line, format!("`{}` {noun} here", sym.name)));
    }
    Some(Hit { target: caller, site: site_ref, in_site: false, line_known: g.site_line.is_some(), locations })
}

/// The groups that pass `keep` and sit inside a loop, bundled per target. Ordered by target id.
pub(crate) fn bundles<'a>(input: &DetectInput<'a>, keep: impl Fn(&IoGroup) -> bool) -> Vec<Bundle<'a>> {
    let mut by_target: BTreeMap<String, Bundle<'a>> = BTreeMap::new();
    for g in input.profile.io.iter().filter(|g| keep(g)) {
        let Some(hit) = hit_for(input, g) else { continue };
        let bundle = by_target.entry(hit.target.id()).or_insert_with(|| Bundle {
            target: hit.target.clone(),
            site: hit.site.clone(),
            in_site: hit.in_site,
            line_known: hit.line_known,
            groups: Vec::new(),
            locations: Vec::new(),
        });
        bundle.in_site &= hit.in_site;
        bundle.line_known &= hit.line_known;
        bundle.groups.push(g);
        for loc in hit.locations {
            if !bundle.locations.contains(&loc) {
                bundle.locations.push(loc);
            }
        }
    }
    let mut out: Vec<Bundle<'a>> = by_target.into_values().collect();
    for b in &mut out {
        b.groups.sort_by(|x, y| y.total_s.total_cmp(&x.total_s));
        let primary_site = b.primary().site.clone();
        if let Some(site) = primary_site {
            b.site = with_line(input.graph, &site);
        }
    }
    out
}

/// Plain words for one kind of outside call: (singular, plural, what it waits for).
pub(crate) fn words(kind: IoKind) -> (&'static str, &'static str, &'static str) {
    match kind {
        IoKind::Sql => ("database query", "database queries", "the database"),
        IoKind::Http => ("web request", "web requests", "the server"),
        IoKind::Sleep => ("sleep", "sleeps", "the clock"),
        _ => ("outside call", "outside calls", "the outside world"),
    }
}
