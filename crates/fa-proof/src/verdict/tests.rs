use super::*;
use fa_core::proof::Counts;
use fa_core::protocol::ReplayMode;
use fa_core::units::Fraction;

fn plan(required: &[CheckKind]) -> ProofPlan {
    ProofPlan {
        goal: ProofGoal::Time,
        required: required.to_vec(),
        replay: ReplayMode::Pure,
        fuzz: true,
        min_gain: None,
        allow_memory_growth: false,
        regroups_writes: false,
    }
}

fn config() -> ProofConfig {
    ProofConfig::default() // a 3% minimum gain
}

fn check(kind: CheckKind, outcome: Outcome, detail: &str) -> CheckResult {
    CheckResult::new(kind, "", outcome, detail)
}

fn counted(kind: CheckKind, outcome: Outcome, total: u32, passed: u32) -> CheckResult {
    let mut c = check(kind, outcome, "");
    c.counts = Some(Counts { total, passed, failed: total - passed, ..Counts::default() });
    c
}

fn ab(workload: &str, speedup: f64, low: f64, high: f64, noise: f64, standing: Standing) -> AbResult {
    AbResult {
        workload: workload.to_string(),
        speedup,
        ci_low: low,
        ci_high: high,
        noise,
        standing,
        ..AbResult::default()
    }
}

fn faster() -> AbResult {
    ab("main", 1.5, 1.4, 1.6, 0.02, Standing::Faster)
}

fn passing() -> Vec<CheckResult> {
    vec![
        check(CheckKind::Tests, Outcome::Pass, ""),
        counted(CheckKind::Replay, Outcome::Pass, 40, 40),
        counted(CheckKind::Fuzz, Outcome::Pass, 200, 200),
        counted(CheckKind::Planted, Outcome::Pass, 8, 8),
    ]
}

fn judge(plan: &ProofPlan, checks: &[CheckResult], timings: &[AbResult]) -> (Verdict, Vec<String>) {
    let out = conclude(plan, &config(), checks, timings);
    assert!(out.1.len() <= 8 && !out.1.is_empty(), "{out:?}");
    out
}

// ------------------------------------------------------------------------------------- keep

#[test]
fn everything_passing_and_clearly_faster_is_kept_with_the_numbers() {
    let (verdict, reasons) = judge(&plan(&[CheckKind::Tests, CheckKind::Timing]), &passing(), &[faster()]);
    assert_eq!(verdict, Verdict::Keep);
    assert_eq!(
        reasons[0],
        "it saves 33% of the time: 1.50x as fast, 95% sure between 1.40x and 1.60x, with 2% of noise on this machine"
    );
    assert!(reasons.contains(&"40 of 40 recorded calls gave what the original gives".to_string()), "{reasons:?}");
    assert!(reasons.contains(&"200 of 200 generated calls gave what the original gives".to_string()));
    assert!(reasons.contains(&"the cases caught 8 of 8 planted bugs".to_string()));
    assert!(reasons.iter().any(|r| r == "these checks passed: tests"), "{reasons:?}");
}

#[test]
fn skipped_checks_that_are_not_required_do_not_stop_a_keep_but_are_named() {
    let mut checks = passing();
    checks.push(check(CheckKind::Writes, Outcome::Skip, "no writes recorded"));
    checks.push(check(CheckKind::Typecheck, Outcome::Skip, "no type checker"));
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Keep);
    assert!(reasons.last().unwrap().contains("typecheck, outside writes"), "{reasons:?}");
}

#[test]
fn a_keep_gives_at_most_eight_reasons() {
    let mut checks = passing();
    for kind in [CheckKind::Build, CheckKind::Lint, CheckKind::Typecheck, CheckKind::Output, CheckKind::State] {
        checks.push(check(kind, Outcome::Pass, ""));
    }
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Keep);
    assert!(reasons.len() <= 8);
}

// ------------------------------------------------------------------------------------- drop

#[test]
fn a_failed_check_drops_and_the_reason_quotes_its_detail() {
    let mut checks = passing();
    checks.push(check(CheckKind::Output, Outcome::Fail, "line 3: the original has `a`, the candidate has `b`"));
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["the output check failed: line 3: the original has `a`, the candidate has `b`"]);
}

#[test]
fn failed_checks_come_in_pipeline_order_whatever_order_they_were_given() {
    let checks = vec![
        check(CheckKind::Writes, Outcome::Fail, "w"),
        check(CheckKind::Tests, Outcome::Fail, "t"),
        check(CheckKind::Replay, Outcome::Fail, "r"),
        check(CheckKind::Tests, Outcome::Pass, ""),
    ];
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons.len(), 3);
    assert!(
        reasons[0].contains("tests") && reasons[1].contains("replay") && reasons[2].contains("outside writes"),
        "{reasons:?}"
    );
}

#[test]
fn a_failed_check_with_no_detail_still_says_something_and_a_long_detail_is_cut() {
    let (_, reasons) = judge(&plan(&[]), &[check(CheckKind::Build, Outcome::Fail, "  ")], &[faster()]);
    assert_eq!(reasons, ["the build check failed: it gave no details"]);
    let long = "x".repeat(2000);
    let (_, reasons) = judge(&plan(&[]), &[check(CheckKind::Build, Outcome::Fail, &long)], &[faster()]);
    assert!(reasons[0].chars().count() < 450, "{}", reasons[0].chars().count());
    assert!(reasons[0].ends_with('…'));
}

#[test]
fn a_named_check_is_named_in_the_reason() {
    let mut c = check(CheckKind::Tests, Outcome::Fail, "2 failed");
    c.name = "pytest -q".to_string();
    let (_, reasons) = judge(&plan(&[]), &[c], &[faster()]);
    assert_eq!(reasons, ["the tests (pytest -q) check failed: 2 failed"]);
    let mut extra = check(CheckKind::Extra, Outcome::Fail, "bad");
    extra.name = "license scan".to_string();
    assert_eq!(judge(&plan(&[]), &[extra], &[faster()]).1, ["the license scan check failed: bad"]);
}

#[test]
fn a_required_check_that_was_skipped_drops_with_why_it_could_not_run() {
    let mut checks = passing();
    checks.push(check(CheckKind::Output, Outcome::Skip, "no output was recorded"));
    let (verdict, reasons) = judge(&plan(&[CheckKind::Output]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["output is required for this fix and could not run: no output was recorded"]);
}

#[test]
fn a_required_check_that_is_missing_altogether_drops_too() {
    let (verdict, reasons) = judge(&plan(&[CheckKind::State]), &passing(), &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["end state is required for this fix and could not run: it did not run"]);
}

#[test]
fn a_required_check_with_one_pass_and_one_skip_drops() {
    let mut checks = passing();
    checks.push(CheckResult::new(CheckKind::Replay, "shop/b.py::g", Outcome::Skip, "one target had no calls"));
    let (verdict, reasons) = judge(&plan(&[CheckKind::Replay]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["replay (shop/b.py::g) is required for this fix and could not run: one target had no calls"]);
    // not required: the same skip is only named
    assert_eq!(judge(&plan(&[]), &checks, &[faster()]).0, Verdict::Keep);
}

#[test]
fn a_required_check_with_one_pass_and_one_could_not_tell_is_inconclusive() {
    let mut checks = passing();
    checks.push(CheckResult::new(CheckKind::Replay, "shop/b.py::g", Outcome::Inconclusive, "the original is unstable"));
    let (verdict, reasons) = judge(&plan(&[CheckKind::Replay]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].contains("unstable"), "{reasons:?}");
}

#[test]
fn a_candidate_that_is_measurably_slower_is_dropped() {
    let slow = ab("main", 0.7, 0.65, 0.75, 0.02, Standing::Slower);
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[slow]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(
        reasons,
        ["it is slower: 0.70x as fast, 95% sure between 0.65x and 0.75x, with 2% of noise on this machine"]
    );
}

#[test]
fn no_change_that_the_noise_rules_out_hiding_a_gain_is_dropped() {
    // the whole interval sits under the bar: 1 / (1 - 3%) is 1.031, and the noise is 2%
    let same = ab("main", 1.0, 0.98, 1.02, 0.02, Standing::Same);
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[same]);
    assert_eq!(verdict, Verdict::Drop);
    assert!(
        reasons[0].starts_with("it is not fast enough: at best 1.02x as fast, and it had to be more than 1.03x"),
        "{reasons:?}"
    );
}

#[test]
fn the_bar_is_the_larger_of_the_noise_and_the_wanted_gain() {
    // noise of 10% makes the bar 1.10: an interval topping out at 1.08 is a drop, at 1.12 is a doubt
    let low = ab("main", 1.03, 0.98, 1.08, 0.10, Standing::Same);
    assert_eq!(judge(&plan(&[]), &passing(), &[low]).0, Verdict::Drop);
    let high = ab("main", 1.03, 0.98, 1.12, 0.10, Standing::Same);
    assert_eq!(judge(&plan(&[]), &passing(), &[high]).0, Verdict::Inconclusive);
    // a wanted gain of 20% makes the bar 1.25 even with no noise to speak of
    let mut strict = plan(&[]);
    strict.min_gain = Some(Fraction(0.20));
    let mid = ab("main", 1.1, 1.05, 1.2, 0.01, Standing::Same);
    assert_eq!(judge(&strict, &passing(), std::slice::from_ref(&mid)).0, Verdict::Drop);
    // the plan's gain beats the config's, and the config's is used when the plan has none
    let mut cfg = config();
    cfg.min_gain = Fraction(0.20);
    assert_eq!(conclude(&plan(&[]), &cfg, &passing(), std::slice::from_ref(&mid)).0, Verdict::Drop);
    assert_eq!(conclude(&plan(&[]), &config(), &passing(), std::slice::from_ref(&mid)).0, Verdict::Inconclusive);
}

#[test]
fn another_workload_that_got_slower_drops_even_when_the_main_one_is_faster() {
    let other = ab("checkout flow", 0.8, 0.75, 0.85, 0.02, Standing::Slower);
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[faster(), other]);
    assert_eq!(verdict, Verdict::Drop);
    assert!(reasons[0].starts_with("it makes workload checkout flow slower: 0.80x as fast"), "{reasons:?}");
    // a second workload that is the same or faster is fine
    let fine = ab("batch", 1.0, 0.97, 1.03, 0.02, Standing::Same);
    assert_eq!(judge(&plan(&[]), &passing(), &[faster(), fine]).0, Verdict::Keep);
}

#[test]
fn required_timing_with_no_timing_at_all_drops_like_a_skipped_required_check() {
    let (verdict, reasons) = judge(&plan(&[CheckKind::Timing]), &passing(), &[]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["timing is required for this fix and could not run: it did not run"]);
    let mut skipped = passing();
    skipped.push(check(CheckKind::Timing, Outcome::Skip, "the workload could not be started"));
    assert_eq!(
        judge(&plan(&[CheckKind::Timing]), &skipped, &[]).1,
        ["timing is required for this fix and could not run: the workload could not be started"]
    );
}

// ------------------------------------------------------------------------- inconclusive

#[test]
fn a_gain_inside_the_noise_that_could_still_be_real_is_inconclusive() {
    let same = ab("main", 1.05, 0.95, 1.15, 0.03, Standing::Same);
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[same]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].starts_with("the runs are too noisy to tell if it is faster"), "{reasons:?}");
}

#[test]
fn a_timing_that_was_never_judged_is_inconclusive_not_a_drop() {
    // noise 0 means too few usable runs: the interval fields are placeholders
    let unjudged = ab("main", 1.0, 0.0, 0.0, 0.0, Standing::Same);
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[unjudged]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].contains("could not be judged"), "{reasons:?}");
    // a result that says faster but was never judged is not believed either
    let fake = ab("main", 2.0, 1.9, 2.1, 0.0, Standing::Faster);
    assert_eq!(judge(&plan(&[]), &passing(), &[fake]).0, Verdict::Inconclusive);
}

#[test]
fn nothing_timed_and_timing_not_required_is_inconclusive() {
    let (verdict, reasons) = judge(&plan(&[]), &passing(), &[]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert_eq!(reasons, ["the workload was not timed, so there is no gain to show"]);
}

#[test]
fn thin_evidence_makes_a_would_be_keep_inconclusive_and_says_what_is_thin() {
    let mut checks = passing();
    checks.retain(|c| c.kind != CheckKind::Planted);
    checks.push(counted(CheckKind::Planted, Outcome::Inconclusive, 8, 0));
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert_eq!(reasons, ["the recorded calls caught none of 8 planted bugs: a pass on them proves little"]);
    // some caught
    let mut some = passing();
    some.retain(|c| c.kind != CheckKind::Planted);
    some.push(counted(CheckKind::Planted, Outcome::Inconclusive, 8, 3));
    assert_eq!(
        judge(&plan(&[]), &some, &[faster()]).1,
        ["the recorded calls caught only 3 of 8 planted bugs: a pass on them proves little"]
    );
}

#[test]
fn each_thin_kind_of_check_makes_a_keep_inconclusive() {
    for kind in [
        CheckKind::Coverage,
        CheckKind::Replay,
        CheckKind::Fuzz,
        CheckKind::Output,
        CheckKind::State,
        CheckKind::Writes,
        CheckKind::Planted,
    ] {
        let mut checks = passing();
        checks.push(check(kind, Outcome::Inconclusive, "the original is not stable here"));
        let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
        assert_eq!(verdict, Verdict::Inconclusive, "{kind:?}");
        assert!(reasons[0].contains("proves little"), "{kind:?}: {reasons:?}");
    }
    let mut checks = passing();
    checks.push(check(CheckKind::State, Outcome::Inconclusive, "the original is not stable here"));
    assert_eq!(
        judge(&plan(&[]), &checks, &[faster()]).1,
        ["the end state check could not tell, so a pass on it proves little: the original is not stable here"]
    );
}

#[test]
fn a_required_check_that_could_not_tell_is_inconclusive_even_if_it_is_not_a_thin_kind() {
    let mut checks = passing();
    checks.push(check(CheckKind::Memory, Outcome::Inconclusive, "memory was not measured"));
    assert_eq!(
        judge(&plan(&[]), &checks, &[faster()]).0,
        Verdict::Inconclusive,
        "memory growth is not allowed and could not be measured: not a pass, required or not"
    );
    let mut allowed = plan(&[]);
    allowed.allow_memory_growth = true;
    assert_eq!(judge(&allowed, &checks, &[faster()]).0, Verdict::Keep, "growth is allowed: memory is not needed");
    let (verdict, reasons) = judge(&plan(&[CheckKind::Memory]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].contains("memory was not measured"), "{reasons:?}");
}

#[test]
fn a_required_check_that_could_not_tell_is_inconclusive_even_when_the_timing_is_unclear() {
    let mut checks = passing();
    checks.push(check(CheckKind::Output, Outcome::Inconclusive, "the output differs between two runs"));
    let same = ab("main", 1.05, 0.95, 1.15, 0.03, Standing::Same);
    let (verdict, reasons) = judge(&plan(&[CheckKind::Output]), &checks, &[same]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert_eq!(reasons.len(), 2, "{reasons:?}");
}

// ----------------------------------------------------------------------------- precedence

#[test]
fn a_failed_check_beats_a_fast_timing() {
    let checks = vec![check(CheckKind::Replay, Outcome::Fail, "3 of 40 differ")];
    let huge = ab("main", 5.0, 4.8, 5.2, 0.01, Standing::Faster);
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[huge]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["the replay check failed: 3 of 40 differ"]);
}

#[test]
fn thin_evidence_beats_a_fast_timing() {
    let mut checks = passing();
    checks.push(check(CheckKind::Fuzz, Outcome::Inconclusive, "every generated call was rejected"));
    let huge = ab("main", 5.0, 4.8, 5.2, 0.01, Standing::Faster);
    assert_eq!(judge(&plan(&[]), &checks, &[huge]).0, Verdict::Inconclusive);
}

#[test]
fn a_drop_beats_thin_evidence_and_all_drop_reasons_are_given_in_order() {
    let checks = vec![
        check(CheckKind::Output, Outcome::Inconclusive, "unstable"),
        check(CheckKind::Tests, Outcome::Fail, "1 failed"),
        check(CheckKind::State, Outcome::Skip, "no database"),
    ];
    let slow = ab("main", 0.8, 0.75, 0.85, 0.02, Standing::Slower);
    let (verdict, reasons) = judge(&plan(&[CheckKind::State]), &checks, &[slow]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons.len(), 3, "{reasons:?}");
    assert!(reasons[0].starts_with("the tests check failed"));
    assert!(reasons[1].starts_with("end state is required"));
    assert!(reasons[2].starts_with("it is slower"));
}

#[test]
fn at_most_eight_reasons_are_given_even_when_everything_fails() {
    let checks: Vec<CheckResult> = [
        CheckKind::Scope,
        CheckKind::Build,
        CheckKind::Lint,
        CheckKind::Typecheck,
        CheckKind::Tests,
        CheckKind::Coverage,
        CheckKind::Replay,
        CheckKind::Fuzz,
        CheckKind::Planted,
        CheckKind::Output,
    ]
    .into_iter()
    .map(|k| check(k, Outcome::Fail, "bad"))
    .collect();
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons.len(), 8);
    assert!(reasons[0].contains("scope"));
}

// ---------------------------------------------------------------------------------- memory

fn memory_plan() -> ProofPlan {
    ProofPlan { goal: ProofGoal::Memory, ..plan(&[]) }
}

fn with_memory(ratio: Option<f64>, standing: Standing, noise: f64) -> AbResult {
    AbResult { memory_ratio: ratio, ..ab("main", 1.0, 0.97, 1.03, noise, standing) }
}

#[test]
fn the_memory_goal_keeps_a_candidate_that_uses_enough_less_memory_and_is_not_slower() {
    let (verdict, reasons) = judge(&memory_plan(), &passing(), &[with_memory(Some(0.6), Standing::Same, 0.02)]);
    assert_eq!(verdict, Verdict::Keep);
    assert_eq!(reasons[0], "it uses 60% of the memory the original uses (40% less)");
    assert_eq!(judge(&memory_plan(), &passing(), &[with_memory(Some(0.97), Standing::Faster, 0.02)]).0, Verdict::Keep);
}

#[test]
fn the_memory_goal_drops_a_candidate_that_got_slower_however_little_memory_it_uses() {
    let slow = AbResult { speedup: 0.7, ci_low: 0.65, ci_high: 0.75, ..with_memory(Some(0.3), Standing::Slower, 0.02) };
    let (verdict, reasons) = judge(&memory_plan(), &passing(), &[slow]);
    assert_eq!(verdict, Verdict::Drop);
    assert!(reasons[0].starts_with("it makes the workload slower"), "{reasons:?}");
}

#[test]
fn the_memory_goal_drops_what_clearly_misses_the_bar_and_doubts_what_is_close() {
    // the bar is 97% of the original's with a 3% wanted gain
    let (verdict, reasons) = judge(&memory_plan(), &passing(), &[with_memory(Some(1.2), Standing::Same, 0.02)]);
    assert_eq!(verdict, Verdict::Drop);
    assert!(reasons[0].starts_with("it does not use enough less memory: 120% of the original's"), "{reasons:?}");
    let (verdict, reasons) = judge(&memory_plan(), &passing(), &[with_memory(Some(0.98), Standing::Same, 0.02)]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].starts_with("memory use is too close to the bar to tell"), "{reasons:?}");
}

#[test]
fn the_memory_goal_with_no_memory_reading_is_inconclusive() {
    let (verdict, reasons) = judge(&memory_plan(), &passing(), &[with_memory(None, Standing::Same, 0.02)]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].contains("memory could not be measured"));
    assert_eq!(
        judge(&memory_plan(), &passing(), &[with_memory(Some(0.0), Standing::Same, 0.02)]).0,
        Verdict::Inconclusive
    );
}

#[test]
fn a_failed_memory_check_drops_whatever_the_goal() {
    let checks = vec![check(CheckKind::Memory, Outcome::Fail, "memory grew by 40%, the most allowed is 15%")];
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Drop);
    assert_eq!(reasons, ["the memory check failed: memory grew by 40%, the most allowed is 15%"]);
}

// ------------------------------------------------------------------------------- formatting

#[test]
fn shares_are_written_the_way_a_person_reads_them() {
    assert_eq!(pct(0.02), "2%");
    assert_eq!(pct(0.005), "0.5%");
    assert_eq!(pct(0.0), "0%");
    assert_eq!(pct(0.334), "33%");
}

#[test]
fn the_bar_handles_odd_gains() {
    assert!((bar(0.02, 0.03) - 1.0 / 0.97).abs() < 1e-12);
    assert_eq!(bar(0.05, 0.0), 1.05);
    assert_eq!(bar(0.05, 1.0), f64::INFINITY);
    assert_eq!(bar(0.05, f64::NAN), f64::INFINITY);
}

#[test]
fn a_gain_smaller_than_the_plan_asks_for_is_not_kept_whatever_the_standing_says() {
    let mut wanted = plan(&[]);
    wanted.min_gain = Some(Fraction(0.5));
    // a 1.1x speedup, standing Faster (as if the caller used a smaller minimum): the bar here is 2x
    let small = ab("main", 1.1, 1.05, 1.15, 0.02, Standing::Faster);
    let (verdict, reasons) = judge(&wanted, &passing(), &[small]);
    assert_eq!(verdict, Verdict::Drop, "{reasons:?}");
    assert!(reasons[0].contains("not by enough"), "{reasons:?}");
    // the interval reaches over the bar: it cannot be told
    let close = ab("main", 2.1, 1.8, 2.4, 0.02, Standing::Faster);
    assert_eq!(judge(&wanted, &passing(), &[close]).0, Verdict::Inconclusive);
    let clear = ab("main", 2.5, 2.2, 2.8, 0.02, Standing::Faster);
    assert_eq!(judge(&wanted, &passing(), &[clear]).0, Verdict::Keep);
    // and the noise is part of the bar
    let noisy = ab("main", 1.2, 1.05, 1.35, 0.10, Standing::Faster);
    assert_ne!(judge(&plan(&[]), &passing(), &[noisy]).0, Verdict::Keep);
}

#[test]
fn planted_bugs_the_cases_did_not_catch_make_a_pass_thin_whatever_it_was_marked() {
    let mut checks = passing();
    checks.retain(|c| c.kind != CheckKind::Planted);
    checks.push(counted(CheckKind::Planted, Outcome::Pass, 8, 0));
    let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert_eq!(reasons, ["the recorded calls caught none of 8 planted bugs: a pass on them proves little"]);
}

#[test]
fn a_keep_needs_at_least_one_check_that_passed() {
    let (verdict, reasons) = judge(&plan(&[]), &[], &[faster()]);
    assert_eq!(verdict, Verdict::Inconclusive);
    assert!(reasons[0].contains("no check passed"), "{reasons:?}");
    let only_skips = vec![check(CheckKind::Tests, Outcome::Skip, "no test command")];
    assert_eq!(judge(&plan(&[]), &only_skips, &[faster()]).0, Verdict::Inconclusive);
}

#[test]
fn every_kind_of_check_that_could_not_tell_stops_a_keep() {
    for kind in
        [CheckKind::Scope, CheckKind::Build, CheckKind::Lint, CheckKind::Typecheck, CheckKind::Tests, CheckKind::Extra]
    {
        let mut checks = passing();
        checks.push(check(kind, Outcome::Inconclusive, "it timed out twice"));
        let (verdict, reasons) = judge(&plan(&[]), &checks, &[faster()]);
        assert_eq!(verdict, Verdict::Inconclusive, "{kind:?}");
        assert!(reasons[0].contains("cannot count as a pass") && reasons[0].contains("timed out twice"), "{reasons:?}");
    }
}
