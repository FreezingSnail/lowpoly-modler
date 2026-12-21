//! TOON 4.4 scene inspection output. The desktop transport supplies typed
//! values. Emit a single text document, including nested tabular columns
//! for repeated transforms, without invoking Node in the desktop helper.
use serde_json::Value;
use std::fmt::Write;

fn quoted(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            '\0'..='\x1f' => write!(out, "\\u{:04x}", c as u32).unwrap(),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

fn key(name: &str) -> String {
    if name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
    {
        name.to_owned()
    } else {
        quoted(name)
    }
}

fn scalar(value: &Value) -> String {
    match value {
        Value::String(s) => {
            if s.is_empty()
                || s.trim() != s
                || s.starts_with(['-', '#', '\u{feff}'])
                || matches!(s.as_str(), "true" | "false" | "null")
                || s.parse::<f64>().is_ok()
                || s.contains([',', ':', '"', '\\', '[', ']', '{', '}'])
                || s.chars()
                    .any(|c| c <= '\x1f' || matches!(c, '\u{2028}' | '\u{2029}'))
            {
                quoted(s)
            } else {
                s.clone()
            }
        }
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap();
            if f == 0.0 {
                "0".into()
            } else {
                f.to_string()
            }
        }
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        _ => unreachable!("compound value in TOON scalar column"),
    }
}

// A nested header is safe only if every row has exactly the same keys
// at each level. Null and missing fields must never be conflated.
fn header(value: &Value) -> Option<String> {
    let fields = value.as_object()?;
    if fields.is_empty() {
        return None;
    }
    let mut columns = Vec::new();
    for (name, child) in fields {
        let mut column = key(name);
        if child.is_array() {
            return None;
        }
        if child.is_object() {
            column.push_str(&header(child)?);
        }
        columns.push(column);
    }
    Some(format!("{{{}}}", columns.join(",")))
}

fn same_shape(template: &Value, row: &Value) -> bool {
    match (template.as_object(), row.as_object()) {
        (Some(a), Some(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|other| same_shape(v, other)))
        }
        (None, None) => !row.is_array(),
        _ => false,
    }
}

fn cells(template: &Value, row: &Value, out: &mut Vec<String>) {
    if let Some(fields) = template.as_object() {
        for (name, child) in fields {
            cells(child, &row[name], out);
        }
    } else {
        out.push(scalar(row));
    }
}

fn field(out: &mut String, name: &str, value: &Value, indent: usize) {
    match value {
        Value::Object(fields) => {
            if !name.is_empty() {
                out.push_str(name);
                out.push(':');
            }
            for (k, child) in fields {
                write!(out, "\n{:indent$}", "").unwrap();
                field(out, &key(k), child, indent + 2);
            }
        }
        Value::Array(rows) => {
            if rows.is_empty() {
                if !name.is_empty() {
                    out.push_str(name);
                    out.push_str(": ");
                }
                out.push_str("[]");
                return;
            }
            write!(out, "{name}[{}]", rows.len()).unwrap();
            if rows.iter().all(|v| !v.is_object() && !v.is_array()) {
                out.push_str(": ");
                out.push_str(&rows.iter().map(scalar).collect::<Vec<_>>().join(","));
            } else if let Some(columns) =
                header(&rows[0]).filter(|_| rows.iter().all(|row| same_shape(&rows[0], row)))
            {
                write!(out, "{columns}:").unwrap();
                for row in rows {
                    let mut values = Vec::new();
                    cells(&rows[0], row, &mut values);
                    write!(out, "\n{:indent$}{}", "", values.join(",")).unwrap();
                }
            } else {
                out.push(':');
                for row in rows {
                    write!(out, "\n{:indent$}-", "").unwrap();
                    if let Some(fields) = row.as_object() {
                        for (i, (k, child)) in fields.iter().enumerate() {
                            if i == 0 {
                                out.push(' ');
                            } else {
                                write!(out, "\n{:width$}", "", width = indent + 2).unwrap();
                            }
                            field(out, &key(k), child, indent + 4);
                        }
                    } else {
                        out.push(' ');
                        field(out, "", row, indent + 2);
                    }
                }
            }
        }
        _ => {
            if !name.is_empty() {
                out.push_str(name);
                out.push_str(": ");
            }
            out.push_str(&scalar(value));
        }
    }
}

pub(super) fn encode(value: &Value) -> String {
    let mut out = String::from("# TOON 4.4");
    if !value.is_object() || value.as_object().is_some_and(|fields| fields.is_empty()) {
        out.push('\n');
    }
    field(&mut out, "", value, 0);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_transform_columns_and_ambiguous_strings() {
        let text = encode(&json!({"items":[
            {"id":"007","pos":{"x":1.0,"y":-0.5}},
            {"id":"a,b","pos":{"x":0.0,"y":null}}
        ]}));
        assert_eq!(
            text,
            "# TOON 4.4\nitems[2]{id,pos{x,y}}:\n  \"007\",1,-0.5\n  \"a,b\",0,null"
        );
        assert_eq!(scalar(&json!("a\n\u{1}b")), r#""a\n\u0001b""#);
    }

    #[test]
    fn optional_fields_and_arrays_keep_their_shape() {
        let text = encode(&json!({"rows":[{"a":[1,2]},{"b":"true"},{},[],false]}));
        assert_eq!(
            text,
            "# TOON 4.4\nrows[5]:\n  - a[2]: 1,2\n  - b: \"true\"\n  -\n  - []\n  - false"
        );
    }

    #[test]
    fn line_separators_are_escaped_in_keys_and_values() {
        let text = encode(&json!({"line\u{2028}key":"value\u{2029}tail"}));
        assert_eq!(text, "# TOON 4.4\n\"line\\u2028key\": \"value\\u2029tail\"");
        assert_eq!(scalar(&json!("\u{2028}")), r#""\u2028""#);
    }

    #[test]
    fn empty_root_object_is_a_valid_document() {
        assert_eq!(encode(&json!({})), "# TOON 4.4\n");
    }
}
