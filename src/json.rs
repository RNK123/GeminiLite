use std::fmt::Write as _;

#[derive(Clone, Copy)]
pub(crate) struct ObjSpan {
    pub end: usize,
    pub empty: bool,
}

#[inline]
pub(crate) fn skip_bom_and_ws(bytes: &[u8]) -> usize {
    skip_ws(bytes, if bytes.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 })
}

#[inline]
pub(crate) fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

#[inline]
pub(crate) fn trim_ascii(slice: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = slice.len();
    while start < end && matches!(slice[start], b' ' | b'\t' | b'\n' | b'\r') {
        start += 1;
    }
    while end > start && matches!(slice[end - 1], b' ' | b'\t' | b'\n' | b'\r') {
        end -= 1;
    }
    &slice[start..end]
}

pub(crate) fn parse_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    if start >= bytes.len() || bytes[start] != b'"' {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b >= 0x20 && b != b'"' && b != b'\\' {
            i += 1;
            continue;
        }
        match b {
            b'"' => return Some(i + 1),
            b'\\' => {
                i += 1;
                match *bytes.get(i)? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                    b'u' if i + 5 <= bytes.len()
                        && bytes[i + 1..i + 5].iter().all(u8::is_ascii_hexdigit) =>
                    {
                        i += 5;
                    }
                    _ => return None,
                }
            }
            _ => return None,
        }
    }
    None
}

#[inline]
fn skip_digits(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    i
}

fn parse_number(bytes: &[u8], mut i: usize) -> Option<usize> {
    if bytes.get(i) == Some(&b'-') { i += 1; }
    match *bytes.get(i)? {
        b'0' => i += 1,
        b'1'..=b'9' => i = skip_digits(bytes, i),
        _ => return None,
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) { return None; }
        i = skip_digits(bytes, i);
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) { i += 1; }
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) { return None; }
        i = skip_digits(bytes, i);
    }
    Some(i)
}

pub(crate) fn parse_value(bytes: &[u8], start: usize, depth: usize) -> Option<usize> {
    if depth > 64 { return None; }
    let i = skip_ws(bytes, start);
    match *bytes.get(i)? {
        b'"' => parse_string_end(bytes, i),
        b'{' => scan_object(bytes, i, depth + 1, &mut |_, vs, d| parse_value(bytes, vs, d)).map(|s| s.end),
        b'[' => {
            let mut pos = skip_ws(bytes, i + 1);
            if bytes.get(pos) == Some(&b']') { return Some(pos + 1); }
            loop {
                pos = skip_ws(bytes, parse_value(bytes, pos, depth + 1)?);
                match *bytes.get(pos)? {
                    b',' => pos = skip_ws(bytes, pos + 1),
                    b']' => return Some(pos + 1),
                    _ => return None,
                }
            }
        }
        b't' => bytes[i..].starts_with(b"true").then_some(i + 4),
        b'f' => bytes[i..].starts_with(b"false").then_some(i + 5),
        b'n' => bytes[i..].starts_with(b"null").then_some(i + 4),
        b'-' | b'0'..=b'9' => parse_number(bytes, i),
        _ => None,
    }
}

pub(crate) type FieldVisitor<'a> = &'a mut dyn FnMut(&[u8], usize, usize) -> Option<usize>;

pub(crate) fn scan_object(
    bytes: &[u8],
    obj_start: usize,
    depth: usize,
    on_field: FieldVisitor<'_>,
) -> Option<ObjSpan> {
    if depth > 64 || bytes.get(obj_start) != Some(&b'{') { return None; }
    let mut pos = skip_ws(bytes, obj_start + 1);
    if bytes.get(pos) == Some(&b'}') {
        return Some(ObjSpan { end: pos + 1, empty: true });
    }
    loop {
        let key_end = parse_string_end(bytes, pos)?;
        let key = &bytes[pos + 1..key_end - 1];
        pos = skip_ws(bytes, key_end);
        if bytes.get(pos) != Some(&b':') { return None; }
        let val_start = skip_ws(bytes, pos + 1);
        pos = skip_ws(bytes, on_field(key, val_start, depth + 1)?);
        match *bytes.get(pos)? {
            b',' => pos = skip_ws(bytes, pos + 1),
            b'}' => return Some(ObjSpan { end: pos + 1, empty: false }),
            _ => return None,
        }
    }
}

pub(crate) fn is_valid_root_object(bytes: &[u8]) -> bool {
    let start = skip_bom_and_ws(bytes);
    bytes.get(start) == Some(&b'{')
        && parse_value(bytes, start, 0).is_some_and(|end| skip_ws(bytes, end) == bytes.len())
}

pub(crate) fn is_empty_object(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2
        && bytes[span.0] == b'{'
        && bytes[span.1 - 1] == b'}'
        && trim_ascii(&bytes[span.0 + 1..span.1 - 1]).is_empty()
}

pub(crate) fn is_single_one_array(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2
        && bytes[span.0] == b'['
        && bytes[span.1 - 1] == b']'
        && trim_ascii(&bytes[span.0 + 1..span.1 - 1]) == b"1"
}

fn parse_hex_u16(bytes: &[u8], start: usize) -> Option<u16> {
    let hex = std::str::from_utf8(bytes.get(start..start + 4)?).ok()?;
    u16::from_str_radix(hex, 16).ok()
}

pub(crate) fn parse_json_string(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if bytes.get(start) != Some(&b'"') { return None; }
    let mut i = start + 1;
    let mut out = String::with_capacity(64);
    while i < bytes.len() {
        let run_start = i;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'"' || b == b'\\' { break; }
            if b < 0x20 { return None; }
            i += 1;
        }
        if i > run_start {
            out.push_str(std::str::from_utf8(&bytes[run_start..i]).ok()?);
        }
        if i >= bytes.len() { return None; }
        if bytes[i] == b'"' { return Some((out, i + 1)); }
        i += 1;
        match *bytes.get(i)? {
            b'"' => out.push('"'),
            b'\\' => out.push('\\'),
            b'/' => out.push('/'),
            b'b' => out.push('\u{0008}'),
            b'f' => out.push('\u{000c}'),
            b'n' => out.push('\n'),
            b'r' => out.push('\r'),
            b't' => out.push('\t'),
            b'u' => {
                let code = parse_hex_u16(bytes, i + 1)?;
                if (0xD800..=0xDBFF).contains(&code) {
                    if bytes.get(i + 5) != Some(&b'\\') || bytes.get(i + 6) != Some(&b'u') {
                        return None;
                    }
                    let low = parse_hex_u16(bytes, i + 7)?;
                    if !(0xDC00..=0xDFFF).contains(&low) { return None; }
                    let combined =
                        0x10000 + ((u32::from(code - 0xD800) << 10) | u32::from(low - 0xDC00));
                    out.push(char::from_u32(combined)?);
                    i += 10;
                } else {
                    out.push(char::from_u32(u32::from(code))?);
                    i += 4;
                }
            }
            _ => return None,
        }
        i += 1;
    }
    None
}

pub(crate) fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => { let _ = write!(out, "\\u{:04x}", c as u32); }
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_scanner_and_validators() {
        assert_eq!(skip_bom_and_ws(b"\xEF\xBB\xBF \t\r\n{}"), 7);
        assert_eq!(trim_ascii(b" \t[ 1 ]\r\n"), b"[ 1 ]");
        assert!(is_valid_root_object(br#"{"a":[1,-2.5e+3,true,false,null,"x\u0041"]}"#));
        assert!(is_valid_root_object("\u{FEFF}{}".as_bytes()));
        assert!(!is_valid_root_object(b"[]"));
        assert!(!is_valid_root_object(b"{}{}"));
        assert!(!is_valid_root_object(b"{bad"));
        assert!(is_empty_object(b"{ \n }", (0, 5)));
        assert!(!is_empty_object(b"{\"a\":1}", (0, 7)));
        assert!(is_single_one_array(b"[ 1 ]", (0, 5)));
        assert!(!is_single_one_array(b"[1,2]", (0, 5)));
        let deep = format!("{}1{}", r#"{"a":"#.repeat(70), "}".repeat(70));
        assert!(!is_valid_root_object(deep.as_bytes()));
    }

    #[test]
    fn test_string_unescape_and_escape() {
        let sample = br#""a\/b\n\"\\\u0078\uD83D\uDE80""#;
        assert_eq!(parse_json_string(sample, 0), Some(("a/b\n\"\\x🚀".to_string(), sample.len())));
        assert_eq!(parse_json_string(b"\"bad\n\"", 0), None);
        assert_eq!(parse_json_string(b"\"bad\xff\"", 0), None);
        assert_eq!(parse_json_string(br#""\uD83D""#, 0), None);
        assert_eq!(parse_hex_u16(b"004f", 0), Some(0x004f));
        assert_eq!(parse_hex_u16(b"004", 0), None);
        assert_eq!(json_escape("a\"b\\c\n\r\t\u{0007}"), r#"a\"b\\c\n\r\t\u0007"#);
    }
}
