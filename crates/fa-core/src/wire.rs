//! The wire format for values that cross between a language runtime and fast-anything.
//!
//! A value is JSON. What JSON can't say is written as an object with a `"$t"` tag:
//!
//! | tag | fields | meaning |
//! |---|---|---|
//! | `float` | `v`: `"NaN"`, `"Infinity"`, `"-Infinity"`, `"-0.0"` | floats JSON has no literal for |
//! | `int` | `v`: decimal string | an integer beyond ±2^53 (Python int, JS BigInt) |
//! | `bytes` | `b64`, optional `class` | bytes and `Uint8Array`; `class` names another type: `bytearray`, `memoryview`, `Buffer`, `ArrayBuffer`, `DataView` |
//! | `tuple` | `v`: array | Python tuple |
//! | `set` | `v`: array (sorted when the elements allow), optional `frozen: true` | set, frozenset, JS `Set` |
//! | `map` | `v`: array of `[key, value]` pairs, in order | a dict with non-string keys, JS `Map` |
//! | `dict` | `v`: array of `[key, value]` pairs, in order | a string-keyed dict / plain JS object whose keys are not in sorted order |
//! | `date`, `datetime`, `time`, `timedelta` | `v`: ISO 8601 string (exact decimal seconds for timedelta) | |
//! | `decimal` | `v`: string | `decimal.Decimal` |
//! | `undefined` | | JS `undefined` |
//! | `object` | `class`, `fields`: object | a dataclass, a plain class instance, a pydantic model; also `Error`, `RegExp`, `URL`, `Path`, `UUID` and the like, with the fields that rebuild them |
//! | `ndarray` | `dtype`, `shape`, `b64`, optional `scalar: true` | a NumPy array or scalar, or a typed array other than `Uint8Array` (shape `[length]`) |
//! | `shared` | `id`, `v` | the first appearance of a value that appears more than once in the same case (shared or cyclic); ids count from 1 in order of first appearance |
//! | `ref` | `id` | a later appearance of the `shared` value with that id |
//! | `opaque` | `class`, `repr` | not data (a socket, a generator, a function): the case is unusable |
//!
//! A plain JSON object is a string-keyed dict / plain JS object **whose keys are in sorted order**
//! (by Unicode code point). The order of keys is part of a value: it decides what iterating gives.
//! JSON objects don't keep it on their way through fast-anything, so an encoder writes a dict whose
//! keys are in any other order as `dict`, and a decoder rebuilds it in the order of the pairs. (The
//! fields of an `object` carry no order.) A key in user data that is `t`
//! after one or more `$` gets one more `$` (`"$t"` is written `"$$t"`, `"$$t"` is written
//! `"$$$t"`), and reading takes it off again. A class is named `module.QualifiedName`. Probes and
//! harnesses in every language implement exactly this table, so that fast-anything can compare,
//! show and vary values without knowing the language they came from.

use serde_json::Value;

pub const TAG: &str = "$t";

/// The tag of a tagged value, `None` for plain JSON.
pub fn tag(value: &Value) -> Option<&str> {
    value.as_object()?.get(TAG)?.as_str()
}

/// Whether `value` holds anything that isn't data, at any depth.
pub fn contains_opaque(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(contains_opaque),
        Value::Object(map) => tag(value) == Some("opaque") || map.values().any(contains_opaque),
        _ => false,
    }
}

/// What a person would call the value's type: `int`, `str`, `list`, `tuple`, `Cart`, `ndarray`.
pub fn type_name(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(_) => "bool".into(),
        Value::Number(n) => if n.is_f64() { "float" } else { "int" }.into(),
        Value::String(_) => "str".into(),
        Value::Array(_) => "list".into(),
        Value::Object(map) => match tag(value) {
            Some("object") | Some("opaque") => map
                .get("class")
                .and_then(Value::as_str)
                .unwrap_or("object")
                .rsplit('.')
                .next()
                .unwrap_or("object")
                .into(),
            Some(t) => t.into(),
            None => "dict".into(),
        },
    }
}

/// The value as source-like text, cut to about `max` characters: `[1, 2, "a", …]`,
/// `Cart(items=[…], total=12.5)`. For messages and reports, never for comparison.
pub fn preview(value: &Value, max: usize) -> String {
    let mut out = String::new();
    write_preview(value, max, &mut out);
    if out.chars().count() > max {
        let cut: String = out.chars().take(max.saturating_sub(1)).collect();
        format!("{cut}…")
    } else {
        out
    }
}

fn write_seq(items: &[Value], open: &str, close: &str, max: usize, out: &mut String) {
    out.push_str(open);
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        if out.len() > max {
            out.push('…');
            break;
        }
        write_preview(item, max, out);
    }
    out.push_str(close);
}

fn write_preview(value: &Value, max: usize, out: &mut String) {
    if out.len() > max {
        return;
    }
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => out.push_str(&serde_json::to_string(s).unwrap_or_default()),
        Value::Array(items) => write_seq(items, "[", "]", max, out),
        Value::Object(map) => {
            let inner = |key: &str| map.get(key).cloned().unwrap_or(Value::Null);
            let text = |key: &str| map.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            match tag(value) {
                Some("float") | Some("int") | Some("decimal") => out.push_str(&text("v")),
                Some("undefined") => out.push_str("undefined"),
                Some("bytes") => out.push_str(&format!("<{} bytes>", text("b64").len() / 4 * 3)),
                Some("tuple") => write_seq(inner("v").as_array().map_or(&[][..], Vec::as_slice), "(", ")", max, out),
                Some("set") => write_seq(inner("v").as_array().map_or(&[][..], Vec::as_slice), "{", "}", max, out),
                Some("map") | Some("dict") => {
                    out.push('{');
                    for (i, pair) in inner("v").as_array().map_or(&[][..], Vec::as_slice).iter().enumerate() {
                        if i > 0 {
                            out.push_str(", ");
                        }
                        if out.len() > max {
                            out.push('…');
                            break;
                        }
                        write_preview(pair.get(0).unwrap_or(&Value::Null), max, out);
                        out.push_str(": ");
                        write_preview(pair.get(1).unwrap_or(&Value::Null), max, out);
                    }
                    out.push('}');
                }
                Some("date") | Some("datetime") | Some("time") | Some("timedelta") => out.push_str(&text("v")),
                Some("object") => {
                    out.push_str(&type_name(value));
                    out.push('(');
                    if let Some(fields) = map.get("fields").and_then(Value::as_object) {
                        for (i, (k, v)) in fields.iter().enumerate() {
                            if i > 0 {
                                out.push_str(", ");
                            }
                            if out.len() > max {
                                out.push('…');
                                break;
                            }
                            out.push_str(k);
                            out.push('=');
                            write_preview(v, max, out);
                        }
                    }
                    out.push(')');
                }
                Some("ndarray") => out.push_str(&format!("ndarray({}, shape={})", text("dtype"), inner("shape"))),
                Some("shared") => write_preview(&inner("v"), max, out),
                Some("ref") => out.push_str("<same as above>"),
                Some("opaque") => out.push_str(&format!("<{}>", text("class"))),
                _ => {
                    out.push('{');
                    for (i, (k, v)) in map.iter().enumerate() {
                        if i > 0 {
                            out.push_str(", ");
                        }
                        if out.len() > max {
                            out.push('…');
                            break;
                        }
                        out.push_str(&serde_json::to_string(k).unwrap_or_default());
                        out.push_str(": ");
                        write_preview(v, max, out);
                    }
                    out.push('}');
                }
            }
        }
    }
}

/// A copy of `value` with every field whose key contains one of `needles` (case-insensitive)
/// replaced by `"«redacted»"`. Applied before a value is shown to an agent or written to a report.
pub fn redact(value: &Value, needles: &[String]) -> Value {
    let needles: Vec<String> = needles.iter().map(|n| n.to_ascii_lowercase()).collect();
    redact_with(value, &needles)
}

fn redact_with(value: &Value, needles: &[String]) -> Value {
    let secret = |key: &str| {
        let key = key.to_ascii_lowercase();
        needles.iter().any(|n| !n.is_empty() && key.contains(n.as_str()))
    };
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|v| redact_with(v, needles)).collect()),
        Value::Object(map) if matches!(tag(value), Some("dict") | Some("map")) => {
            // pairs: the key is the first element of each
            let pairs = map.get("v").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let pairs: Vec<Value> = pairs
                .iter()
                .map(|pair| match pair.as_array().map(Vec::as_slice) {
                    Some([Value::String(k), _]) if secret(k) => {
                        Value::Array(vec![Value::String(k.clone()), Value::String("«redacted»".into())])
                    }
                    Some([k, v]) => Value::Array(vec![k.clone(), redact_with(v, needles)]),
                    _ => pair.clone(),
                })
                .collect();
            let mut out = map.clone();
            out.insert("v".into(), Value::Array(pairs));
            Value::Object(out)
        }
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    if k != TAG && secret(k) {
                        (k.clone(), Value::String("«redacted»".into()))
                    } else {
                        (k.clone(), redact_with(v, needles))
                    }
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn previews_read_like_source() {
        assert_eq!(preview(&json!([1, "a", null, true]), 80), r#"[1, "a", null, true]"#);
        assert_eq!(preview(&json!({"$t": "tuple", "v": [1, 2]}), 80), "(1, 2)");
        assert_eq!(preview(&json!({"$t": "float", "v": "NaN"}), 80), "NaN");
        assert_eq!(
            preview(&json!({"$t": "object", "class": "shop.Cart", "fields": {"total": 12.5}}), 80),
            "Cart(total=12.5)"
        );
        let long = preview(&json!((0..500).collect::<Vec<_>>()), 30);
        assert!(long.chars().count() <= 30 && long.ends_with('…'), "{long}");
    }

    #[test]
    fn types_and_opaque() {
        assert_eq!(type_name(&json!(1)), "int");
        assert_eq!(type_name(&json!(1.5)), "float");
        assert_eq!(type_name(&json!({"a": 1})), "dict");
        assert_eq!(type_name(&json!({"$t": "set", "v": []})), "set");
        assert_eq!(type_name(&json!({"$t": "object", "class": "a.b.Cart", "fields": {}})), "Cart");
        assert!(contains_opaque(&json!([1, {"x": {"$t": "opaque", "class": "socket", "repr": ""}}])));
        assert!(!contains_opaque(&json!([1, {"x": 2}])));
    }

    #[test]
    fn secrets_are_masked_by_key() {
        let v = json!({"user": "ada", "Password": "hunter2", "nested": [{"api_key": "k", "n": 1}]});
        let r = redact(&v, &["password".into(), "api_key".into()]);
        assert_eq!(r, json!({"user": "ada", "Password": "«redacted»", "nested": [{"api_key": "«redacted»", "n": 1}]}));
    }

    #[test]
    fn a_dict_with_its_own_key_order_reads_and_masks_like_a_dict() {
        let v = json!({"$t": "dict", "v": [["zeta", 1], ["token", "abc"], ["alpha", [{"password": "x"}]]]});
        assert_eq!(type_name(&v), "dict");
        assert_eq!(preview(&v, 80), r#"{"zeta": 1, "token": "abc", "alpha": [{"password": "x"}]}"#);
        let r = redact(&v, &["token".into(), "password".into()]);
        assert_eq!(
            r,
            json!({"$t": "dict", "v": [["zeta", 1], ["token", "«redacted»"], ["alpha", [{"password": "«redacted»"}]]]})
        );
        assert_eq!(
            preview(&json!({"$t": "shared", "id": 1, "v": [1, {"$t": "ref", "id": 1}]}), 80),
            "[1, <same as above>]"
        );
    }
}
