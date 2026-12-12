use std::borrow::Cow;
use std::fs;
use std::path::Path;

const DISABLED_EXT_IDS: [&str; 2] = [
    "blockjmkbacgjkknlgpkjjiijinjdanf", // built-in uBlock Origin (replaced by GeminiLite DNR)
    "jfnekidfgkhnfagaabpddmioknbjglgp", // built-in extstore_fixups (unused in Gemini --app mode)
];
const DISABLED_EXT_OBJ: &str = r#"{"state":0,"disable_reasons":[1],"preferences":{}}"#;
const INITIAL_PREFERENCES: &[u8] = br#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":0,"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"state":0,"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0}}"#;
const SW_MIGRATION_MARKER: &str = ".gl-anti1211-v2";

/// Prepares an isolated GeminiLite profile before launching Helium:
/// - Skips all mutations if `SingletonLock` exists (profile currently in use).
/// - Runs a one-time Service Worker cache cleanup (`.gl-anti1211-v2`) removing stale
///   `Default/Service Worker/{CacheStorage,ScriptCache}` while leaving `Cookies` untouched.
/// - Pre-initializes or atomically patches `Default/Preferences` to:
///   1. Disable Helium's built-in `uBlock Origin` & `extstore_fixups` component extensions.
///   2. Disable `helium.noise.enabled` (`false`) so canvas/audio/CPU anti-fingerprinting noise
///      does not corrupt Google BotGuard/WAA attestation (`StreamGenerate` error 1211).
///   3. Set `profile.cookie_controls_mode` to `0` (`kOff`) so cross-domain Google auth/WAA
///      cookies (`gemini.google.com` <-> `jnn-pa.googleapis.com` / `googleusercontent.com`) work.
///   4. Set `net.network_prediction_options` to `0` (`kStandard`) for DNS/TLS preconnect.
pub fn prepare_isolated_profile(profile_dir: &Path) {
    // Chromium's SingletonLock is typically a dangling symlink, so use symlink_metadata().
    if fs::symlink_metadata(profile_dir.join("SingletonLock")).is_ok() {
        return;
    }

    let default_dir = profile_dir.join("Default");
    let marker_path = profile_dir.join(SW_MIGRATION_MARKER);
    if !marker_path.exists() && fs::create_dir_all(profile_dir).is_ok() {
        let sw_dir = default_dir.join("Service Worker");
        let _ = fs::remove_dir_all(sw_dir.join("CacheStorage"));
        let _ = fs::remove_dir_all(sw_dir.join("ScriptCache"));
        let _ = fs::write(&marker_path, b"v3.8.0\n");
    }

    let prefs_path = default_dir.join("Preferences");

    match fs::read(&prefs_path) {
        Ok(content) => {
            if let PatchOutcome::Patched(updated) = patch_preferences_bytes(&content) {
                let _ = crate::write_atomic(&prefs_path, &updated);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if fs::create_dir_all(&default_dir).is_ok() {
                let _ = crate::write_atomic(&prefs_path, INITIAL_PREFERENCES);
            }
        }
        Err(_) => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PatchOutcome {
    AlreadyClean,
    Patched(Vec<u8>),
    Untouched,
}

#[derive(Clone, Copy)]
struct ObjSpan {
    end: usize,
    empty: bool,
}

#[derive(Default, Clone, Copy)]
enum ObjState {
    #[default]
    Missing,
    Invalid,
    Found(ObjSpan),
}

#[derive(Default, Clone, Copy)]
struct ExtScan {
    obj: ObjState,
    fields: [Option<(usize, usize)>; 3],
}

struct Scan {
    root: ObjSpan,
    extensions: ObjState,
    settings: ObjState,
    disabled: [ExtScan; 2],
    profile: ObjState,
    cookie_controls_mode: Option<(usize, usize)>,
    helium: ObjState,
    helium_noise: ObjState,
    helium_noise_enabled: Option<(usize, usize)>,
    net: ObjState,
    network_prediction_options: Option<(usize, usize)>,
}

struct Edit {
    start: usize,
    end: usize,
    replacement: Cow<'static, str>,
}

fn insert_into(span: ObjSpan, chunk: impl Into<Cow<'static, str>>) -> Edit {
    let at = span.end - 1;
    Edit {
        start: at,
        end: at,
        replacement: chunk.into(),
    }
}

fn is_span_eq(bytes: &[u8], span: Option<(usize, usize)>, expected: &[u8]) -> bool {
    span.is_some_and(|(s, e)| trim_ascii(&bytes[s..e]) == expected)
}

fn patch_preferences_bytes(bytes: &[u8]) -> PatchOutcome {
    let Some(scan) = scan_root(bytes) else {
        return PatchOutcome::Untouched;
    };

    if matches!(scan.extensions, ObjState::Invalid)
        || matches!(scan.settings, ObjState::Invalid)
        || scan
            .disabled
            .iter()
            .any(|ext| matches!(ext.obj, ObjState::Invalid))
        || matches!(scan.profile, ObjState::Invalid)
        || matches!(scan.helium, ObjState::Invalid)
        || matches!(scan.helium_noise, ObjState::Invalid)
        || matches!(scan.net, ObjState::Invalid)
    {
        return PatchOutcome::Untouched;
    }

    let exts_clean = scan
        .disabled
        .iter()
        .all(|ext| is_ext_clean(bytes, ext.obj, &ext.fields));
    let cookie_clean = matches!(scan.profile, ObjState::Found(_))
        && is_span_eq(bytes, scan.cookie_controls_mode, b"0");
    let noise_clean = matches!(scan.helium, ObjState::Found(_))
        && matches!(scan.helium_noise, ObjState::Found(_))
        && is_span_eq(bytes, scan.helium_noise_enabled, b"false");
    let net_clean = matches!(scan.net, ObjState::Found(_))
        && is_span_eq(bytes, scan.network_prediction_options, b"0");

    if exts_clean && cookie_clean && noise_clean && net_clean {
        return PatchOutcome::AlreadyClean;
    }

    let mut edits: Vec<Edit> = Vec::with_capacity(10);
    let mut root_inserts: Vec<String> = Vec::with_capacity(4);

    if !exts_clean {
        let mut missing_entries = Vec::with_capacity(DISABLED_EXT_IDS.len());
        for (id, ext) in DISABLED_EXT_IDS.iter().zip(scan.disabled.iter()) {
            if let ObjState::Found(obj) = ext.obj {
                let mut inserts = String::new();
                for ((key, val), existing) in
                    [("state", "0"), ("disable_reasons", "[1]"), ("preferences", "{}")]
                        .into_iter()
                        .zip(ext.fields)
                {
                    if let Some((vs, ve)) = existing {
                        if trim_ascii(&bytes[vs..ve]) != val.as_bytes() {
                            edits.push(Edit {
                                start: vs,
                                end: ve,
                                replacement: Cow::Borrowed(val),
                            });
                        }
                    } else {
                        if !obj.empty || !inserts.is_empty() {
                            inserts.push(',');
                        }
                        inserts.push('"');
                        inserts.push_str(key);
                        inserts.push_str("\":");
                        inserts.push_str(val);
                    }
                }
                if !inserts.is_empty() {
                    edits.push(insert_into(obj, inserts));
                }
            } else {
                missing_entries.push(format!(r#""{id}":{DISABLED_EXT_OBJ}"#));
            }
        }

        if !missing_entries.is_empty() {
            let joined = missing_entries.join(",");
            if let ObjState::Found(settings) = scan.settings {
                let prefix = if settings.empty { "" } else { "," };
                edits.push(insert_into(settings, format!("{prefix}{joined}")));
            } else if let ObjState::Found(ext) = scan.extensions {
                let prefix = if ext.empty { "" } else { "," };
                edits.push(insert_into(ext, format!(r#"{prefix}"settings":{{{joined}}}"#)));
            } else {
                root_inserts.push(format!(r#""extensions":{{"settings":{{{joined}}}}}"#));
            }
        }
    }

    if !cookie_clean {
        if let Some((vs, ve)) = scan.cookie_controls_mode {
            edits.push(Edit {
                start: vs,
                end: ve,
                replacement: Cow::Borrowed("0"),
            });
        } else if let ObjState::Found(prof) = scan.profile {
            let prefix = if prof.empty { "" } else { "," };
            edits.push(insert_into(prof, format!(r#"{prefix}"cookie_controls_mode":0"#)));
        } else {
            root_inserts.push(r#""profile":{"cookie_controls_mode":0}"#.to_string());
        }
    }

    if !noise_clean {
        if let Some((vs, ve)) = scan.helium_noise_enabled {
            edits.push(Edit {
                start: vs,
                end: ve,
                replacement: Cow::Borrowed("false"),
            });
        } else if let ObjState::Found(noise) = scan.helium_noise {
            let prefix = if noise.empty { "" } else { "," };
            edits.push(insert_into(noise, format!(r#"{prefix}"enabled":false"#)));
        } else if let ObjState::Found(hel) = scan.helium {
            let prefix = if hel.empty { "" } else { "," };
            edits.push(insert_into(hel, format!(r#"{prefix}"noise":{{"enabled":false}}"#)));
        } else {
            root_inserts.push(r#""helium":{"noise":{"enabled":false}}"#.to_string());
        }
    }

    if !net_clean {
        if let Some((vs, ve)) = scan.network_prediction_options {
            edits.push(Edit {
                start: vs,
                end: ve,
                replacement: Cow::Borrowed("0"),
            });
        } else if let ObjState::Found(net) = scan.net {
            let prefix = if net.empty { "" } else { "," };
            edits.push(insert_into(
                net,
                format!(r#"{prefix}"network_prediction_options":0"#),
            ));
        } else {
            root_inserts.push(r#""net":{"network_prediction_options":0}"#.to_string());
        }
    }

    if !root_inserts.is_empty() {
        let prefix = if scan.root.empty { "" } else { "," };
        edits.push(insert_into(
            scan.root,
            format!("{prefix}{}", root_inserts.join(",")),
        ));
    }

    edits.sort_unstable_by_key(|e| (e.start, e.end));

    // Build patched document in a single allocation.
    let extra: usize = edits.iter().map(|e| e.replacement.len()).sum();
    let mut out = Vec::with_capacity(bytes.len() + extra);
    let mut cursor = 0usize;
    for edit in &edits {
        if edit.start < cursor || edit.end < edit.start || edit.end > bytes.len() {
            return PatchOutcome::Untouched;
        }
        out.extend_from_slice(&bytes[cursor..edit.start]);
        out.extend_from_slice(edit.replacement.as_bytes());
        cursor = edit.end;
    }
    out.extend_from_slice(&bytes[cursor..]);

    if !is_valid_root_object(&out) {
        return PatchOutcome::Untouched;
    }
    PatchOutcome::Patched(out)
}

fn is_ext_clean(bytes: &[u8], obj: ObjState, fields: &[Option<(usize, usize)>; 3]) -> bool {
    if !matches!(obj, ObjState::Found(_)) {
        return false;
    }
    if let Some((s, e)) = fields[0]
        && trim_ascii(&bytes[s..e]) != b"0"
    {
        return false;
    }
    let Some((rs, re)) = fields[1] else {
        return false;
    };
    if !is_single_one_array(bytes, (rs, re)) {
        return false;
    }
    fields[2].is_none_or(|span| is_empty_object(bytes, span))
}

// ---------------------------------------------------------------------------
// Single-pass RFC 8259 byte-span JSON scanner & validator (zero external crates).
// ---------------------------------------------------------------------------

#[inline]
pub(crate) fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

#[inline]
fn trim_ascii(slice: &[u8]) -> &[u8] {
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

fn parse_string(bytes: &[u8], start: usize) -> Option<usize> {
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
                if i >= bytes.len() {
                    return None;
                }
                match bytes[i] {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                    b'u' => {
                        if i + 5 > bytes.len()
                            || !bytes[i + 1..i + 5].iter().all(u8::is_ascii_hexdigit)
                        {
                            return None;
                        }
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
    if i < bytes.len() && bytes[i] == b'-' {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b'0' {
        i += 1;
    } else if bytes[i].is_ascii_digit() {
        i = skip_digits(bytes, i);
    } else {
        return None;
    }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        if i >= bytes.len() || !bytes[i].is_ascii_digit() {
            return None;
        }
        i = skip_digits(bytes, i);
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') {
            i += 1;
        }
        if i >= bytes.len() || !bytes[i].is_ascii_digit() {
            return None;
        }
        i = skip_digits(bytes, i);
    }
    Some(i)
}

pub(crate) fn parse_value(bytes: &[u8], start: usize, depth: usize) -> Option<usize> {
    if depth > 64 {
        return None;
    }
    let i = skip_ws(bytes, start);
    if i >= bytes.len() {
        return None;
    }
    match bytes[i] {
        b'"' => parse_string(bytes, i),
        b'{' => scan_object(bytes, i, depth, |_, vs, d| parse_value(bytes, vs, d)).map(|s| s.end),
        b'[' => {
            let mut pos = skip_ws(bytes, i + 1);
            if pos < bytes.len() && bytes[pos] == b']' {
                return Some(pos + 1);
            }
            loop {
                pos = parse_value(bytes, pos, depth + 1)?;
                pos = skip_ws(bytes, pos);
                if pos >= bytes.len() {
                    return None;
                }
                match bytes[pos] {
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

fn scan_object<F>(bytes: &[u8], obj_start: usize, depth: usize, mut on_field: F) -> Option<ObjSpan>
where
    F: FnMut(&[u8], usize, usize) -> Option<usize>,
{
    if depth > 64 || obj_start >= bytes.len() || bytes[obj_start] != b'{' {
        return None;
    }
    let mut pos = skip_ws(bytes, obj_start + 1);
    if pos < bytes.len() && bytes[pos] == b'}' {
        return Some(ObjSpan {
            end: pos + 1,
            empty: true,
        });
    }
    loop {
        let key_end = parse_string(bytes, pos)?;
        let key = &bytes[pos + 1..key_end - 1];
        pos = skip_ws(bytes, key_end);
        if pos >= bytes.len() || bytes[pos] != b':' {
            return None;
        }
        let val_start = skip_ws(bytes, pos + 1);
        let val_end = on_field(key, val_start, depth + 1)?;
        pos = skip_ws(bytes, val_end);
        if pos >= bytes.len() {
            return None;
        }
        match bytes[pos] {
            b',' => pos = skip_ws(bytes, pos + 1),
            b'}' => {
                return Some(ObjSpan {
                    end: pos + 1,
                    empty: false,
                });
            }
            _ => return None,
        }
    }
}

fn scan_child_obj<F>(
    bytes: &[u8],
    start: usize,
    depth: usize,
    slot: &mut ObjState,
    on_field: F,
) -> Option<usize>
where
    F: FnMut(&[u8], usize, usize) -> Option<usize>,
{
    if start >= bytes.len() || bytes[start] != b'{' {
        *slot = ObjState::Invalid;
        return parse_value(bytes, start, depth);
    }
    let span = scan_object(bytes, start, depth, on_field)?;
    *slot = ObjState::Found(span);
    Some(span.end)
}

fn scan_root(bytes: &[u8]) -> Option<Scan> {
    let start = skip_ws(bytes, 0);
    if start >= bytes.len() || bytes[start] != b'{' {
        return None;
    }
    let mut extensions = ObjState::Missing;
    let mut settings = ObjState::Missing;
    let mut disabled = [ExtScan::default(); 2];
    let mut profile = ObjState::Missing;
    let mut cookie_controls_mode = None;
    let mut helium = ObjState::Missing;
    let mut helium_noise = ObjState::Missing;
    let mut helium_noise_enabled = None;
    let mut net = ObjState::Missing;
    let mut network_prediction_options = None;

    let root = scan_object(bytes, start, 0, |key, vs, d| match key {
        b"extensions" => scan_child_obj(bytes, vs, d, &mut extensions, |k, vs, d| {
            if k == b"settings" {
                scan_child_obj(bytes, vs, d, &mut settings, |k, vs, d| {
                    if let Some(idx) = DISABLED_EXT_IDS.iter().position(|id| k == id.as_bytes()) {
                        let ext = &mut disabled[idx];
                        scan_child_obj(bytes, vs, d, &mut ext.obj, |k, vs, d| {
                            let ve = parse_value(bytes, vs, d)?;
                            match k {
                                b"state" => ext.fields[0] = Some((vs, ve)),
                                b"disable_reasons" => ext.fields[1] = Some((vs, ve)),
                                b"preferences" => ext.fields[2] = Some((vs, ve)),
                                _ => {}
                            }
                            Some(ve)
                        })
                    } else {
                        parse_value(bytes, vs, d)
                    }
                })
            } else {
                parse_value(bytes, vs, d)
            }
        }),
        b"profile" => scan_child_obj(bytes, vs, d, &mut profile, |k, vs, d| {
            let ve = parse_value(bytes, vs, d)?;
            if k == b"cookie_controls_mode" {
                cookie_controls_mode = Some((vs, ve));
            }
            Some(ve)
        }),
        b"helium" => scan_child_obj(bytes, vs, d, &mut helium, |k, vs, d| {
            if k == b"noise" {
                scan_child_obj(bytes, vs, d, &mut helium_noise, |k, vs, d| {
                    let ve = parse_value(bytes, vs, d)?;
                    if k == b"enabled" {
                        helium_noise_enabled = Some((vs, ve));
                    }
                    Some(ve)
                })
            } else {
                parse_value(bytes, vs, d)
            }
        }),
        b"net" => scan_child_obj(bytes, vs, d, &mut net, |k, vs, d| {
            let ve = parse_value(bytes, vs, d)?;
            if k == b"network_prediction_options" {
                network_prediction_options = Some((vs, ve));
            }
            Some(ve)
        }),
        _ => parse_value(bytes, vs, d),
    })?;
    if skip_ws(bytes, root.end) != bytes.len() {
        return None;
    }
    Some(Scan {
        root,
        extensions,
        settings,
        disabled,
        profile,
        cookie_controls_mode,
        helium,
        helium_noise,
        helium_noise_enabled,
        net,
        network_prediction_options,
    })
}

fn is_valid_root_object(bytes: &[u8]) -> bool {
    let start = skip_ws(bytes, 0);
    if start >= bytes.len() || bytes[start] != b'{' {
        return false;
    }
    parse_value(bytes, start, 0).is_some_and(|end| skip_ws(bytes, end) == bytes.len())
}

fn is_empty_object(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2
        && bytes[span.0] == b'{'
        && bytes[span.1 - 1] == b'}'
        && trim_ascii(&bytes[span.0 + 1..span.1 - 1]).is_empty()
}

fn is_single_one_array(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2
        && bytes[span.0] == b'['
        && bytes[span.1 - 1] == b']'
        && trim_ascii(&bytes[span.0 + 1..span.1 - 1]) == b"1"
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn patch_str(input: &str) -> PatchOutcome {
        patch_preferences_bytes(input.as_bytes())
    }

    #[test]
    fn test_patch_existing_profile_enforces_anti1211_and_preserves_other_keys() {
        let raw = r#"{
            "account_info": [{"email": "user@example.com", "note": "escaped \"quote\" \\"}],
            "extensions": {
                "settings": {
                    "hgnhmoommlnhfljgoijnplbefookaepa": {
                        "disable_reasons": [],
                        "path": "/home/eren/.local/share/gemini-lite/extension"
                    },
                    "blockjmkbacgjkknlgpkjjiijinjdanf": {
                        "disable_reasons": [],
                        "location": 5,
                        "preferences": {"enable_a_ping": false}
                    }
                }
            },
            "helium": {"noise": {"enabled": true, "canvas": true}, "services": {"enabled": false}},
            "net": {"http_server_properties": {}, "network_prediction_options": 2},
            "profile": {"name": "GeminiLite", "cookie_controls_mode": 1}
        }"#;

        let PatchOutcome::Patched(patched) = patch_str(raw) else {
            panic!("expected Patched");
        };
        let s = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(s.as_bytes()));
        assert!(s.contains(r#""email": "user@example.com""#));
        assert!(s.contains(r#""name": "GeminiLite""#));
        assert!(s.contains("hgnhmoommlnhfljgoijnplbefookaepa"));
        assert!(s.contains(r#""services": {"enabled": false}"#));
        assert!(s.contains(r#""http_server_properties": {}"#));
        assert!(s.contains(r#""cookie_controls_mode": 0"#) || s.contains(r#""cookie_controls_mode":0"#));
        assert!(s.contains(r#""enabled": false"#) || s.contains(r#""enabled":false"#));
        assert!(s.contains(r#""network_prediction_options": 0"#) || s.contains(r#""network_prediction_options":0"#));
        assert_eq!(patch_str(&s), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_handles_omitted_state_vs_state_one() {
        let omitted_state = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0}}"#;
        assert_eq!(patch_str(omitted_state), PatchOutcome::AlreadyClean);

        let state_one = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":1,"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0}}"#;
        let PatchOutcome::Patched(patched) = patch_str(state_one) else {
            panic!("expected Patched when state is 1");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert!(patched_str.contains(r#""state":0"#));
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_empty_and_partial_objects() {
        for raw in [
            "{}",
            r#"{"theme":1}"#,
            r#"{"helium":{},"net":{},"profile":{},"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{}}}}"#,
            r#"{"helium":{"noise":{}}}"#,
        ] {
            let PatchOutcome::Patched(patched) = patch_str(raw) else {
                panic!("expected Patched for {raw}");
            };
            let s = String::from_utf8(patched).unwrap();
            assert!(is_valid_root_object(s.as_bytes()), "invalid json: {s}");
            for id in DISABLED_EXT_IDS {
                assert!(s.contains(id));
            }
            assert_eq!(patch_str(&s), PatchOutcome::AlreadyClean);
        }
    }

    #[test]
    fn test_patch_does_not_touch_corrupt_json_or_wrong_types() {
        for bad in [
            "{not valid json",
            "{}{}",
            "[]",
            r#"{"extensions":123}"#,
            r#"{"profile":"wrong"}"#,
            r#"{"helium":true}"#,
            r#"{"helium":{"noise":[]}}"#,
            r#"{"net":42}"#,
        ] {
            assert_eq!(patch_str(bad), PatchOutcome::Untouched, "should not touch {bad}");
        }
    }

    #[test]
    fn test_prepare_isolated_profile_sw_purge_and_singleton_lock_guard() {
        let base = std::env::temp_dir().join(format!("gl_prefs_ut_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        // 1. Existing profile with tainted SW cache + Cookies: SW caches purged once, Cookies kept.
        let p_mig = base.join("mig");
        let sw_cache = p_mig.join("Default/Service Worker/CacheStorage/blob");
        let sw_script = p_mig.join("Default/Service Worker/ScriptCache/js");
        let cookies = p_mig.join("Default/Cookies");
        fs::create_dir_all(&sw_cache).unwrap();
        fs::create_dir_all(&sw_script).unwrap();
        fs::write(&cookies, b"SQLite format 3").unwrap();
        prepare_isolated_profile(&p_mig);
        assert!(!p_mig.join("Default/Service Worker/CacheStorage").exists());
        assert!(!p_mig.join("Default/Service Worker/ScriptCache").exists());
        assert!(cookies.exists(), "Cookies must never be deleted");
        let prefs = fs::read_to_string(p_mig.join("Default/Preferences")).unwrap();
        assert_eq!(patch_str(&prefs), PatchOutcome::AlreadyClean);

        // Second launch does not delete newly created SW cache once marker exists.
        fs::create_dir_all(&sw_cache).unwrap();
        prepare_isolated_profile(&p_mig);
        assert!(sw_cache.exists());

        // 2. Existing profile with SingletonLock (dangling symlink) is NOT touched.
        let p_locked = base.join("locked");
        fs::create_dir_all(p_locked.join("Default")).unwrap();
        symlink("localhost-999999", p_locked.join("SingletonLock")).unwrap();
        prepare_isolated_profile(&p_locked);
        assert!(!p_locked.join("Default/Preferences").exists());

        // 3. Removing SingletonLock allows pre-initializing Preferences.
        fs::remove_file(p_locked.join("SingletonLock")).unwrap();
        prepare_isolated_profile(&p_locked);
        assert!(p_locked.join("Default/Preferences").exists());

        let _ = fs::remove_dir_all(&base);
    }
}
