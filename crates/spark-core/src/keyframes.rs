//! Document-level CSS `@keyframes`: validation, canonicalization, extraction from `<style>`
//! blocks, layout-property hints and reference scanning for code export.

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    css::{kebab, split_top, valid_prop},
    style::fmt_num,
};

/// One stop inside a `@keyframes` body (`from`, `50%`, `0%, 100%`, …) and its declarations.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct KeyframeStop {
    pub selectors: Vec<String>,
    pub declarations: Vec<(String, String)>,
}

/// Validates a `@keyframes` name: CSS identifier `[A-Za-z_-][A-Za-z0-9_-]*`, not starting with a
/// digit or `--`.
pub fn validate_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 128 {
        return Err(format!("keyframe name `{name}` must be 1-128 characters"));
    }
    if name.starts_with("--") {
        return Err(format!("keyframe name `{name}` cannot start with `--`"));
    }
    // Spark's own interface animations use this prefix; designs share the page's keyframes namespace.
    if name.to_ascii_lowercase().starts_with("spark-") {
        return Err(format!("keyframe name `{name}` cannot start with `spark-` (reserved for Spark)"));
    }
    let bytes = name.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_' || first == b'-') {
        return Err(format!("keyframe name `{name}` must start with a letter, `_` or `-`"));
    }
    if name == "-" || (first == b'-' && bytes.get(1).is_some_and(u8::is_ascii_digit)) {
        return Err(format!("keyframe name `{name}` is not a valid CSS identifier"));
    }
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err(format!("keyframe name `{name}` may only use letters, digits, `-` and `_`"));
    }
    Ok(())
}

/// Strips `/* ... */` comments outside quotes. Rejects unclosed comments.
fn strip_comments(s: &str) -> Result<String, String> {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.char_indices().peekable();
    let mut quote: Option<char> = None;
    while let Some((i, ch)) = chars.next() {
        if let Some(q) = quote {
            out.push(ch);
            if ch == '\\' {
                if let Some((_, next)) = chars.next() {
                    out.push(next);
                }
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            out.push(ch);
            continue;
        }
        if ch == '/' && s[i..].starts_with("/*") {
            chars.next(); // consume '*'
            let mut closed = false;
            while let Some((j, c2)) = chars.next() {
                if c2 == '*' && s[j..].starts_with("*/") {
                    chars.next(); // consume '/'
                    closed = true;
                    break;
                }
            }
            if !closed {
                return Err("unclosed CSS comment in keyframes".into());
            }
            out.push(' ');
            continue;
        }
        out.push(ch);
    }
    Ok(out)
}

fn parse_selector(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.eq_ignore_ascii_case("from") {
        return Ok("from".into());
    }
    if s.eq_ignore_ascii_case("to") {
        return Ok("to".into());
    }
    if let Some(num) = s.strip_suffix('%')
        && !num.is_empty()
        && !num.starts_with('-')
        && !num.chars().any(char::is_whitespace)
        && num.chars().any(|c| c.is_ascii_digit())
        && let Ok(n) = num.parse::<f64>()
        && n.is_finite()
        && (0.0..=100.0).contains(&n)
    {
        return Ok(format!("{}%", fmt_num(n)));
    }
    Err(format!("invalid keyframe stop selector `{s}` (expected `from`, `to` or `0%`-`100%`)"))
}

/// Validates and normalizes a CSS declaration value so nothing can break out of `@keyframes` or
/// `<style>`, or inject `javascript:` URLs.
fn sanitize_value(prop: &str, raw: &str) -> Result<String, String> {
    let v = raw.trim();
    if v.is_empty() {
        return Err(format!("empty value for `{prop}`"));
    }
    if v.contains(['{', '}', ';', '<', '>', '@', '\\']) {
        return Err(format!("disallowed character in value for `{prop}`"));
    }
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut out = String::with_capacity(v.len());
    let mut prev_space = false;
    for ch in v.chars() {
        if ch.is_control() && !matches!(ch, '\t' | '\n' | '\r') {
            return Err(format!("disallowed control character in value for `{prop}`"));
        }
        if let Some(q) = quote {
            if matches!(ch, '\n' | '\r') {
                return Err(format!("line break inside a quoted value for `{prop}`"));
            }
            out.push(ch);
            if ch == q {
                quote = None;
            }
            prev_space = false;
            continue;
        }
        match ch {
            '"' | '\'' => {
                quote = Some(ch);
                out.push(ch);
                prev_space = false;
            }
            '(' => {
                depth += 1;
                out.push(ch);
                prev_space = false;
            }
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return Err(format!("unbalanced parentheses in value for `{prop}`"));
                }
                out.push(ch);
                prev_space = false;
            }
            c if c.is_whitespace() => {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            }
            _ => {
                out.push(ch);
                prev_space = false;
            }
        }
    }
    if quote.is_some() {
        return Err(format!("unclosed quote in value for `{prop}`"));
    }
    if depth != 0 {
        return Err(format!("unbalanced parentheses in value for `{prop}`"));
    }
    let clean = out.trim().to_string();
    let lower = clean.to_ascii_lowercase();
    if lower.contains("expression(") || lower.contains("-moz-binding") {
        return Err(format!("disallowed CSS function in value for `{prop}`"));
    }
    // Check every `url(...)` call (case-insensitive) for unsafe schemes.
    let mut rest = lower.as_str();
    while let Some(pos) = rest.find("url") {
        let after = &rest[pos + 3..];
        let trimmed = after.trim_start();
        if let Some(in_paren) = trimmed.strip_prefix('(') {
            let Some(end) = in_paren.find(')') else {
                return Err(format!("unclosed url() in value for `{prop}`"));
            };
            let target = in_paren[..end].trim().trim_matches(['"', '\'']).trim();
            let safe = target.starts_with("/assets/")
                || target.starts_with("https://")
                || target.starts_with("http://")
                || target.starts_with("data:image/")
                || target.starts_with('#');
            if !safe {
                return Err(format!("disallowed url() in keyframe `{prop}`"));
            }
            rest = &in_paren[end + 1..];
        } else {
            rest = after;
        }
    }
    Ok(clean)
}

/// Parses a `@keyframes` body into validated stops and declarations. Rejects anything that is not
/// valid stops + declarations.
pub fn parse_stops(body: &str) -> Result<Vec<KeyframeStop>, String> {
    let clean = strip_comments(body)?;
    let bytes = clean.as_bytes();
    let mut i = 0;
    let mut stops = Vec::new();
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        // Selector list up to `{`.
        let sel_start = i;
        while i < bytes.len() && bytes[i] != b'{' {
            let b = bytes[i];
            if matches!(b, b'}' | b';' | b'@' | b'<' | b'>' | b'"' | b'\'') {
                return Err(format!("unexpected `{}` in keyframe selector", b as char));
            }
            i += 1;
        }
        if i >= bytes.len() {
            return Err("expected `{` after keyframe stop selector".into());
        }
        let sel_raw = clean[sel_start..i].trim();
        if sel_raw.is_empty() {
            return Err("missing keyframe stop selector before `{`".into());
        }
        let mut selectors = Vec::new();
        for part in sel_raw.split(',') {
            selectors.push(parse_selector(part)?);
        }
        i += 1; // consume '{'
        let block_start = i;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            match b {
                b'"' | b'\'' => {
                    quote = Some(b);
                    i += 1;
                }
                b'{' => return Err("nested blocks are not allowed inside @keyframes".into()),
                b'}' => break,
                _ => i += 1,
            }
        }
        if i >= bytes.len() {
            return Err("unclosed `{` in keyframe stop".into());
        }
        let block = &clean[block_start..i];
        i += 1; // consume '}'
        let mut declarations = Vec::new();
        for chunk in split_top(block, ';') {
            let Some((p, v)) = chunk.split_once(':') else {
                return Err(format!("invalid declaration `{chunk}` in keyframe stop"));
            };
            let prop = kebab(p.trim());
            if !valid_prop(&prop) {
                return Err(format!("invalid CSS property `{}` in keyframe stop", p.trim()));
            }
            let val = sanitize_value(&prop, v)?;
            declarations.push((prop, val));
        }
        stops.push(KeyframeStop { selectors, declarations });
    }
    if stops.is_empty() {
        return Err("keyframes body must have at least one stop".into());
    }
    Ok(stops)
}

/// Canonical serialization of parsed stops.
pub fn serialize_stops(stops: &[KeyframeStop]) -> String {
    stops
        .iter()
        .map(|s| {
            let sel = s.selectors.join(", ");
            if s.declarations.is_empty() {
                format!("  {sel} {{}}")
            } else {
                let decls = s.declarations.iter().map(|(k, v)| format!("{k}: {v};")).collect::<Vec<_>>().join(" ");
                format!("  {sel} {{ {decls} }}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Parses and canonically re-serializes a `@keyframes` body.
pub fn parse_and_canonicalize(body: &str) -> Result<String, String> {
    Ok(serialize_stops(&parse_stops(body)?))
}

/// Formats a complete `@keyframes <name> { ... }` rule after re-validating both name and body.
pub fn to_css_rule(name: &str, body: &str) -> Result<String, String> {
    validate_name(name)?;
    let canonical = parse_and_canonicalize(body)?;
    Ok(format!("@keyframes {name} {{\n{canonical}\n}}"))
}

/// Whether a CSS property triggers layout reflow when animated.
pub fn is_layout_property(prop: &str) -> bool {
    matches!(
        prop,
        "width"
            | "height"
            | "top"
            | "left"
            | "right"
            | "bottom"
            | "inset"
            | "font-size"
            | "gap"
            | "row-gap"
            | "column-gap"
            | "flex-basis"
            | "margin"
            | "padding"
    ) || prop.starts_with("margin-")
        || prop.starts_with("padding-")
        || prop.starts_with("inset-")
}

/// Distinct layout properties animated inside a keyframe body, in order of appearance.
pub fn layout_properties(body: &str) -> Vec<String> {
    let Ok(stops) = parse_stops(body) else { return Vec::new() };
    let mut seen = Vec::new();
    for s in stops {
        for (prop, _) in s.declarations {
            if is_layout_property(&prop) && !seen.contains(&prop) {
                seen.push(prop);
            }
        }
    }
    seen
}

/// Hint note when a keyframe animates layout properties.
pub fn layout_hint(name: &str, body: &str) -> Option<String> {
    let props = layout_properties(body);
    if props.is_empty() {
        return None;
    }
    Some(format!(
        "keyframe `{name}` animates layout {} ({}); prefer animating `transform` and `opacity`",
        if props.len() == 1 { "property" } else { "properties" },
        props.join(", ")
    ))
}

#[derive(Debug, Default)]
pub struct ExtractedKeyframes {
    /// `(name, canonical_body)` in order of appearance.
    pub entries: Vec<(String, String)>,
    /// True if any non-`@keyframes` rule was encountered and skipped.
    pub ignored_rules: bool,
    /// Parse errors for malformed `@keyframes` blocks.
    pub notes: Vec<String>,
}

fn skip_balanced_block(s: &str, start: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = start;
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Extracts `@keyframes` and `@-webkit-keyframes` rules from a `<style>` block's text. Everything
/// else in the stylesheet is ignored and flagged in `ignored_rules`.
pub fn extract_from_css(css: &str) -> ExtractedKeyframes {
    let mut out = ExtractedKeyframes::default();
    let clean = match strip_comments(css) {
        Ok(c) => c,
        Err(e) => {
            out.notes.push(format!("ignored <style>: {e}"));
            return out;
        }
    };
    let bytes = clean.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let rest = &clean[i..];
        let kf_prefix = ["@keyframes", "@-webkit-keyframes"].iter().find_map(|kw| {
            let after = rest.get(kw.len()..)?;
            (rest[..kw.len()].eq_ignore_ascii_case(kw) && after.as_bytes().first().is_some_and(u8::is_ascii_whitespace))
                .then_some(kw.len())
        });
        if let Some(plen) = kf_prefix {
            let after_kw = i + plen;
            let Some(brace_rel) = clean[after_kw..].find('{') else {
                out.notes.push("ignored incomplete @keyframes rule in <style>".into());
                break;
            };
            let brace = after_kw + brace_rel;
            let name = clean[after_kw..brace].trim();
            let Some(end) = skip_balanced_block(&clean, brace) else {
                out.notes.push(format!("ignored unclosed @keyframes `{name}` in <style>"));
                break;
            };
            let body = &clean[brace + 1..end - 1];
            match validate_name(name).and_then(|()| parse_and_canonicalize(body)) {
                Ok(canonical) => out.entries.push((name.to_string(), canonical)),
                Err(e) => out.notes.push(format!("ignored @keyframes `{name}`: {e}")),
            }
            i = end;
            continue;
        }
        // Any other CSS rule or at-rule is ignored.
        out.ignored_rules = true;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == b'\\' {
                    i += 2;
                    continue;
                }
                if b == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            match b {
                b'"' | b'\'' => {
                    quote = Some(b);
                    i += 1;
                }
                b';' => {
                    i += 1;
                    break;
                }
                b'{' => {
                    i = skip_balanced_block(&clean, i).unwrap_or(bytes.len());
                    break;
                }
                _ => i += 1,
            }
        }
    }
    out
}

/// Keyframe names from `available` that are referenced by any `animation` / `animation-name`
/// declaration in `decls`.
pub fn referenced_names(decls: &[(String, String)], available: &BTreeMap<String, String>) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    if available.is_empty() {
        return found;
    }
    for (k, v) in decls {
        if matches!(k.as_str(), "animation" | "animation-name" | "-webkit-animation" | "-webkit-animation-name") {
            for token in v.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '(' | ')' | '/')) {
                if !token.is_empty() && available.contains_key(token) {
                    found.insert(token.to_string());
                }
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_keyframe_names() {
        for good in ["spin", "fade-in", "_bounce", "slide2", "-webkit-spin", "A_B-1"] {
            assert!(validate_name(good).is_ok(), "{good}");
        }
        for bad in ["", "1spin", "--var", "-", "-1", "a b", "a{b", "a</style>", "a;b", "spark-pulse"] {
            assert!(validate_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn parses_and_canonicalizes_valid_keyframes() {
        let body = "
            /* intro */
            FROM, 100% { opacity: 0; transform: translateY(8px) }
            50.0% { opacity: 1; transform: translateY(0); }
            to { opacity: 0.5; }
        ";
        let canonical = parse_and_canonicalize(body).unwrap();
        assert_eq!(
            canonical,
            "  from, 100% { opacity: 0; transform: translateY(8px); }\n  50% { opacity: 1; transform: translateY(0); }\n  to { opacity: 0.5; }"
        );
    }

    #[test]
    fn rejects_injection_and_malformed_bodies() {
        for bad in [
            "",
            "   ",
            "from { opacity: 0 } } body { display: none; } @keyframes x {",
            "from { opacity: 0; } </style><script>alert(1)</script>",
            "from { background: url(javascript:alert(1)); }",
            "from { background: url('JavaScript:alert(1)'); }",
            "from { content: '<script>'; }",
            "from { opacity: 0; } @import url('https://evil.test');",
            "150% { opacity: 1; }",
            "-10% { opacity: 1; }",
            "mid { opacity: 1; }",
            "from { not-a-decl }",
            "from { color: red\\3c ; }",
            "from { width: expression(alert(1)); }",
            "from { @media screen { opacity: 1; } }",
        ] {
            assert!(parse_and_canonicalize(bad).is_err(), "should reject: {bad}");
        }
    }

    #[test]
    fn detects_layout_properties() {
        let body = "from { width: 100px; transform: scale(1); margin-left: 0; } to { width: 200px; opacity: 0.5; padding-top: 8px; }";
        assert_eq!(layout_properties(body), vec!["width", "margin-left", "padding-top"]);
        assert!(layout_hint("grow", body).unwrap().contains("transform"));
        let good = "from { transform: translateX(0); opacity: 0; } to { transform: translateX(20px); opacity: 1; }";
        assert!(layout_properties(good).is_empty());
        assert!(layout_hint("slide", good).is_none());
    }

    #[test]
    fn extracts_keyframes_and_flags_other_rules() {
        let css = r#"
            .card { color: red; }
            @keyframes fade { from { opacity: 0 } to { opacity: 1 } }
            @-webkit-keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
            @media (min-width: 600px) { .card { color: blue; } }
        "#;
        let ex = extract_from_css(css);
        assert!(ex.ignored_rules);
        assert!(ex.notes.is_empty(), "{:?}", ex.notes);
        assert_eq!(ex.entries.len(), 2);
        assert_eq!(ex.entries[0].0, "fade");
        assert_eq!(ex.entries[1].0, "spin");
    }
}
