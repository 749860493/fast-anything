//! The order in which timed runs are taken, so warm-up and drift hit every side alike.

use crate::bootstrap::mix;

/// One of the things that get timed in a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Side {
    /// The original code.
    Base,
    /// The changed code.
    Candidate,
    /// The original code again: the noise control.
    Control,
}

/// Mixed into the seed so the order does not share a stream with the bootstrap draws.
const ORDER_SALT: u64 = 3;

use Side::{Base as A, Candidate as B, Control as C};

/// Every order of three sides, in the order a long session walks through them. Each pair of
/// neighbours is a reversal of each other (`ABC` `CBA`), so over six rounds every side sits in
/// every slot exactly twice.
const SIX: [[Side; 3]; 6] = [[A, B, C], [C, B, A], [B, C, A], [A, C, B], [C, A, B], [B, A, C]];

/// What follows the whole six-round blocks, for 0 to 5 rounds left over. Each one keeps first and
/// last slots within one of even, and (except for a single round) every side's average slot equal.
const REST: [&[[Side; 3]]; 6] = [
    &[],
    &[[A, B, C]],
    &[[A, B, C], [C, B, A]],
    &[[A, B, C], [B, C, A], [C, A, B]],
    &[[A, B, C], [C, B, A], [B, C, A], [A, C, B]],
    &[[A, B, C], [B, C, A], [C, A, B], [A, C, B], [B, C, A]],
];

/// The order of timed runs for one session: `runs_per_side` rounds, each round taking every side
/// once, flattened into one list. Each side appears exactly `runs_per_side` times.
///
/// The order within a round is counterbalanced, so no side is systematically first or last:
/// with a control, rounds go `ABC CBA BCA ACB CAB BAC` (`A` is [`Side::Base`], `B` the candidate,
/// `C` the control) and repeat; without one, `AB BA AB BA`. Run the list from front to back.
///
/// The first run is always [`Side::Base`], so a cold start lands on the original. One cold run is
/// shrugged off by the medians, but a warm-up that lasts several runs is not. Either run one
/// discarded warm-up round first, or use [`interleave_seeded`], which also rotates who goes first.
pub fn interleave(runs_per_side: u32, with_control: bool) -> Vec<Side> {
    let rounds = runs_per_side as usize;
    if !with_control {
        return (0..rounds).flat_map(|i| if i % 2 == 0 { [A, B] } else { [B, A] }).collect();
    }
    let mut out = Vec::with_capacity(rounds * 3);
    for _ in 0..rounds / SIX.len() {
        out.extend(SIX.iter().flatten());
    }
    out.extend(REST[rounds % SIX.len()].iter().flatten());
    out
}

/// The six ways to name the three sides of the plan.
const NAMINGS: [[Side; 3]; 6] = [[A, B, C], [A, C, B], [B, A, C], [B, C, A], [C, A, B], [C, B, A]];

/// Like [`interleave`], but `seed` decides which side plays which part of the pattern, so over many
/// sessions every side takes its turn at going first and a cold start is not always paid by the
/// original. The same `seed` always gives the same order. Every property of [`interleave`] holds
/// (each side exactly `runs_per_side` times, counterbalanced slots) because the sides are only
/// renamed, never reordered inside the pattern.
pub fn interleave_seeded(runs_per_side: u32, with_control: bool, seed: u64) -> Vec<Side> {
    let pick = mix(seed, ORDER_SALT);
    let naming = if with_control {
        NAMINGS[(pick % 6) as usize % NAMINGS.len()]
    } else if pick.is_multiple_of(2) {
        [A, B, C]
    } else {
        [B, A, C]
    };
    let rename = |side: Side| match side {
        A => naming[0],
        B => naming[1],
        C => naming[2],
    };
    interleave(runs_per_side, with_control).into_iter().map(rename).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Side; 3] = [A, B, C];

    /// How often `side` sits at slot `slot` of its round.
    fn at_slot(order: &[Side], width: usize, side: Side, slot: usize) -> usize {
        order.chunks(width).filter(|round| round[slot] == side).count()
    }

    fn spread(counts: impl Iterator<Item = usize>) -> usize {
        let v: Vec<usize> = counts.collect();
        v.iter().max().copied().unwrap_or(0) - v.iter().min().copied().unwrap_or(0)
    }

    #[test]
    fn every_side_appears_exactly_the_asked_number_of_times() {
        for runs in 0..=30u32 {
            for with_control in [false, true] {
                let order = interleave(runs, with_control);
                let sides: &[Side] = if with_control { &ALL } else { &ALL[..2] };
                assert_eq!(order.len(), runs as usize * sides.len());
                for side in sides {
                    assert_eq!(order.iter().filter(|s| *s == side).count(), runs as usize, "{runs} {with_control}");
                }
                if !with_control {
                    assert!(!order.contains(&C));
                }
            }
        }
    }

    #[test]
    fn every_round_takes_each_side_once() {
        for runs in 1..=13u32 {
            let order = interleave(runs, true);
            for round in order.chunks(3) {
                let mut r = round.to_vec();
                r.sort();
                assert_eq!(r, ALL.to_vec());
            }
        }
    }

    #[test]
    fn no_side_is_systematically_first_or_last() {
        for runs in 1..=10u32 {
            let order = interleave(runs, true);
            let firsts = spread(ALL.iter().map(|s| at_slot(&order, 3, *s, 0)));
            let lasts = spread(ALL.iter().map(|s| at_slot(&order, 3, *s, 2)));
            assert!(firsts <= 1 && lasts <= 1, "runs {runs}: firsts {firsts}, lasts {lasts}");
        }
    }

    #[test]
    fn the_average_slot_is_equal_for_every_side_except_after_a_lone_round() {
        for runs in 1..=30u32 {
            let order = interleave(runs, true);
            let slot_sum =
                |side: Side| -> usize { order.chunks(3).map(|r| r.iter().position(|s| *s == side).unwrap_or(0)).sum() };
            let gap = spread(ALL.iter().map(|s| slot_sum(*s)));
            if runs % 6 == 1 {
                assert!(gap <= 2, "runs {runs}: gap {gap}");
            } else {
                assert_eq!(gap, 0, "runs {runs}");
            }
        }
    }

    #[test]
    fn a_full_block_of_six_rounds_follows_the_documented_pattern() {
        let order = interleave(6, true);
        let letters: String = order
            .iter()
            .map(|s| match s {
                A => 'A',
                B => 'B',
                C => 'C',
            })
            .collect();
        assert_eq!(letters, "ABCCBABCAACBCABBAC");
    }

    #[test]
    fn without_a_control_the_two_sides_swap_places_each_round() {
        assert_eq!(interleave(4, false), vec![A, B, B, A, A, B, B, A]);
        for runs in 1..=10u32 {
            let order = interleave(runs, false);
            let firsts = spread([A, B].iter().map(|s| at_slot(&order, 2, *s, 0)));
            assert!(firsts <= 1, "runs {runs}");
        }
    }

    #[test]
    fn the_plain_order_always_starts_with_the_original() {
        for runs in 1..=8u32 {
            assert_eq!(interleave(runs, true)[0], A);
            assert_eq!(interleave(runs, false)[0], A);
        }
    }

    #[test]
    fn a_seeded_order_is_repeatable_and_balanced_for_every_seed() {
        for seed in 0..40u64 {
            for runs in 1..=10u32 {
                let order = interleave_seeded(runs, true, seed);
                assert_eq!(order, interleave_seeded(runs, true, seed));
                for side in ALL {
                    assert_eq!(order.iter().filter(|s| **s == side).count(), runs as usize);
                }
                let firsts = spread(ALL.iter().map(|s| at_slot(&order, 3, *s, 0)));
                let lasts = spread(ALL.iter().map(|s| at_slot(&order, 3, *s, 2)));
                assert!(firsts <= 1 && lasts <= 1, "seed {seed} runs {runs}");
                let plain = interleave_seeded(runs, false, seed);
                assert_eq!(plain.len(), runs as usize * 2);
                assert!(!plain.contains(&C));
                assert!(spread([A, B].iter().map(|s| at_slot(&plain, 2, *s, 0))) <= 1);
            }
        }
    }

    #[test]
    fn seeds_rotate_who_goes_first() {
        for with_control in [true, false] {
            let firsts: std::collections::HashSet<Side> =
                (0..60u64).map(|seed| interleave_seeded(3, with_control, seed)[0]).collect();
            assert_eq!(firsts.len(), if with_control { 3 } else { 2 }, "{firsts:?}");
        }
        // and the original is not first more than about half of the time for three sides
        let base_first = (0..300u64).filter(|s| interleave_seeded(5, true, *s)[0] == A).count();
        assert!((60..=140).contains(&base_first), "{base_first}");
    }

    #[test]
    fn zero_runs_is_an_empty_plan() {
        assert!(interleave(0, true).is_empty());
        assert!(interleave(0, false).is_empty());
    }

    #[test]
    fn one_run_each_is_one_round() {
        assert_eq!(interleave(1, true), vec![A, B, C]);
        assert_eq!(interleave(1, false), vec![A, B]);
    }
}
