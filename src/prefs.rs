use std::borrow::Cow;
use std::fs;
use std::path::Path;

const UBLOCK_EXT_ID: &str = "blockjmkbacgjkknlgpkjjiijinjdanf";
const UBLOCK_DISABLED_OBJ: &str = r#"{"state":0,"disable_reasons":[1],"preferences":{}}"#;
const INITIAL_PREFERENCES: &[u8] = br#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":0,"disable_reasons":[1],"preferences":{}}}},"net":{"network_prediction_options":0}}"#;

/// Prepares an isolated GeminiLite profile before launching Helium:
/// - Skips all mutations if `SingletonLock` exists (profile currently in use).
/// - Pre-initializes or atomically patches `Default/Preferences` to disable Helium's
///   built-in `uBlock Origin` component extension (which otherwise loads 52 MB of data,
///   runs synchronous `webRequestBlocking` on every Gemini request, and disables Chromium
///   DNS/TLS network prediction) while leaving all other preferences untouched.
/// - Removes residual uBlock storage directories once confirmed disabled.
pub fn prepare_isolated_profile(profile_dir: &Path) {
    // Chromium's SingletonLock is typically a dangling symlink, so use symlink_metadata().
    if fs::symlink_metadata(profile_dir.join("SingletonLock")).is_ok() {
        return;
    }

    let default_dir = profile_dir.join("Default");
    let prefs_path = default_dir.join("Preferences");

    let ublock_disabled = match fs::read(&prefs_path) {
        Ok(content) => match patch_preferences_bytes(&content) {
            PatchOutcome::AlreadyClean => true,
            PatchOutcome::Patched(updated) => write_atomic(&prefs_path, &updated).is_ok(),
            PatchOutcome::Untouched => false,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if fs::create_dir_all(&default_dir).is_err() {
                return;
            }
            write_atomic(&prefs_path, INITIAL_PREFERENCES).is_ok()
        }
        Err(_) => return,
    };

    if ublock_disabled {
        cleanup_ublock_storage(&default_dir);
    }
}

fn cleanup_ublock_storage(default_dir: &Path) {
    let paths = [
        default_dir
            .join("Local Extension Settings")
            .join(UBLOCK_EXT_ID),
        default_dir.join("IndexedDB").join(format!(
            "chrome-extension_{UBLOCK_EXT_ID}_0.indexeddb.leveldb"
        )),
        default_dir
            .join("IndexedDB")
            .join(format!("chrome-extension_{UBLOCK_EXT_ID}_0.indexeddb.blob")),
    ];
    for path in paths {
        if fs::symlink_metadata(&path).is_ok() {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

fn write_atomic(target: &Path, content: &[u8]) -> std::io::Result<()> {
    let tmp = target.with_extension(format!("gl.{}.tmp", std::process::id()));
    fs::write(&tmp, content)?;
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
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

#[derive(Default)]
struct UblockInfo {
    span: Option<ObjSpan>,
    invalid_type: bool,
    state: Option<(usize, usize)>,
    disable_reasons: Option<(usize, usize)>,
    preferences: Option<(usize, usize)>,
}

#[derive(Default)]
struct SettingsInfo {
    span: Option<ObjSpan>,
    invalid_type: bool,
    ublock: UblockInfo,
}

#[derive(Default)]
struct ExtensionsInfo {
    span: Option<ObjSpan>,
    invalid_type: bool,
    settings: SettingsInfo,
}

#[derive(Default)]
struct NetInfo {
    span: Option<ObjSpan>,
    invalid_type: bool,
    network_prediction_options: Option<(usize, usize)>,
}

struct RootScan {
    root: ObjSpan,
    extensions: ExtensionsInfo,
    net: NetInfo,
}

struct Edit {
    start: usize,
    end: usize,
    replacement: Cow<'static, str>,
}

fn patch_preferences_bytes(bytes: &[u8]) -> PatchOutcome {
    let Some(scan) = scan_root(bytes) else {
        return PatchOutcome::Untouched;
    };

    let ublock_ok = is_ublock_clean(bytes, &scan.extensions.settings.ublock);
    let net_ok = is_net_clean(bytes, &scan.net);
    if ublock_ok && net_ok {
        return PatchOutcome::AlreadyClean;
    }

    let mut edits: Vec<Edit> = Vec::with_capacity(6);
    let mut root_inserts: Vec<Cow<'static, str>> = Vec::with_capacity(2);

    if !ublock_ok {
        if scan.extensions.invalid_type
            || scan.extensions.settings.invalid_type
            || scan.extensions.settings.ublock.invalid_type
        {
            return PatchOutcome::Untouched;
        }
        if let Some(ub) = scan.extensions.settings.ublock.span {
            let ub_info = &scan.extensions.settings.ublock;
            let mut ub_inserts = String::new();
            for (key, val, existing) in [
                ("state", "0", ub_info.state),
                ("disable_reasons", "[1]", ub_info.disable_reasons),
                ("preferences", "{}", ub_info.preferences),
            ] {
                if let Some((vs, ve)) = existing {
                    if trim_ascii(&bytes[vs..ve]) != val.as_bytes() {
                        edits.push(Edit {
                            start: vs,
                            end: ve,
                            replacement: Cow::Borrowed(val),
                        });
                    }
                } else {
                    if !ub.empty || !ub_inserts.is_empty() {
                        ub_inserts.push(',');
                    }
                    ub_inserts.push('"');
                    ub_inserts.push_str(key);
                    ub_inserts.push_str("\":");
                    ub_inserts.push_str(val);
                }
            }
            if !ub_inserts.is_empty() {
                let at = ub.end - 1;
                edits.push(Edit {
                    start: at,
                    end: at,
                    replacement: Cow::Owned(ub_inserts),
                });
            }
        } else if let Some(settings) = scan.extensions.settings.span {
            let prefix = if settings.empty { "" } else { "," };
            let at = settings.end - 1;
            edits.push(Edit {
                start: at,
                end: at,
                replacement: Cow::Owned(format!(
                    r#"{prefix}"{UBLOCK_EXT_ID}":{UBLOCK_DISABLED_OBJ}"#
                )),
            });
        } else if let Some(ext) = scan.extensions.span {
            let prefix = if ext.empty { "" } else { "," };
            let at = ext.end - 1;
            edits.push(Edit {
                start: at,
                end: at,
                replacement: Cow::Owned(format!(
                    r#"{prefix}"settings":{{"{UBLOCK_EXT_ID}":{UBLOCK_DISABLED_OBJ}}}"#
                )),
            });
        } else {
            root_inserts.push(Cow::Owned(format!(
                r#""extensions":{{"settings":{{"{UBLOCK_EXT_ID}":{UBLOCK_DISABLED_OBJ}}}}}"#
            )));
        }
    }

    if !net_ok {
        if scan.net.invalid_type {
            return PatchOutcome::Untouched;
        }
        if let Some(net) = scan.net.span {
            if let Some((vs, ve)) = scan.net.network_prediction_options {
                edits.push(Edit {
                    start: vs,
                    end: ve,
                    replacement: Cow::Borrowed("0"),
                });
            } else {
                let prefix = if net.empty { "" } else { "," };
                let at = net.end - 1;
                edits.push(Edit {
                    start: at,
                    end: at,
                    replacement: Cow::Owned(format!(r#"{prefix}"network_prediction_options":0"#)),
                });
            }
        } else {
            root_inserts.push(Cow::Borrowed(r#""net":{"network_prediction_options":0}"#));
        }
    }

    if !root_inserts.is_empty() {
        let mut chunk = String::new();
        for item in &root_inserts {
            if !scan.root.empty || !chunk.is_empty() {
                chunk.push(',');
            }
            chunk.push_str(item);
        }
        let at = scan.root.end - 1;
        edits.push(Edit {
            start: at,
            end: at,
            replacement: Cow::Owned(chunk),
        });
    }

    edits.sort_unstable_by_key(|e| e.start);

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

fn is_ublock_clean(bytes: &[u8], ub: &UblockInfo) -> bool {
    if ub.span.is_none() || ub.invalid_type {
        return false;
    }
    if let Some((s, e)) = ub.state
        && trim_ascii(&bytes[s..e]) != b"0"
    {
        return false;
    }
    let Some((rs, re)) = ub.disable_reasons else {
        return false;
    };
    if !is_single_one_array(bytes, (rs, re)) {
        return false;
    }
    if let Some((ps, pe)) = ub.preferences
        && !is_empty_object(bytes, (ps, pe))
    {
        return false;
    }
    true
}

fn is_net_clean(bytes: &[u8], net: &NetInfo) -> bool {
    net.span.is_some()
        && !net.invalid_type
        && net
            .network_prediction_options
            .is_some_and(|(s, e)| trim_ascii(&bytes[s..e]) == b"0")
}

// ---------------------------------------------------------------------------
// Single-pass RFC 8259 byte-span JSON scanner & validator (zero external crates).
// ---------------------------------------------------------------------------

#[inline]
fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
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

fn parse_value(bytes: &[u8], start: usize, depth: usize) -> Option<usize> {
    if depth > 64 {
        return None;
    }
    let i = skip_ws(bytes, start);
    if i >= bytes.len() {
        return None;
    }
    match bytes[i] {
        b'"' => parse_string(bytes, i),
        b'{' => {
            let mut pos = skip_ws(bytes, i + 1);
            if pos < bytes.len() && bytes[pos] == b'}' {
                return Some(pos + 1);
            }
            loop {
                pos = parse_string(bytes, pos)?;
                pos = skip_ws(bytes, pos);
                if pos >= bytes.len() || bytes[pos] != b':' {
                    return None;
                }
                pos = parse_value(bytes, pos + 1, depth + 1)?;
                pos = skip_ws(bytes, pos);
                if pos >= bytes.len() {
                    return None;
                }
                match bytes[pos] {
                    b',' => pos = skip_ws(bytes, pos + 1),
                    b'}' => return Some(pos + 1),
                    _ => return None,
                }
            }
        }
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

/// Walks a JSON object at `obj_start` (which must point to `{`), validating all entries
/// and invoking `on_field(key, val_start, depth)` to parse and optionally inspect each value.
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

fn scan_ublock(bytes: &[u8], start: usize, depth: usize, out: &mut UblockInfo) -> Option<usize> {
    if start >= bytes.len() || bytes[start] != b'{' {
        out.invalid_type = true;
        return parse_value(bytes, start, depth);
    }
    let span = scan_object(bytes, start, depth, |key, vs, d| {
        let ve = parse_value(bytes, vs, d)?;
        match key {
            b"state" => out.state = Some((vs, ve)),
            b"disable_reasons" => out.disable_reasons = Some((vs, ve)),
            b"preferences" => out.preferences = Some((vs, ve)),
            _ => {}
        }
        Some(ve)
    })?;
    out.span = Some(span);
    Some(span.end)
}

fn scan_settings(
    bytes: &[u8],
    start: usize,
    depth: usize,
    out: &mut SettingsInfo,
) -> Option<usize> {
    if start >= bytes.len() || bytes[start] != b'{' {
        out.invalid_type = true;
        return parse_value(bytes, start, depth);
    }
    let span = scan_object(bytes, start, depth, |key, vs, d| {
        if key == UBLOCK_EXT_ID.as_bytes() {
            scan_ublock(bytes, vs, d, &mut out.ublock)
        } else {
            parse_value(bytes, vs, d)
        }
    })?;
    out.span = Some(span);
    Some(span.end)
}

fn scan_extensions(
    bytes: &[u8],
    start: usize,
    depth: usize,
    out: &mut ExtensionsInfo,
) -> Option<usize> {
    if start >= bytes.len() || bytes[start] != b'{' {
        out.invalid_type = true;
        return parse_value(bytes, start, depth);
    }
    let span = scan_object(bytes, start, depth, |key, vs, d| {
        if key == b"settings" {
            scan_settings(bytes, vs, d, &mut out.settings)
        } else {
            parse_value(bytes, vs, d)
        }
    })?;
    out.span = Some(span);
    Some(span.end)
}

fn scan_net(bytes: &[u8], start: usize, depth: usize, out: &mut NetInfo) -> Option<usize> {
    if start >= bytes.len() || bytes[start] != b'{' {
        out.invalid_type = true;
        return parse_value(bytes, start, depth);
    }
    let span = scan_object(bytes, start, depth, |key, vs, d| {
        let ve = parse_value(bytes, vs, d)?;
        if key == b"network_prediction_options" {
            out.network_prediction_options = Some((vs, ve));
        }
        Some(ve)
    })?;
    out.span = Some(span);
    Some(span.end)
}

fn scan_root(bytes: &[u8]) -> Option<RootScan> {
    let start = skip_ws(bytes, 0);
    if start >= bytes.len() || bytes[start] != b'{' {
        return None;
    }
    let mut extensions = ExtensionsInfo::default();
    let mut net = NetInfo::default();
    let root = scan_object(bytes, start, 0, |key, vs, d| match key {
        b"extensions" => scan_extensions(bytes, vs, d, &mut extensions),
        b"net" => scan_net(bytes, vs, d, &mut net),
        _ => parse_value(bytes, vs, d),
    })?;
    if skip_ws(bytes, root.end) != bytes.len() {
        return None;
    }
    Some(RootScan {
        root,
        extensions,
        net,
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
    fn test_patch_existing_enabled_ublock_preserves_other_keys() {
        let raw = r#"{
            "account_info": [{"email": "user@example.com", "note": "escaped \"quote\" \\"}],
            "extensions": {
                "settings": {
                    "fecmjonhehjpcbaknajinojjhgkeanpg": {
                        "disable_reasons": [],
                        "path": "/home/eren/.local/share/gemini-lite/extension"
                    },
                    "blockjmkbacgjkknlgpkjjiijinjdanf": {
                        "disable_reasons": [],
                        "location": 5,
                        "preferences": {
                            "enable_a_ping": false,
                            "net.network_prediction_options": 2
                        }
                    }
                }
            },
            "profile": {"name": "GeminiLite"}
        }"#;

        let PatchOutcome::Patched(patched) = patch_str(raw) else {
            panic!("expected Patched");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert!(patched_str.contains(r#""email": "user@example.com""#));
        assert!(patched_str.contains(r#""name": "GeminiLite""#));
        assert!(patched_str.contains("fecmjonhehjpcbaknajinojjhgkeanpg"));

        // Second pass must detect it is already clean and avoid rewriting.
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_handles_omitted_state_vs_state_one() {
        // Chromium 158 omits "state" when keeping "disable_reasons": [1]: must be AlreadyClean.
        let omitted_state = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"disable_reasons":[1],"preferences":{}}}},"net":{"network_prediction_options":0}}"#;
        assert_eq!(patch_str(omitted_state), PatchOutcome::AlreadyClean);

        // If "state": 1 is explicitly present alongside disable_reasons: [1], must patch to state: 0.
        let state_one = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":1,"disable_reasons":[1],"preferences":{}}}},"net":{"network_prediction_options":0}}"#;
        let PatchOutcome::Patched(patched) = patch_str(state_one) else {
            panic!("expected Patched when state is 1");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert!(patched_str.contains(r#""state":0"#));
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_updates_existing_net_prediction_and_inserts_missing_ublock() {
        let raw = r#"{"net":{"network_prediction_options":2},"theme":1}"#;
        let PatchOutcome::Patched(patched) = patch_str(raw) else {
            panic!("expected Patched");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert!(patched_str.contains(r#""theme":1"#));
        assert!(patched_str.contains(r#""network_prediction_options":0"#));
        assert!(patched_str.contains(UBLOCK_EXT_ID));
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_empty_root_inserts_both_sections() {
        let PatchOutcome::Patched(patched) = patch_str("{}") else {
            panic!("expected Patched on empty root");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_empty_ublock_object_inserts_all_fields() {
        let raw = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{}}},"net":{}}"#;
        let PatchOutcome::Patched(patched) = patch_str(raw) else {
            panic!("expected Patched");
        };
        let patched_str = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(patched_str.as_bytes()));
        assert_eq!(patch_str(&patched_str), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_does_not_touch_corrupt_json_or_wrong_types() {
        assert_eq!(patch_str("{not valid json"), PatchOutcome::Untouched);
        assert_eq!(patch_str("{}{}"), PatchOutcome::Untouched);
        assert_eq!(patch_str("[]"), PatchOutcome::Untouched);
        assert_eq!(patch_str(r#"{"extensions":123}"#), PatchOutcome::Untouched);
        assert_eq!(patch_str(r#"{"net":[]}"#), PatchOutcome::Untouched);
    }

    #[test]
    fn test_prepare_isolated_profile_fresh_and_singleton_lock_guard() {
        let base = std::env::temp_dir().join(format!("gl_prefs_ut_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        // 1. Fresh profile gets pre-initialized Preferences.
        let p_fresh = base.join("fresh");
        fs::create_dir_all(&p_fresh).unwrap();
        prepare_isolated_profile(&p_fresh);
        let prefs = fs::read_to_string(p_fresh.join("Default/Preferences")).unwrap();
        assert!(is_valid_root_object(prefs.as_bytes()));
        assert_eq!(patch_str(&prefs), PatchOutcome::AlreadyClean);

        // 2. Existing profile with SingletonLock (dangling symlink) is NOT touched.
        let p_locked = base.join("locked");
        let ublock_les = p_locked
            .join("Default/Local Extension Settings")
            .join(UBLOCK_EXT_ID);
        fs::create_dir_all(&ublock_les).unwrap();
        symlink("localhost-999999", p_locked.join("SingletonLock")).unwrap();
        prepare_isolated_profile(&p_locked);
        assert!(!p_locked.join("Default/Preferences").exists());
        assert!(ublock_les.exists());

        // 3. Removing SingletonLock allows patching + cleanup of uBlock storage dirs.
        fs::remove_file(p_locked.join("SingletonLock")).unwrap();
        prepare_isolated_profile(&p_locked);
        assert!(p_locked.join("Default/Preferences").exists());
        assert!(!ublock_les.exists());

        let _ = fs::remove_dir_all(&base);
    }
}
