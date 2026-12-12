//! Plain descriptions of a list of numbers: middle, spread, quantiles.

/// Sort a copy of `xs` (total order, so a NaN cannot make the sort panic). Under that order a NaN
/// lands at one end or the other, depending on its sign bit, so callers test both ends with
/// [`has_nan_at_ends`] instead of trusting where it went.
fn sorted_copy(xs: &[f64]) -> Vec<f64> {
    let mut v = xs.to_vec();
    v.sort_unstable_by(f64::total_cmp);
    v
}

/// True when a list sorted by `total_cmp` holds a NaN. A NaN of either sign bit sorts to one end,
/// so looking at the two ends is enough.
fn has_nan_at_ends(sorted: &[f64]) -> bool {
    sorted.first().is_some_and(|x| x.is_nan()) || sorted.last().is_some_and(|x| x.is_nan())
}

/// The middle of an already sorted list; the mean of the two middle values when the length is even.
/// NaN for an empty list or a list holding a NaN.
pub(crate) fn median_of_sorted(sorted: &[f64]) -> f64 {
    let n = sorted.len();
    match n {
        0 => f64::NAN,
        _ if has_nan_at_ends(sorted) => f64::NAN,
        _ if n % 2 == 1 => sorted[n / 2],
        _ => (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0,
    }
}

/// The median of `xs`: the middle value, or the mean of the two middle values when the count is
/// even. NaN for an empty list, and NaN when any number is NaN (a bad run is never quietly skipped).
pub fn median(xs: &[f64]) -> f64 {
    median_of_sorted(&sorted_copy(xs))
}

/// The mean of `xs`. NaN for an empty list.
pub fn mean(xs: &[f64]) -> f64 {
    if xs.is_empty() {
        return f64::NAN;
    }
    xs.iter().sum::<f64>() / xs.len() as f64
}

/// The `q` quantile (0.0 is the smallest, 0.5 the median, 1.0 the largest) of a list that is
/// already sorted ascending, with linear interpolation between neighbours (the common "type 7"
/// rule). `q` outside 0..=1 is clamped. NaN for an empty list, a NaN `q` or a list holding a NaN.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the position is finite and between 0 and len - 1"
)]
pub fn quantile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() || q.is_nan() || sorted.iter().any(|x| x.is_nan()) {
        return f64::NAN;
    }
    let last = sorted.len() - 1;
    let pos = q.clamp(0.0, 1.0) * last as f64;
    let low = pos.floor() as usize;
    let frac = pos - low as f64;
    if frac == 0.0 || low >= last {
        return sorted[low.min(last)];
    }
    sorted[low] + (sorted[low + 1] - sorted[low]) * frac
}

/// The median absolute deviation of `xs`: the median of each value's distance from the median.
/// A spread that one wild run cannot move. Not scaled to match a standard deviation. NaN for an
/// empty list or a list holding a NaN.
pub fn mad(xs: &[f64]) -> f64 {
    let m = median(xs);
    if m.is_nan() {
        return f64::NAN;
    }
    let deviations: Vec<f64> = xs.iter().map(|x| (x - m).abs()).collect();
    median(&deviations)
}

/// A short description of one set of runs.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Summary {
    /// How many numbers there were.
    pub n: usize,
    /// The median.
    pub median: f64,
    /// The smallest.
    pub min: f64,
    /// The largest.
    pub max: f64,
    /// The median absolute deviation (see [`mad`]).
    pub mad: f64,
    /// Coefficient of variation: sample standard deviation over the absolute mean. 0.0 when there
    /// are fewer than two numbers or the mean is zero. A quick "how jumpy are these runs" figure.
    pub cv: f64,
}

/// Describe `xs`. An empty list gives a `Summary` of zeros with `n == 0`, so it can always be
/// stored and shown. A list holding a NaN keeps its `n` and gives NaN for every figure.
pub fn summarize(xs: &[f64]) -> Summary {
    if xs.is_empty() {
        return Summary::default();
    }
    let sorted = sorted_copy(xs);
    if has_nan_at_ends(&sorted) {
        let n = f64::NAN;
        return Summary { n: xs.len(), median: n, min: n, max: n, mad: n, cv: n };
    }
    let m = mean(xs);
    let cv = if xs.len() < 2 || m == 0.0 {
        0.0
    } else {
        let var = xs.iter().map(|x| (x - m).powi(2)).sum::<f64>() / (xs.len() - 1) as f64;
        var.sqrt() / m.abs()
    };
    Summary {
        n: xs.len(),
        median: median_of_sorted(&sorted),
        min: sorted[0],
        max: sorted[sorted.len() - 1],
        mad: mad(xs),
        cv,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-12
    }

    #[test]
    fn the_median_of_an_odd_list_is_the_middle_value() {
        assert_eq!(median(&[5.0, 1.0, 3.0]), 3.0);
        assert_eq!(median(&[7.0]), 7.0);
    }

    #[test]
    fn the_median_of_an_even_list_is_the_mean_of_the_two_middle_values() {
        assert_eq!(median(&[4.0, 1.0, 3.0, 2.0]), 2.5);
        assert_eq!(median(&[2.0, 2.0]), 2.0);
    }

    #[test]
    fn the_median_ignores_the_order_and_leaves_the_input_alone() {
        let xs = [9.0, 1.0, 5.0, 3.0, 7.0];
        assert_eq!(median(&xs), 5.0);
        assert_eq!(xs, [9.0, 1.0, 5.0, 3.0, 7.0]);
    }

    #[test]
    fn the_median_and_mean_of_nothing_are_nan() {
        assert!(median(&[]).is_nan());
        assert!(mean(&[]).is_nan());
    }

    #[test]
    fn the_mean_adds_and_divides() {
        assert_eq!(mean(&[1.0, 2.0, 3.0, 6.0]), 3.0);
        assert_eq!(mean(&[-1.0, 1.0]), 0.0);
    }

    #[test]
    fn quantiles_hit_the_ends_and_interpolate_between_neighbours() {
        let xs = [1.0, 2.0, 3.0, 4.0, 5.0];
        assert_eq!(quantile(&xs, 0.0), 1.0);
        assert_eq!(quantile(&xs, 1.0), 5.0);
        assert_eq!(quantile(&xs, 0.5), 3.0);
        assert_eq!(quantile(&xs, 0.25), 2.0);
        assert!(close(quantile(&xs, 0.1), 1.4));
        assert!(close(quantile(&xs, 0.9), 4.6));
        assert_eq!(quantile(&[10.0, 20.0], 0.5), 15.0);
        assert!(close(quantile(&[10.0, 20.0], 0.25), 12.5));
    }

    #[test]
    fn a_quantile_agrees_with_the_median_at_one_half() {
        let even = [1.0, 2.0, 4.0, 8.0];
        assert_eq!(quantile(&even, 0.5), median(&even));
        assert_eq!(quantile(&[3.0], 0.7), 3.0);
    }

    #[test]
    fn a_quantile_outside_zero_to_one_is_clamped() {
        let xs = [1.0, 2.0, 3.0];
        assert_eq!(quantile(&xs, -0.5), 1.0);
        assert_eq!(quantile(&xs, 7.0), 3.0);
    }

    #[test]
    fn a_quantile_of_nothing_or_of_nan_is_nan() {
        assert!(quantile(&[], 0.5).is_nan());
        assert!(quantile(&[1.0, 2.0], f64::NAN).is_nan());
    }

    #[test]
    fn a_nan_is_never_quietly_ignored_whatever_its_sign() {
        let neg_nan = -f64::NAN;
        assert!(neg_nan.is_sign_negative() && neg_nan.is_nan());
        for bad in [f64::NAN, neg_nan] {
            for xs in [[bad, 1.0, 2.0], [1.0, bad, 2.0], [1.0, 2.0, bad]] {
                assert!(median(&xs).is_nan(), "{xs:?}");
                assert!(mean(&xs).is_nan(), "{xs:?}");
                assert!(mad(&xs).is_nan(), "{xs:?}");
                let mut sorted = xs;
                sorted.sort_unstable_by(f64::total_cmp);
                assert!(quantile(&sorted, 0.5).is_nan(), "{xs:?}");
                assert!(quantile(&sorted, 0.0).is_nan(), "{xs:?}");
                let s = summarize(&xs);
                assert_eq!(s.n, 3);
                assert!(s.median.is_nan() && s.min.is_nan() && s.max.is_nan() && s.mad.is_nan() && s.cv.is_nan());
            }
        }
        // an even count too
        assert!(median(&[neg_nan, 1.0, 2.0, 3.0]).is_nan());
    }

    #[test]
    fn mad_is_the_median_distance_from_the_median() {
        // median 2, distances 1 1 0 0 2 4 7, median distance 1
        assert_eq!(mad(&[1.0, 1.0, 2.0, 2.0, 4.0, 6.0, 9.0]), 1.0);
        assert_eq!(mad(&[5.0, 5.0, 5.0]), 0.0);
        assert_eq!(mad(&[1.0, 3.0]), 1.0);
        assert!(mad(&[]).is_nan());
    }

    #[test]
    fn mad_is_not_moved_by_one_wild_value() {
        let calm = [1.00, 1.01, 0.99, 1.02, 0.98];
        let wild = [1.00, 1.01, 0.99, 1.02, 90.0];
        assert!(mad(&wild) <= 0.02 + 1e-12);
        assert!(close(mad(&calm), 0.01));
    }

    #[test]
    fn a_summary_gives_every_figure() {
        let s = summarize(&[4.0, 2.0, 8.0, 6.0]);
        assert_eq!((s.n, s.median, s.min, s.max), (4, 5.0, 2.0, 8.0));
        assert_eq!(s.mad, 2.0);
        // mean 5, sample variance (9+1+1+9)/3, sd sqrt(20/3)
        assert!(close(s.cv, (20.0f64 / 3.0).sqrt() / 5.0));
    }

    #[test]
    fn a_summary_of_identical_runs_has_no_spread() {
        let s = summarize(&[3.0; 6]);
        assert_eq!((s.mad, s.cv), (0.0, 0.0));
        assert_eq!((s.min, s.max, s.median), (3.0, 3.0, 3.0));
    }

    #[test]
    fn a_summary_of_one_run_or_none_is_safe_to_show() {
        let one = summarize(&[2.5]);
        assert_eq!((one.n, one.median, one.cv, one.mad), (1, 2.5, 0.0, 0.0));
        assert_eq!(summarize(&[]), Summary::default());
        assert_eq!(summarize(&[]).n, 0);
    }
}
