//! The last step of a proof: from what was checked and what was timed to keep, drop or inconclusive.
//!
//! [`conclude`] is a pure function: it measures nothing and runs nothing. The rules, strongest
//! first:
//!
//! 1. A check that failed drops the candidate. A check the plan requires that could not run drops
//!    it too, for each result on its own: a pass for one target does not stand in for a skip on
//!    another. A check that could not run is never a pass.
//! 2. The candidate must be measurably better at what the plan is for (less time, or less memory),
//!    by at least the bar of the plan (the noise and the minimum gain), whatever `standing` says,
//!    and no timed workload may be measurably slower.
//! 3. A candidate that would be kept, but whose evidence is thin (any check that ran and could not
//!    tell, a planted-bug check whose bugs the cases did not catch, or no check that passed at all),
//!    is inconclusive, not kept.
//! 4. Otherwise it is kept, with the numbers that earned it.

use fa_core::config::ProofConfig;
use fa_core::proof::{AbResult, CheckKind, CheckResult, Outcome, Standing, Verdict};
use fa_core::traits::{ProofGoal, ProofPlan};

/// Most reasons returned.
const MAX_REASONS: usize = 8;
/// Longest check detail quoted in a reason, in characters.
const DETAIL_CUT: usize = 400;

/// The checks whose "could not tell" is about how much a pass is worth. The others, when they could
/// not tell, simply do not count as a pass.
const THIN_KINDS: [CheckKind; 7] = [
    CheckKind::Planted,
    CheckKind::Coverage,
    CheckKind::Replay,
    CheckKind::Fuzz,
    CheckKind::Output,
    CheckKind::State,
    CheckKind::Writes,
];

/// What the timing on the task's own workload says.
enum Gain {
    /// Better by enough, with the sentence to show for it.
    Real(String),
    /// Cannot tell, with why.
    Unclear(String),
    /// Measurably not good enough, with why.
    Lacking(String),
}

/// The share of time saved, or the memory used, as a person reads it: `2%`, `0.5%`, `38%`.
fn pct(share: f64) -> String {
    let value = share * 100.0;
    if value.abs() >= 1.0 || value == 0.0 { format!("{value:.0}%") } else { format!("{value:.1}%") }
}

fn cut(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() <= DETAIL_CUT {
        text.to_string()
    } else {
        format!("{}…", text.chars().take(DETAIL_CUT - 1).collect::<String>())
    }
}

/// The name of a check in a sentence: its kind, with what it ran in brackets when that adds something.
fn called(check: &CheckResult) -> String {
    let label = check.kind.label();
    if check.name.is_empty() || check.name == label {
        label.to_string()
    } else if check.kind == CheckKind::Extra {
        check.name.clone()
    } else {
        format!("{label} ({})", check.name)
    }
}

fn label_of(kind: CheckKind) -> &'static str {
    kind.label()
}

/// The ratio the speedup has to clear: past the noise, and past the gain worth having.
fn bar(noise: f64, min_gain: f64) -> f64 {
    let wanted = if min_gain.is_nan() || min_gain >= 1.0 {
        f64::INFINITY
    } else if min_gain <= 0.0 {
        1.0
    } else {
        1.0 / (1.0 - min_gain)
    };
    (1.0 + noise).max(wanted)
}

fn speed(ab: &AbResult) -> String {
    format!(
        "{:.2}x as fast, 95% sure between {:.2}x and {:.2}x, with {} of noise on this machine",
        ab.speedup,
        ab.ci_low,
        ab.ci_high,
        pct(ab.noise)
    )
}

fn time_gain(ab: &AbResult, min_gain: f64) -> Gain {
    if !fa_stats::was_judged(ab) {
        return Gain::Unclear(
            "the timing could not be judged (too few usable runs), so there is no gain to show".to_string(),
        );
    }
    match ab.standing {
        Standing::Faster => {
            let needed = bar(ab.noise, min_gain);
            if ab.ci_low > needed {
                Gain::Real(format!("it saves {} of the time: {}", pct(ab.gain()), speed(ab)))
            } else if ab.ci_high < needed {
                Gain::Lacking(format!(
                    "it is faster, but not by enough: at best {:.2}x as fast, and it had to be more than {needed:.2}x ({} of noise on this machine)",
                    ab.ci_high,
                    pct(ab.noise)
                ))
            } else {
                Gain::Unclear(format!(
                    "it looks faster, but not clearly beyond what was asked: {}, and it had to be more than {needed:.2}x",
                    speed(ab)
                ))
            }
        }
        Standing::Slower => Gain::Lacking(format!("it is slower: {}", speed(ab))),
        Standing::Same => {
            let needed = bar(ab.noise, min_gain);
            if ab.ci_high < needed {
                Gain::Lacking(format!(
                    "it is not fast enough: at best {:.2}x as fast, and it had to be more than {needed:.2}x ({} of noise on this machine)",
                    ab.ci_high,
                    pct(ab.noise)
                ))
            } else {
                Gain::Unclear(format!(
                    "the runs are too noisy to tell if it is faster ({:.2}x, 95% sure between {:.2}x and {:.2}x, with {} of noise)",
                    ab.speedup,
                    ab.ci_low,
                    ab.ci_high,
                    pct(ab.noise)
                ))
            }
        }
    }
}

fn memory_gain(ab: &AbResult, min_gain: f64) -> Gain {
    if ab.standing == Standing::Slower && fa_stats::was_judged(ab) {
        return Gain::Lacking(format!("it makes the workload slower: {}", speed(ab)));
    }
    let Some(ratio) = ab.memory_ratio.filter(|r| r.is_finite() && *r > 0.0) else {
        return Gain::Unclear("memory could not be measured, so there is no gain to show".to_string());
    };
    let wanted = 1.0 - min_gain.clamp(0.0, 1.0);
    let used = pct(ratio);
    if ratio <= wanted {
        return Gain::Real(format!("it uses {used} of the memory the original uses ({} less)", pct(1.0 - ratio)));
    }
    // the readings are medians with no interval: the time noise stands in for how far to trust them
    let slack = if ab.noise > 0.0 { ab.noise } else { 0.02 };
    if ratio <= wanted + slack {
        Gain::Unclear(format!(
            "memory use is too close to the bar to tell: {used} of the original's, and it had to be {} or less",
            pct(wanted)
        ))
    } else {
        Gain::Lacking(format!(
            "it does not use enough less memory: {used} of the original's, and it had to be {} or less",
            pct(wanted)
        ))
    }
}

/// What the recorded and generated calls showed, as one sentence each.
fn agreement(checks: &[CheckResult], kind: CheckKind, what: &str) -> Option<String> {
    let (mut total, mut passed) = (0_u64, 0_u64);
    for c in checks.iter().filter(|c| c.kind == kind && c.outcome == Outcome::Pass) {
        if let Some(counts) = c.counts {
            total += u64::from(counts.total.saturating_sub(counts.skipped));
            passed += u64::from(counts.passed);
        }
    }
    (total > 0).then(|| format!("{passed} of {total} {what} gave what the original gives"))
}

fn planted_line(checks: &[CheckResult]) -> Option<String> {
    let (mut total, mut caught) = (0_u64, 0_u64);
    for c in checks.iter().filter(|c| c.kind == CheckKind::Planted) {
        if let Some(counts) = c.counts {
            total += u64::from(counts.total);
            caught += u64::from(counts.passed);
        }
    }
    (total > 0).then(|| format!("the cases caught {caught} of {total} planted bugs"))
}

/// Whether a planted-bug check caught none of the bugs planted: a pass on those cases proves little.
fn catches_nothing(check: &CheckResult) -> bool {
    check.kind == CheckKind::Planted && check.counts.is_some_and(|c| c.total > 0 && c.passed == 0)
}

/// Why a check that ran and could not tell makes the evidence thin.
fn thin_reason(check: &CheckResult) -> String {
    if check.kind == CheckKind::Planted
        && let Some(counts) = check.counts.filter(|c| c.total > 0)
    {
        let caught = if counts.passed == 0 { "none".to_string() } else { format!("only {}", counts.passed) };
        return format!(
            "the recorded calls caught {caught} of {} planted bugs: a pass on them proves little",
            counts.total
        );
    }
    let name = called(check);
    let worth =
        if THIN_KINDS.contains(&check.kind) { "a pass on it proves little" } else { "it cannot count as a pass" };
    if check.detail.trim().is_empty() {
        format!("the {name} check ran and could not tell, so {worth}")
    } else {
        format!("the {name} check could not tell, so {worth}: {}", cut(&check.detail))
    }
}

/// Decides what happens to a candidate from the checks that ran and the timings taken.
///
/// `timings[0]` is the task's own workload; the others are workloads the fix must not slow down.
/// The `plan` says what the fix is for and which checks it requires; `config` supplies the minimum
/// gain when the plan has none. Returns the verdict and at most eight plain reasons, most important
/// first. See the module notes for the rules; in short:
///
/// - **Drop**: a check failed (earliest in pipeline order first); a required check could not run
///   (any one result of that kind that is a skip, or no result at all);
///   the candidate is measurably slower, or measurably not better by enough (the interval's high end
///   is under the bar `max(1 + noise, 1 / (1 - min_gain))`); another workload got slower.
/// - **Inconclusive**: nothing failed but the timing cannot tell (too noisy, or not judged, or the
///   workload was not timed at all, or it looks faster without clearing the bar), or a check that
///   ran could not tell (any kind; a memory check only when memory growth is not allowed), or the
///   cases caught none of the planted bugs, or no check passed.
/// - **Keep**: none of the above, with the gain, how many calls agreed and how many planted bugs
///   were caught.
///
/// With the memory goal, the candidate must use at most `1 - min_gain` of the original's memory
/// while not being measurably slower. Memory readings have no interval, so the time noise is used as
/// the margin: a reading within that margin of the bar is inconclusive, farther off it is a drop.
pub fn conclude(
    plan: &ProofPlan,
    config: &ProofConfig,
    checks: &[CheckResult],
    timings: &[AbResult],
) -> (Verdict, Vec<String>) {
    let mut drops: Vec<String> = Vec::new();
    let mut unclear: Vec<String> = Vec::new();
    let min_gain = plan.min_gain.map_or(config.min_gain.0, |f| f.0);

    // 1. a failed check, whatever else is true
    let mut ordered: Vec<&CheckResult> = checks.iter().collect();
    ordered.sort_by_key(|c| c.kind);
    for c in ordered.iter().filter(|c| c.outcome == Outcome::Fail) {
        let detail = if c.detail.trim().is_empty() { "it gave no details".to_string() } else { cut(&c.detail) };
        drops.push(format!("the {} check failed: {detail}", called(c)));
    }

    // 1b. a required check that did not run, or ran and could not tell
    let mut required: Vec<CheckKind> = plan.required.clone();
    required.sort();
    required.dedup();
    for kind in required {
        let of_kind: Vec<&CheckResult> = checks.iter().filter(|c| c.kind == kind).collect();
        if of_kind.is_empty() {
            if !(kind == CheckKind::Timing && !timings.is_empty()) {
                drops.push(format!("{} is required for this fix and could not run: it did not run", label_of(kind)));
            }
            continue;
        }
        // every result counts: a pass for one target does not stand in for another that could not run
        for c in of_kind {
            match c.outcome {
                Outcome::Skip if kind == CheckKind::Timing && !timings.is_empty() => {
                    // the timings themselves are the check: they are read below
                }
                Outcome::Skip => {
                    let detail = if c.detail.trim().is_empty() { "it did not run".to_string() } else { cut(&c.detail) };
                    let what = if c.name.is_empty() || c.name == kind.label() || kind == CheckKind::Extra {
                        label_of(kind).to_string()
                    } else {
                        called(c)
                    };
                    drops.push(format!("{what} is required for this fix and could not run: {detail}"));
                }
                Outcome::Inconclusive => {
                    let reason = thin_reason(c);
                    if !unclear.contains(&reason) {
                        unclear.push(reason);
                    }
                }
                Outcome::Pass | Outcome::Fail => {}
            }
        }
    }

    // 2. the gain
    let first = timings.first();
    let mut kept_candidate = false;
    let mut gain_line: Option<String> = None;
    match (plan.goal, first) {
        (_, None) => {
            if !plan.required.contains(&CheckKind::Timing) {
                unclear.push("the workload was not timed, so there is no gain to show".to_string());
            }
        }
        (ProofGoal::Time, Some(ab)) => match time_gain(ab, min_gain) {
            Gain::Real(line) => {
                kept_candidate = true;
                gain_line = Some(line);
            }
            Gain::Unclear(line) => unclear.push(line),
            Gain::Lacking(line) => drops.push(line),
        },
        (ProofGoal::Memory, Some(ab)) => match memory_gain(ab, min_gain) {
            Gain::Real(line) => {
                kept_candidate = true;
                gain_line = Some(line);
            }
            Gain::Unclear(line) => unclear.push(line),
            Gain::Lacking(line) => drops.push(line),
        },
    }
    // 2b. no other workload may get slower
    for ab in timings.iter().skip(1) {
        if ab.standing == Standing::Slower && fa_stats::was_judged(ab) {
            let name = if ab.workload.is_empty() { "another workload" } else { ab.workload.as_str() };
            drops.push(format!("it makes workload {name} slower: {}", speed(ab)));
        }
    }

    if !drops.is_empty() {
        drops.truncate(MAX_REASONS);
        return (Verdict::Drop, drops);
    }

    // 3. thin evidence: a check that ran and could not tell is never a pass, and neither is a
    // planted-bug check whose bugs the cases did not catch, whatever it was marked
    if kept_candidate {
        for c in checks.iter().filter(|c| c.outcome == Outcome::Inconclusive || catches_nothing(c)) {
            if c.kind == CheckKind::Memory && plan.allow_memory_growth && c.outcome == Outcome::Inconclusive {
                continue;
            }
            let reason = thin_reason(c);
            if !unclear.contains(&reason) {
                unclear.push(reason);
            }
        }
        if !checks.iter().any(|c| c.outcome == Outcome::Pass) {
            unclear.push("no check passed, so nothing shows that the candidate behaves like the original".to_string());
        }
    }
    if !unclear.is_empty() || !kept_candidate {
        if unclear.is_empty() {
            unclear.push("the gain could not be shown".to_string());
        }
        unclear.truncate(MAX_REASONS);
        return (Verdict::Inconclusive, unclear);
    }

    // 4. keep, with what earned it
    let mut reasons: Vec<String> = Vec::new();
    reasons.extend(gain_line);
    reasons.extend(agreement(checks, CheckKind::Replay, "recorded calls"));
    reasons.extend(agreement(checks, CheckKind::Fuzz, "generated calls"));
    reasons.extend(planted_line(checks));
    let passed: Vec<&str> = {
        let mut kinds: Vec<CheckKind> = checks
            .iter()
            .filter(|c| {
                c.outcome == Outcome::Pass
                    && !matches!(c.kind, CheckKind::Replay | CheckKind::Fuzz | CheckKind::Planted)
            })
            .map(|c| c.kind)
            .collect();
        kinds.sort();
        kinds.dedup();
        kinds.into_iter().map(label_of).collect()
    };
    if !passed.is_empty() {
        reasons.push(format!("these checks passed: {}", passed.join(", ")));
    }
    let mut skipped: Vec<CheckKind> = checks.iter().filter(|c| c.outcome == Outcome::Skip).map(|c| c.kind).collect();
    skipped.sort();
    skipped.dedup();
    if !skipped.is_empty() {
        let names: Vec<&str> = skipped.into_iter().map(label_of).collect();
        reasons.push(format!("these checks did not apply or did not run, and were not needed: {}", names.join(", ")));
    }
    reasons.truncate(MAX_REASONS);
    (Verdict::Keep, reasons)
}

#[cfg(test)]
mod tests;
