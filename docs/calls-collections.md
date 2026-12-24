# Indexing repeated membership checks

When a captured Rust or Go function scans an integer slice for every probe, Fast Anything can try building one hash set per call. Only the lookup slice goes into the set. The outer loop still visits every probe in its original order, including duplicates.

For example, given lookup values `[7, 7, 2]` and probes `[2, 4, 7, 2]`, both counting rules return `3` and the Rust filter returns `[2, 7, 2]`. Duplicates in the lookup slice do not multiply a match.

| Rule | Recognized computation |
|---|---|
| `rust-index-membership-count` | Loop over a borrowed integer slice, use `contains` on the other slice and increment a `usize` counter |
| `rust-index-membership-filter` | Use the same membership test and push each matching probe into a new `Vec` |
| `go-index-membership-count` | Two range loops over integer slices, with an increment followed by `break` on equality |

Each rule requires the captured declaration name and line, two slices of the same integer type and a complete matching loop. The editor leaves the signature and surrounding source intact. It skips ambiguous declarations, comments in the matched code, side effects, alternative equality tests and loops that count every matching pair.

For `n` probes and `m` lookup elements, building a set changes the worst-case nested scan of `n × m` comparisons to roughly `n + m` operations on average. The index takes additional memory and may slow down small inputs. Compare the candidate against the original under call replay, then check timing and memory on the full workload before accepting a change.
