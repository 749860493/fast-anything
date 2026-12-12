//! A small glob matcher for project paths, so no other crate is needed for it.
//!
//! - `*` matches any run of characters except `/`; `?` matches one such character.
//! - `**` matches any run of characters including `/`. As a whole segment (`a/**/b`) it also
//!   matches no folder at all, so `a/**/b` matches `a/b`.
//! - `[abc]`, `[a-z]` and `[!abc]` match one character except `/`.
//! - `{a,b}` matches either alternative, and may be nested.
//! - A pattern ending in `/` means everything below that folder (`dist/` is `dist/**`).
//! - Matching is on the whole path, case-sensitive, with `/` as the only separator. A pattern
//!   with no `/` in it matches only a path with no `/` in it: write `**/*.lock` for any depth.
//!
//! Paths and patterns may use `\`; both are matched with `/`.

/// Most alternatives one pattern may expand to, so `{a,b}{c,d}...` cannot blow up.
const MAX_EXPANSIONS: usize = 512;

/// Whether `path` (relative, `/` or `\` separated, an optional leading `./`) matches `pattern`.
pub fn glob_match(pattern: &str, path: &str) -> bool {
    let path: Vec<char> = fa_core::norm_path(path).chars().collect();
    let mut pattern = pattern.replace('\\', "/");
    if let Some(rest) = pattern.strip_prefix("./") {
        pattern = rest.to_string();
    }
    if pattern.ends_with('/') {
        pattern.push_str("**");
    }
    expand_braces(&pattern).iter().any(|alternative| matches_one(&parse(alternative), &path))
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Literal(char),
    /// `?`
    AnyChar,
    /// `*`
    Star,
    /// `**`
    DoubleStar,
    /// `**/` at the start of a segment: any number of whole folders, including none.
    AnyFolders,
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

fn parse(pattern: &str) -> Vec<Token> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                let mut run = 1;
                while chars.get(i + run) == Some(&'*') {
                    run += 1;
                }
                let at_segment_start = i == 0 || chars[i - 1] == '/';
                if run >= 2 && at_segment_start && chars.get(i + run) == Some(&'/') {
                    tokens.push(Token::AnyFolders);
                    i += run + 1;
                } else {
                    tokens.push(if run >= 2 { Token::DoubleStar } else { Token::Star });
                    i += run;
                }
            }
            '?' => {
                tokens.push(Token::AnyChar);
                i += 1;
            }
            '[' => match parse_class(&chars, i) {
                Some((token, next)) => {
                    tokens.push(token);
                    i = next;
                }
                None => {
                    tokens.push(Token::Literal('['));
                    i += 1;
                }
            },
            c => {
                tokens.push(Token::Literal(c));
                i += 1;
            }
        }
    }
    tokens
}

/// Parses `[...]` starting at `start`; returns the token and the index after the `]`.
fn parse_class(chars: &[char], start: usize) -> Option<(Token, usize)> {
    let mut i = start + 1;
    let negated = matches!(chars.get(i), Some('!' | '^'));
    if negated {
        i += 1;
    }
    let mut ranges = Vec::new();
    let mut first = true;
    loop {
        let c = *chars.get(i)?;
        if c == ']' && !first {
            return Some((Token::Class { negated, ranges }, i + 1));
        }
        first = false;
        if chars.get(i + 1) == Some(&'-') && chars.get(i + 2).is_some_and(|end| *end != ']') {
            let end = chars[i + 2];
            ranges.push((c.min(end), c.max(end)));
            i += 3;
        } else {
            ranges.push((c, c));
            i += 1;
        }
    }
}

/// Every pattern a `{a,b}` pattern stands for. A brace pair without a comma is literal.
fn expand_braces(pattern: &str) -> Vec<String> {
    let chars: Vec<char> = pattern.chars().collect();
    let Some(open) = chars.iter().position(|c| *c == '{') else {
        return vec![pattern.to_string()];
    };
    let mut depth = 0;
    let mut close = None;
    let mut commas = Vec::new();
    for (i, c) in chars.iter().enumerate().skip(open) {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(i);
                    break;
                }
            }
            ',' if depth == 1 => commas.push(i),
            _ => {}
        }
    }
    let Some(close) = close.filter(|_| !commas.is_empty()) else {
        // Not a real alternative: keep the brace as text and look at the rest.
        let head: String = chars[..=open].iter().collect();
        let tail: String = chars[open + 1..].iter().collect();
        return expand_braces(&tail).into_iter().take(MAX_EXPANSIONS).map(|rest| format!("{head}{rest}")).collect();
    };
    let head: String = chars[..open].iter().collect();
    let tail: String = chars[close + 1..].iter().collect();
    let mut bounds = vec![open];
    bounds.extend(commas);
    bounds.push(close);
    let mut out = Vec::new();
    for pair in bounds.windows(2) {
        let option: String = chars[pair[0] + 1..pair[1]].iter().collect();
        for rest in expand_braces(&format!("{option}{tail}")) {
            out.push(format!("{head}{rest}"));
            if out.len() >= MAX_EXPANSIONS {
                return out;
            }
        }
    }
    out
}

/// Whether the whole `path` matches the tokens (dynamic programming, no backtracking blow-up).
fn matches_one(tokens: &[Token], path: &[char]) -> bool {
    let n = tokens.len();
    let m = path.len();
    // next_slash[j]: the index of the first `/` at or after j.
    let mut next_slash = vec![usize::MAX; m + 1];
    for j in (0..m).rev() {
        next_slash[j] = if path[j] == '/' { j } else { next_slash[j + 1] };
    }
    // ok[i][j]: tokens[i..] match path[j..].
    let mut ok = vec![vec![false; m + 1]; n + 1];
    ok[n][m] = true;
    for i in (0..n).rev() {
        for j in (0..=m).rev() {
            let here = path.get(j).copied();
            let not_slash = here.is_some_and(|c| c != '/');
            ok[i][j] = match &tokens[i] {
                Token::Literal(c) => here == Some(*c) && ok[i + 1][j + 1],
                Token::AnyChar => not_slash && ok[i + 1][j + 1],
                Token::Class { negated, ranges } => {
                    not_slash
                        && here.is_some_and(|c| ranges.iter().any(|(lo, hi)| *lo <= c && c <= *hi) != *negated)
                        && ok[i + 1][j + 1]
                }
                Token::Star => ok[i + 1][j] || (not_slash && ok[i][j + 1]),
                Token::DoubleStar => ok[i + 1][j] || (here.is_some() && ok[i][j + 1]),
                Token::AnyFolders => ok[i + 1][j] || (j < m && next_slash[j] != usize::MAX && ok[i][next_slash[j] + 1]),
            };
        }
    }
    ok[0][0]
}

#[cfg(test)]
mod tests {
    use super::glob_match;

    #[test]
    fn matches_a_table_of_patterns() {
        let yes = [
            ("*.py", "app.py"),
            ("src/*.py", "src/app.py"),
            ("**", "a/b/c.txt"),
            ("**", "c.txt"),
            ("**/*.py", "app.py"),
            ("**/*.py", "a/b/app.py"),
            ("a/**/b", "a/b"),
            ("a/**/b", "a/x/y/b"),
            ("a/**", "a/b"),
            ("a/**", "a/b/c/d"),
            ("tests/**", "tests/unit/test_a.py"),
            ("dist/", "dist/bundle.js"),
            ("dist/", "dist/deep/bundle.js"),
            ("a?c", "abc"),
            ("file[0-9].txt", "file7.txt"),
            ("file[!0-9].txt", "fileX.txt"),
            ("file[^0-9].txt", "fileX.txt"),
            ("**/*.{py,pyi}", "pkg/mod.pyi"),
            ("**/*.{py,pyi}", "mod.py"),
            ("{src,lib}/**/*.rs", "lib/a/b.rs"),
            ("{a,{b,c}}/x", "c/x"),
            ("src/**/test_*.py", "src/a/b/test_x.py"),
            ("shop/orders.py::*", "shop/orders.py::total"),
            ("**::Cart.total", "shop/cart.py::Cart.total"),
            ("*", "README"),
            ("fast.toml", "fast.toml"),
            ("./fast.toml", "fast.toml"),
            ("fast.toml", "./fast.toml"),
            ("src\\*.py", "src/app.py"),
            ("src/*.py", "src\\app.py"),
            ("naïve/*.txt", "naïve/café.txt"),
            ("a?", "aé"),
            ("[]]", "]"),
            ("a[", "a["),
            ("{x}", "{x}"),
            ("**/**/a", "a"),
            ("a/**/**/b", "a/b"),
        ];
        for (pattern, path) in yes {
            assert!(glob_match(pattern, path), "{pattern} should match {path}");
        }
        let no = [
            ("*.py", "src/app.py"),
            ("*.py", "app.pyc"),
            ("src/*.py", "src/a/app.py"),
            ("a/**", "a"),
            ("a/**/b", "a/xb"),
            ("a/**/b", "ab"),
            ("a/**/b", "a/b/c"),
            ("**/*.py", "app.txt"),
            ("dist/", "dist"),
            ("dist/", "distant/a"),
            ("a?c", "a/c"),
            ("a?c", "ac"),
            ("file[0-9].txt", "fileX.txt"),
            ("file[!0-9].txt", "file7.txt"),
            ("**/*.{py,pyi}", "mod.pyc"),
            ("fast.toml", "sub/fast.toml"),
            ("fast.toml", "Fast.toml"),
            ("*", "a/b"),
            ("a*b", "a/b"),
            ("{src,lib}/*.rs", "bin/a.rs"),
            ("", "a"),
        ];
        for (pattern, path) in no {
            assert!(!glob_match(pattern, path), "{pattern} should not match {path}");
        }
    }

    #[test]
    fn a_double_star_inside_a_name_is_a_plain_run_of_any_characters() {
        // `a**b` is not a whole segment, so it is a plain run of any characters.
        assert!(glob_match("a**b", "a/x/b"));
        assert!(glob_match("a**b", "ab"));
    }

    #[test]
    fn many_stars_do_not_blow_up() {
        let pattern = "*a*a*a*a*a*a*a*a*a*a*a*a*b";
        let path = "a".repeat(200);
        assert!(!glob_match(pattern, &path));
    }

    #[test]
    fn brace_expansion_is_capped() {
        let pattern = "{a,b}".repeat(30);
        assert!(!glob_match(&pattern, "zzz"));
    }
}
