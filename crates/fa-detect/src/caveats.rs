//! Plain sentences about what the measurement itself cannot say.

use crate::ctx::{pct, secs};
use crate::plan::untouchable;
use fa_core::profile::{Origin, Profile};

/// A run shorter than this (seconds) is mostly start-up and noise.
pub const MIN_WALL_S: f64 = 0.2;
/// Fewer stack samples than this cannot rank functions reliably.
pub const MIN_SAMPLES: f64 = 100.0;
/// When less than this share of the run is project code or calls made from it, the rest is out of reach.
pub const MIN_REACHABLE: f64 = 0.5;
/// A function that took more than this many times the run's wall time means work ran in parallel.
pub const OVERLAP_MARGIN: f64 = 1.05;

/// Seconds of sampled time: the stacks may have been cut to the biggest few, so the function
/// totals count too, and the larger of the two is the better guess.
fn sampled_s(profile: &Profile) -> f64 {
    let by_stacks: f64 = profile.stacks.iter().map(|s| s.self_s).sum();
    let by_functions: f64 = profile.functions.iter().map(|f| f.self_s).sum();
    by_stacks.max(by_functions)
}

/// What the measurement cannot support, as short plain sentences. Empty when it is solid.
pub fn caveats(profile: &Profile) -> Vec<String> {
    let mut out = Vec::new();
    if profile.sample.timed_out {
        out.push("The run hit its time limit and was stopped, so the numbers describe an unfinished run.".to_string());
    }
    if let Some(code) = profile.sample.exit_code.filter(|c| *c != 0) {
        out.push(format!(
            "The run ended with exit code {code}, so it may have stopped early or failed. Check that the workload works before trusting these numbers."
        ));
    }
    let wall = profile.wall();
    if !wall.is_finite() {
        out.push(
            "The length of the run is not known, so no share of it can be trusted. Run the measurement again."
                .to_string(),
        );
    } else if wall < MIN_WALL_S {
        out.push(format!(
            "The run lasted only {}. A run this short is mostly start-up and noise. Use a workload that runs for a few seconds.",
            secs(wall)
        ));
    }
    if profile.interval_s.is_nan() || profile.interval_s <= 0.0 {
        out.push(
            "The time between samples is not known, so the number of samples cannot be checked. Run the measurement again."
                .to_string(),
        );
    } else {
        let samples = (sampled_s(profile) / profile.interval_s).round();
        if samples < MIN_SAMPLES {
            out.push(format!(
                "Only about {:.0} samples were taken, which is too few to rank functions with confidence. Use a longer workload or a shorter sampling interval.",
                samples.max(0.0)
            ));
        }
    }
    if profile.functions.iter().all(|f| f.origin != Origin::Project) {
        out.push(
            "The probe saw no function of your project. Check that the workload runs your code and that `project.exclude` does not hide it."
                .to_string(),
        );
    } else {
        let reachable = 1.0 - untouchable(profile);
        if reachable < MIN_REACHABLE {
            out.push(format!(
                "Most of the time is outside project code: only {} is in your code or in calls it makes. The rest is in libraries and the runtime, so a fix may reach only part of the run.",
                pct(reachable)
            ));
        }
    }
    let busiest = profile.functions.iter().map(|f| f.total_s).fold(0.0, f64::max);
    if wall.is_finite() && wall > 0.0 && busiest.max(sampled_s(profile)) > wall * OVERLAP_MARGIN {
        out.push(
            "More than one process or thread ran at the same time, so times add up to more than the run lasted. Shares are capped at 100% and may look bigger than the saving a fix can give."
                .to_string(),
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::SymbolRef;
    use fa_core::profile::{FunctionStat, RunSample, Stack};

    fn f(name: &str, origin: Origin, self_s: f64) -> FunctionStat {
        FunctionStat {
            symbol: SymbolRef::new("a.py", name, 1),
            origin,
            self_s,
            total_s: self_s,
            ..FunctionStat::default()
        }
    }

    /// A solid run: 5 s, 800 samples, 80% in project code.
    fn solid() -> Profile {
        Profile {
            sample: RunSample { wall_s: 5.0, exit_code: Some(0), ..RunSample::default() },
            interval_s: 0.005,
            functions: vec![f("main", Origin::Project, 4.0), f("dot", Origin::Library("numpy".into()), 1.0)],
            ..Profile::default()
        }
    }

    #[test]
    fn a_solid_measurement_has_no_caveats() {
        assert!(caveats(&solid()).is_empty());
    }

    #[test]
    fn a_short_run_is_flagged() {
        // A coherent short run: 0.19 s of wall time, all of it sampled.
        let mut p = solid();
        p.sample.wall_s = 0.19;
        p.interval_s = 0.0005;
        p.functions[0].self_s = 0.15;
        p.functions[0].total_s = 0.15;
        p.functions[1].self_s = 0.04;
        p.functions[1].total_s = 0.04;
        let c = caveats(&p);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!(c[0].contains("190ms") && c[0].contains("short"));
        p.sample.wall_s = 0.2;
        assert!(caveats(&p).is_empty());
    }

    #[test]
    fn too_few_samples_are_flagged() {
        let mut p = solid();
        p.interval_s = 0.05; // 5 s of samples at 50 ms is 100 samples
        assert!(caveats(&p).is_empty());
        p.interval_s = 0.051;
        let c = caveats(&p);
        assert_eq!(c.len(), 1);
        assert!(c[0].contains("98 samples"), "{}", c[0]);
    }

    #[test]
    fn samples_are_counted_from_the_stacks_when_the_functions_have_no_own_time() {
        let mut p = solid();
        for f in &mut p.functions {
            f.self_s = 0.0;
        }
        p.stacks = vec![Stack { frames: vec![0], self_s: 0.4 }];
        let c = caveats(&p);
        assert!(c.iter().any(|s| s.contains("80 samples")), "{c:?}");
    }

    #[test]
    fn cut_down_stacks_do_not_make_a_false_alarm() {
        // Only the biggest stacks were kept (0.4 s of 5 s), but the function totals show the whole run.
        let mut p = solid();
        p.stacks = vec![Stack { frames: vec![0], self_s: 0.4 }];
        assert!(caveats(&p).is_empty());
    }

    #[test]
    fn a_run_with_no_project_function_is_flagged_once() {
        let mut p = solid();
        p.functions[0].origin = Origin::Runtime;
        let c = caveats(&p);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!(c[0].contains("no function of your project"));
    }

    #[test]
    fn mostly_outside_project_code_is_flagged_with_the_share() {
        let mut p = solid();
        p.functions[0].self_s = 1.0;
        p.functions[1].self_s = 4.0;
        p.interval_s = 0.001;
        // The library runs on its own, with no project function above it.
        p.stacks = vec![Stack { frames: vec![1], self_s: 4.0 }, Stack { frames: vec![0], self_s: 1.0 }];
        let c = caveats(&p);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!(c[0].contains("outside project code") && c[0].contains("20%"), "{}", c[0]);
    }

    #[test]
    fn a_failed_or_stopped_run_is_flagged() {
        let mut p = solid();
        p.sample.exit_code = Some(1);
        let c = caveats(&p);
        assert_eq!(c.len(), 1);
        assert!(c[0].contains("exit code 1"));
        p.sample.exit_code = Some(0);
        p.sample.timed_out = true;
        assert!(caveats(&p)[0].contains("time limit"));
    }

    #[test]
    fn an_unknown_exit_code_is_not_a_failure() {
        let mut p = solid();
        p.sample.exit_code = None;
        assert!(caveats(&p).is_empty());
    }

    #[test]
    fn an_empty_profile_says_every_way_it_is_empty() {
        let c = caveats(&Profile::default());
        assert_eq!(c.len(), 3, "{c:?}");
        assert!(c[0].contains("0µs") && c[0].contains("short"), "{}", c[0]);
        assert!(c[1].contains("time between samples is not known"), "{}", c[1]);
        assert!(c[2].contains("no function of your project"), "{}", c[2]);
    }

    #[test]
    fn a_profile_with_a_clean_wall_time_and_no_functions_has_no_project_function() {
        let p = Profile {
            sample: RunSample { wall_s: 5.0, exit_code: Some(0), ..RunSample::default() },
            interval_s: 0.01,
            ..Profile::default()
        };
        let c = caveats(&p);
        assert!(c.iter().any(|s| s.contains("no function of your project")), "{c:?}");
        assert!(c.iter().any(|s| s.contains("samples")), "{c:?}");
    }

    #[test]
    fn an_unknown_sampling_interval_is_said_even_when_functions_exist() {
        let mut p = solid();
        p.interval_s = 0.0;
        let c = caveats(&p);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!(c[0].contains("not known"));
        p.interval_s = f64::NAN;
        assert_eq!(caveats(&p).len(), 1);
    }

    #[test]
    fn a_wall_time_that_is_not_a_number_is_caught() {
        let mut p = solid();
        p.sample.wall_s = f64::NAN;
        let c = caveats(&p);
        assert!(c.iter().any(|s| s.contains("length of the run is not known")), "{c:?}");
        assert!(c.iter().all(|s| !s.contains("NaN")), "{c:?}");
    }

    #[test]
    fn work_in_parallel_is_said_when_a_function_outlasts_the_run() {
        let mut p = solid();
        p.functions[0].total_s = 9.0; // 5 s run
        let c = caveats(&p);
        assert_eq!(c.len(), 1, "{c:?}");
        assert!(c[0].contains("More than one process or thread"), "{}", c[0]);
        p.functions[0].total_s = 5.2; // within the margin
        assert!(caveats(&p).is_empty());
    }

    #[test]
    fn library_time_below_project_code_is_not_called_outside_it() {
        let mut p = solid();
        p.functions[0].self_s = 0.5;
        p.functions[1].self_s = 4.5;
        p.stacks = vec![Stack { frames: vec![0, 1], self_s: 4.5 }, Stack { frames: vec![0], self_s: 0.5 }];
        assert!(caveats(&p).is_empty());
    }
}
