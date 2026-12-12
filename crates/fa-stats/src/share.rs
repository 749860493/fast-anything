//! How much of the total time a change can save: Amdahl's law, and adding up separate parts.

/// The share of the TOTAL time saved when a part that takes `share` of it (0.4 is 40%) becomes
/// `local_speedup` times faster: `share * (1 - 1 / local_speedup)`. Speeding a 40% part up 2x saves
/// 20% of the whole; no speedup of a 40% part can ever save more than 40%.
///
/// `share` is clamped to 0..=1. A slowdown (`local_speedup` below 1) gives a negative saving. A
/// speedup that is zero, negative or NaN, or a NaN share, gives 0.0 (no claim). Infinite speedup
/// removes the part entirely and saves all of `share`.
///
/// The result is always finite. A slowdown has no lower limit (a part made 1000 times slower costs
/// 999 times its share), so a speedup so close to zero that the sum overflows gives `f64::MIN`.
pub fn saved_share(share: f64, local_speedup: f64) -> f64 {
    if share.is_nan() || local_speedup.is_nan() || local_speedup <= 0.0 {
        return 0.0;
    }
    let share = share.clamp(0.0, 1.0);
    if share == 0.0 {
        // 0 * -inf would be NaN
        return 0.0;
    }
    (share * (1.0 - 1.0 / local_speedup)).clamp(f64::MIN, 1.0)
}

/// Add up the savings of parts that do not overlap into one `(low, high)` total. Each part is its
/// own `(low, high)` share of the total time saved (as from [`saved_share`]). Because the parts are
/// disjoint, their savings add; the low ends add to a total that is safe to promise, the high ends
/// to the best case. Neither end can be above 1.0 (all the time), and `low <= high` is kept even
/// when a part is given the wrong way round. Parts with a NaN end are skipped; no parts give
/// `(0.0, 0.0)`.
///
/// An infinite end is handled, never turned into NaN: a part cannot save more than all the time,
/// so each end is capped at 1.0 (this is where `+inf` goes) before adding, and a loss without a
/// limit (`-inf`) drags the total down to `f64::MIN`. The result is always finite.
pub fn combine_saved(parts: &[(f64, f64)]) -> (f64, f64) {
    let (mut low, mut high) = (0.0_f64, 0.0_f64);
    for &(a, b) in parts {
        if a.is_nan() || b.is_nan() {
            continue;
        }
        // capped at 1 first, so a sum can meet -inf but never +inf, and inf - inf cannot happen
        low += a.min(b).min(1.0);
        high += a.max(b).min(1.0);
    }
    (low.clamp(f64::MIN, 1.0), high.clamp(f64::MIN, 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-12
    }

    #[test]
    fn amdahl_table() {
        // (share, local speedup, saved share of the whole)
        let table = [
            (0.4, 2.0, 0.2),
            (1.0, 2.0, 0.5),
            (0.5, 4.0, 0.375),
            (0.1, 10.0, 0.09),
            (0.9, 1.0, 0.0),
            (0.0, 100.0, 0.0),
            (0.25, 1.25, 0.05),
            (0.5, 0.5, -0.5),
        ];
        for (share, speedup, want) in table {
            let got = saved_share(share, speedup);
            assert!(close(got, want), "share {share} x{speedup}: got {got}, want {want}");
        }
    }

    #[test]
    fn a_part_can_never_save_more_than_it_takes() {
        for speedup in [1.5, 3.0, 50.0, 1e9] {
            assert!(saved_share(0.3, speedup) < 0.3);
        }
        assert_eq!(saved_share(0.3, f64::INFINITY), 0.3);
    }

    #[test]
    fn a_share_outside_zero_to_one_is_clamped() {
        assert!(close(saved_share(1.7, 2.0), 0.5));
        assert_eq!(saved_share(-0.2, 2.0), 0.0);
    }

    #[test]
    fn nonsense_speedups_claim_nothing() {
        assert_eq!(saved_share(0.5, 0.0), 0.0);
        assert_eq!(saved_share(0.5, -2.0), 0.0);
        assert_eq!(saved_share(0.5, f64::NAN), 0.0);
        assert_eq!(saved_share(f64::NAN, 2.0), 0.0);
    }

    #[test]
    fn savings_are_always_finite_even_from_extreme_inputs() {
        // a speedup so small that 1 / speedup overflows
        for speedup in [1e-300, f64::MIN_POSITIVE, 5e-324] {
            let got = saved_share(0.5, speedup);
            assert!(got.is_finite() && got < -1e100, "speedup {speedup}: {got}");
        }
        assert!(close(saved_share(0.5, 0.001), -499.5));
        assert_eq!(saved_share(f64::INFINITY, 2.0), 0.5);
        assert_eq!(saved_share(0.0, 5e-324), 0.0);
        assert_eq!(saved_share(0.5, f64::NEG_INFINITY), 0.0);
        assert!(saved_share(f64::NEG_INFINITY, 2.0) == 0.0);
    }

    #[test]
    fn infinite_ends_never_turn_into_a_made_up_total() {
        let inf = f64::INFINITY;
        // inf + -inf used to be NaN, and NaN.min(1.0) claimed a 100% saving
        let (low, high) = combine_saved(&[(inf, inf), (-inf, 0.1)]);
        assert!(low.is_finite() && high.is_finite(), "{low} {high}");
        assert!(low < -1e300, "a loss without a limit must not be hidden: {low}");
        assert!(high <= 1.0 && low <= high);
        // an unbounded loss on one part is not erased by gains elsewhere
        let (low, _) = combine_saved(&[(-inf, -inf), (0.9, 0.9), (0.9, 0.9)]);
        assert!(low < -1e300, "{low}");
        // a part that saves "infinitely much" saves all the time, and no more
        assert_eq!(combine_saved(&[(0.5, inf)]), (0.5, 1.0));
        assert_eq!(combine_saved(&[(inf, inf)]), (1.0, 1.0));
        // an infinite part beside an ordinary one
        assert_eq!(combine_saved(&[(0.1, 0.2), (-inf, 0.0)]).1, 0.2);
    }

    #[test]
    fn disjoint_savings_add_up() {
        let (low, high) = combine_saved(&[(0.05, 0.10), (0.02, 0.04), (0.10, 0.20)]);
        assert!(close(low, 0.17) && close(high, 0.34), "{low} {high}");
    }

    #[test]
    fn one_part_is_its_own_total_and_no_parts_save_nothing() {
        assert_eq!(combine_saved(&[(0.1, 0.3)]), (0.1, 0.3));
        assert_eq!(combine_saved(&[]), (0.0, 0.0));
    }

    #[test]
    fn a_total_is_never_above_everything() {
        assert_eq!(combine_saved(&[(0.6, 0.7), (0.5, 0.9)]), (1.0, 1.0));
        let (low, high) = combine_saved(&[(0.3, 0.6), (0.3, 0.6)]);
        assert!(close(low, 0.6) && high == 1.0);
    }

    #[test]
    fn a_part_that_may_slow_things_down_pulls_the_total_down() {
        let (low, high) = combine_saved(&[(-0.02, 0.05), (0.10, 0.20)]);
        assert!(close(low, 0.08) && close(high, 0.25), "{low} {high}");
    }

    #[test]
    fn reversed_or_nan_parts_do_not_break_the_total() {
        let (low, high) = combine_saved(&[(0.2, 0.1), (f64::NAN, 0.5), (0.1, f64::NAN)]);
        assert!(close(low, 0.1) && close(high, 0.2), "{low} {high}");
    }

    #[test]
    fn combining_what_amdahl_gives() {
        // a 30% part sped up 2x and a 20% part sped up 5x
        let parts = [(saved_share(0.3, 2.0), saved_share(0.3, 2.0)), (saved_share(0.2, 5.0), saved_share(0.2, 5.0))];
        let (low, high) = combine_saved(&parts);
        assert!(close(low, 0.15 + 0.16) && low == high);
    }
}
