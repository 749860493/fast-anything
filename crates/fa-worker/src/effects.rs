//! A replay may remove redundant reads. It cannot remove a recorded write just
//! because the program returns the same value. Treat unknown effects conservatively.
use fa_core::capture::Effect;
use fa_proof::compare::{self, Answer, Mismatch, Rules};

fn may_write(effect: &Effect) -> bool {
    let request = &effect.request;
    match effect.kind.as_str() {
        "env" | "file-read" => false,
        "http" => {
            let method = request
                .get("method")
                .and_then(|v| v.as_str())
                .or_else(|| effect.key.split_ascii_whitespace().next())
                .unwrap_or_default();
            !matches!(method.to_ascii_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS")
        }
        "sql" => {
            let sql = request.get("sql").and_then(|v| v.as_str()).unwrap_or(&effect.key);
            let statement = sql.trim().trim_end_matches(';');
            // Multi-statement scripts and unrecognized statements might have side effects.
            let mut words = statement.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_');
            let first = words.next().unwrap_or_default();
            // SELECT INTO materializes data. EXPLAIN ANALYZE can run an actual
            // write. Prefer a conservative rejection when we cannot tell.
            statement.contains(';')
                || !matches!(first.to_ascii_uppercase().as_str(), "SELECT" | "VALUES")
                || words.any(|w| w.eq_ignore_ascii_case("into"))
        }
        _ => true,
    }
}

pub(super) fn difference(a: &Answer, b: &Answer, rules: &Rules, effects: &[Effect]) -> Option<Mismatch> {
    compare::compare(a, b, rules)
        .or_else(|| compare::compare_dropped_writes(a, b, |i| effects.get(i as usize).is_none_or(may_write)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unused_reads_are_fine_but_a_missing_write_blocks_the_trial() {
        for (kind, key, write) in [
            ("sql", "select count(*) from t", false),
            ("sql", "INSERT INTO t VALUES (?)", true),
            ("sql", "SELECT 1; DELETE FROM t", true),
            ("sql", "select 1 into audit", true),
            ("sql", "EXPLAIN (ANALYZE) DELETE FROM t", true),
            ("sql", "with rows as (select 1) update t set n = 2", true),
            ("http", "POST /events", true),
            ("http", "GET /events", false),
            ("env", "X", false),
            ("file-read", "input.txt", false),
            ("unrecognized", "?", true),
        ] {
            let a = Answer::default();
            let b = Answer { effects_unused: vec![0], ..Answer::default() };
            let effects = [Effect { kind: kind.into(), key: key.into(), ..Effect::default() }];
            assert_eq!(difference(&a, &b, &Rules::default(), &effects).is_some(), write, "{key}");
            assert!(difference(&b, &b, &Rules::default(), &effects).is_none());
        }
    }
}
