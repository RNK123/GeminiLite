use std::borrow::Cow;
use std::fs;
use std::path::Path;

const DISABLED_EXT_IDS: [&str; 2] = [
    "blockjmkbacgjkknlgpkjjiijinjdanf", // built-in uBlock Origin (replaced by GeminiLite DNR)
    "jfnekidfgkhnfagaabpddmioknbjglgp", // built-in extstore_fixups (unused in Gemini --app mode)
];
const DISABLED_EXT_OBJ: &str = r#"{"state":0,"disable_reasons":[1],"preferences":{}}"#;
const INITIAL_PREFERENCES: &[u8] = br#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":0,"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"state":0,"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0},"safebrowsing":{"enabled":false,"enhanced":false}}"#;
const INITIAL_LOCAL_STATE: &[u8] = br#"{"performance_tuning":{"high_efficiency_mode":{"state":0}}}"#;
const SW_MIGRATION_MARKER: &str = ".gl-sw-reset-v4";

fn read_local_hostname() -> String {
    for p in ["/proc/sys/kernel/hostname", "/etc/hostname"] {
        if let Ok(s) = fs::read_to_string(p) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn has_active_singleton_lock(profile_dir: &Path, local_host: Option<&str>, proc_root: &Path) -> bool {
    let target = match fs::read_link(profile_dir.join("SingletonLock")) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    let host_buf;
    let local_host = match local_host {
        Some(h) => h,
        None => {
            host_buf = read_local_hostname();
            &host_buf
        }
    };
    if let Some((host, pid_str)) = target.to_str().and_then(|s| s.rsplit_once('-'))
        && !local_host.is_empty()
        && host == local_host
        && let Ok(pid) = pid_str.parse::<u32>()
        && pid > 0
        && proc_root.is_dir()
    {
        if proc_root.join(pid_str).exists() {
            return true;
        }
        // Stale SingletonLock left by a dead/killed Helium process: purge so profile healing runs.
        for name in ["SingletonLock", "SingletonCookie", "SingletonSocket"] {
            let _ = fs::remove_file(profile_dir.join(name));
        }
        return false;
    }
    true
}

fn patch_json_file(path: &Path, initial: &[u8], patcher: fn(&[u8]) -> PatchOutcome) {
    match fs::read(path) {
        Ok(content) => {
            if let PatchOutcome::Patched(updated) = patcher(&content) {
                let _ = crate::write_atomic(path, &updated);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if path.parent().is_none_or(|p| fs::create_dir_all(p).is_ok()) {
                let _ = crate::write_atomic(path, initial);
            }
        }
        Err(_) => {}
    }
}

/// Prepares an isolated GeminiLite profile before launching Helium:
/// - Skips mutations only if `SingletonLock` points to a LIVE process; purges stale dead-PID locks.
/// - Runs a one-time `.gl-sw-reset-v4` cleanup of `Service Worker` (Database, ScriptCache, CacheStorage),
///   `Code Cache/js`, and `GPUCache` while leaving `Cookies` untouched, clearing stale MV3 SW registrations.
/// - Atomically patches `Local State` (`performance_tuning.high_efficiency_mode.state = 0`) and
///   `Default/Preferences` (`helium.noise.enabled = false`, `profile.cookie_controls_mode = 0`,
///   `net.network_prediction_options = 0`, `safebrowsing.{enabled,enhanced} = false`,
///   built-in `uBlock Origin` & `extstore_fixups` disabled).
pub fn prepare_isolated_profile(profile_dir: &Path) {
    if has_active_singleton_lock(profile_dir, None, Path::new("/proc")) {
        return;
    }
    let default_dir = profile_dir.join("Default");
    let marker_path = profile_dir.join(SW_MIGRATION_MARKER);
    if !marker_path.exists() && fs::create_dir_all(profile_dir).is_ok() {
        for rel in ["Service Worker", "Code Cache/js", "GPUCache"] {
            let _ = fs::remove_dir_all(default_dir.join(rel));
        }
        let _ = fs::write(&marker_path, b"v3.9.0-sw4\n");
    }
    patch_json_file(&profile_dir.join("Local State"), INITIAL_LOCAL_STATE, patch_local_state_bytes);
    patch_json_file(&default_dir.join("Preferences"), INITIAL_PREFERENCES, patch_preferences_bytes);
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
    safebrowsing: ObjState,
    safebrowsing_enabled: Option<(usize, usize)>,
    safebrowsing_enhanced: Option<(usize, usize)>,
}

struct Edit {
    start: usize,
    end: usize,
    replacement: Cow<'static, str>,
}

fn insert_into(span: ObjSpan, chunk: impl Into<Cow<'static, str>>) -> Edit {
    Edit { start: span.end - 1, end: span.end - 1, replacement: chunk.into() }
}

fn insert_kv(span: ObjSpan, kv: impl Into<Cow<'static, str>>) -> Edit {
    let kv = kv.into();
    let chunk = if span.empty {
        kv
    } else {
        let mut s = String::with_capacity(1 + kv.len());
        s.push(',');
        s.push_str(&kv);
        Cow::Owned(s)
    };
    insert_into(span, chunk)
}

fn is_span_eq(bytes: &[u8], span: Option<(usize, usize)>, expected: &[u8]) -> bool {
    span.is_some_and(|(s, e)| trim_ascii(&bytes[s..e]) == expected)
}

fn upsert_depth1(
    edits: &mut Vec<Edit>,
    root_inserts: &mut Vec<Cow<'static, str>>,
    target: (ObjState, Option<(usize, usize)>),
    lits: (&'static str, &'static str, &'static str),
) {
    if let Some((vs, ve)) = target.1 {
        edits.push(Edit { start: vs, end: ve, replacement: Cow::Borrowed(lits.0) });
    } else if let ObjState::Found(p) = target.0 {
        edits.push(insert_kv(p, lits.1));
    } else {
        root_inserts.push(Cow::Borrowed(lits.2));
    }
}

fn upsert_depth2(
    edits: &mut Vec<Edit>,
    root_inserts: &mut Vec<Cow<'static, str>>,
    target: (ObjState, ObjState, Option<(usize, usize)>),
    lits: (&'static str, &'static str, &'static str, &'static str),
) {
    if let Some((vs, ve)) = target.2 {
        edits.push(Edit { start: vs, end: ve, replacement: Cow::Borrowed(lits.0) });
    } else if let ObjState::Found(inn) = target.1 {
        edits.push(insert_kv(inn, lits.1));
    } else if let ObjState::Found(out) = target.0 {
        edits.push(insert_kv(out, lits.2));
    } else {
        root_inserts.push(Cow::Borrowed(lits.3));
    }
}

fn apply_edits(bytes: &[u8], mut edits: Vec<Edit>) -> PatchOutcome {
    edits.sort_unstable_by_key(|e| (e.start, e.end));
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
    if is_valid_root_object(&out) { PatchOutcome::Patched(out) } else { PatchOutcome::Untouched }
}

fn patch_preferences_bytes(bytes: &[u8]) -> PatchOutcome {
    let Some(scan) = scan_root(bytes) else {
        return PatchOutcome::Untouched;
    };
    if [scan.extensions, scan.settings, scan.profile, scan.helium, scan.helium_noise, scan.net, scan.safebrowsing]
        .iter()
        .any(|s| matches!(s, ObjState::Invalid))
        || scan.disabled.iter().any(|ext| matches!(ext.obj, ObjState::Invalid))
    {
        return PatchOutcome::Untouched;
    }

    let exts_clean = scan.disabled.iter().all(|ext| is_ext_clean(bytes, ext.obj, &ext.fields));
    let cookie_clean =
        matches!(scan.profile, ObjState::Found(_)) && is_span_eq(bytes, scan.cookie_controls_mode, b"0");
    let noise_clean = matches!(scan.helium, ObjState::Found(_))
        && matches!(scan.helium_noise, ObjState::Found(_))
        && is_span_eq(bytes, scan.helium_noise_enabled, b"false");
    let net_clean =
        matches!(scan.net, ObjState::Found(_)) && is_span_eq(bytes, scan.network_prediction_options, b"0");
    let sb_enabled_clean =
        matches!(scan.safebrowsing, ObjState::Found(_)) && is_span_eq(bytes, scan.safebrowsing_enabled, b"false");
    let sb_enhanced_clean =
        matches!(scan.safebrowsing, ObjState::Found(_)) && is_span_eq(bytes, scan.safebrowsing_enhanced, b"false");
    if exts_clean && cookie_clean && noise_clean && net_clean && sb_enabled_clean && sb_enhanced_clean {
        return PatchOutcome::AlreadyClean;
    }

    let mut edits: Vec<Edit> = Vec::with_capacity(16);
    let mut root_inserts: Vec<Cow<'static, str>> = Vec::with_capacity(5);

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
                            edits.push(Edit { start: vs, end: ve, replacement: Cow::Borrowed(val) });
                        }
                    } else {
                        if !obj.empty || !inserts.is_empty() {
                            inserts.push(',');
                        }
                        inserts.push('"');
                        inserts.push_str(key);
                        inserts.push_str(r#"":"#);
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
                edits.push(insert_kv(settings, joined));
            } else if let ObjState::Found(ext) = scan.extensions {
                edits.push(insert_kv(ext, format!(r#""settings":{{{joined}}}"#)));
            } else {
                root_inserts.push(Cow::Owned(format!(r#""extensions":{{"settings":{{{joined}}}}}"#)));
            }
        }
    }

    if !cookie_clean {
        upsert_depth1(
            &mut edits, &mut root_inserts, (scan.profile, scan.cookie_controls_mode),
            ("0", r#""cookie_controls_mode":0"#, r#""profile":{"cookie_controls_mode":0}"#),
        );
    }
    if !noise_clean {
        upsert_depth2(
            &mut edits, &mut root_inserts, (scan.helium, scan.helium_noise, scan.helium_noise_enabled),
            ("false", r#""enabled":false"#, r#""noise":{"enabled":false}"#, r#""helium":{"noise":{"enabled":false}}"#),
        );
    }
    if !net_clean {
        upsert_depth1(
            &mut edits, &mut root_inserts, (scan.net, scan.network_prediction_options),
            ("0", r#""network_prediction_options":0"#, r#""net":{"network_prediction_options":0}"#),
        );
    }
    if !(sb_enabled_clean && sb_enhanced_clean) {
        if let ObjState::Found(sb) = scan.safebrowsing {
            let mut miss = 0u8;
            for (bit, clean, span) in [(1, sb_enabled_clean, scan.safebrowsing_enabled), (2, sb_enhanced_clean, scan.safebrowsing_enhanced)] {
                if !clean {
                    if let Some((vs, ve)) = span {
                        edits.push(Edit { start: vs, end: ve, replacement: Cow::Borrowed("false") });
                    } else {
                        miss |= bit;
                    }
                }
            }
            if let Some(kv) = match miss {
                3 => Some(r#""enabled":false,"enhanced":false"#),
                1 => Some(r#""enabled":false"#),
                2 => Some(r#""enhanced":false"#),
                _ => None,
            } {
                edits.push(insert_kv(sb, kv));
            }
        } else {
            root_inserts.push(Cow::Borrowed(r#""safebrowsing":{"enabled":false,"enhanced":false}"#));
        }
    }
    if !root_inserts.is_empty() {
        edits.push(insert_kv(scan.root, root_inserts.join(",")));
    }
    apply_edits(bytes, edits)
}

fn patch_local_state_bytes(bytes: &[u8]) -> PatchOutcome {
    let start = skip_ws(bytes, 0);
    if start >= bytes.len() || bytes[start] != b'{' {
        return PatchOutcome::Untouched;
    }
    let mut perf = ObjState::Missing;
    let mut high_eff = ObjState::Missing;
    let mut state_span = None;
    let Some(root) = scan_object(bytes, start, 0, |key, vs, d| {
        if key == b"performance_tuning" {
            scan_child_obj(bytes, vs, d, &mut perf, |k, vs, d| {
                if k == b"high_efficiency_mode" {
                    scan_child_obj(bytes, vs, d, &mut high_eff, |k, vs, d| {
                        let ve = parse_value(bytes, vs, d)?;
                        if k == b"state" {
                            state_span = Some((vs, ve));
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
    }) else {
        return PatchOutcome::Untouched;
    };
    if skip_ws(bytes, root.end) != bytes.len()
        || matches!(perf, ObjState::Invalid)
        || matches!(high_eff, ObjState::Invalid)
    {
        return PatchOutcome::Untouched;
    }
    if matches!(perf, ObjState::Found(_))
        && matches!(high_eff, ObjState::Found(_))
        && is_span_eq(bytes, state_span, b"0")
    {
        return PatchOutcome::AlreadyClean;
    }
    let mut edits = Vec::with_capacity(1);
    let mut root_inserts: Vec<Cow<'static, str>> = Vec::with_capacity(1);
    upsert_depth2(
        &mut edits, &mut root_inserts, (perf, high_eff, state_span),
        ("0", r#""state":0"#, r#""high_efficiency_mode":{"state":0}"#, r#""performance_tuning":{"high_efficiency_mode":{"state":0}}"#),
    );
    if !root_inserts.is_empty() {
        edits.push(insert_kv(root, root_inserts.join(",")));
    }
    apply_edits(bytes, edits)
}

fn is_ext_clean(bytes: &[u8], obj: ObjState, fields: &[Option<(usize, usize)>; 3]) -> bool {
    matches!(obj, ObjState::Found(_))
        && fields[0].is_none_or(|(s, e)| trim_ascii(&bytes[s..e]) == b"0")
        && fields[1].is_some_and(|span| is_single_one_array(bytes, span))
        && fields[2].is_none_or(|span| is_empty_object(bytes, span))
}

// Single-pass RFC 8259 byte-span JSON scanner & validator (zero external crates).

#[inline]
fn skip_bom_and_ws(bytes: &[u8]) -> usize {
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
                    b'u' if i + 5 <= bytes.len() && bytes[i + 1..i + 5].iter().all(u8::is_ascii_hexdigit) => {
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
    if i < bytes.len() && bytes[i] == b'-' { i += 1; }
    if i >= bytes.len() { return None; }
    if bytes[i] == b'0' { i += 1; } else if bytes[i].is_ascii_digit() { i = skip_digits(bytes, i); } else { return None; }
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        if i >= bytes.len() || !bytes[i].is_ascii_digit() { return None; }
        i = skip_digits(bytes, i);
    }
    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        if i < bytes.len() && matches!(bytes[i], b'+' | b'-') { i += 1; }
        if i >= bytes.len() || !bytes[i].is_ascii_digit() { return None; }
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
        b'{' => scan_object(bytes, i, depth + 1, |_, vs, d| parse_value(bytes, vs, d)).map(|s| s.end),
        b'[' => {
            let mut pos = skip_ws(bytes, i + 1);
            if pos < bytes.len() && bytes[pos] == b']' {
                return Some(pos + 1);
            }
            loop {
                pos = skip_ws(bytes, parse_value(bytes, pos, depth + 1)?);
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
        return Some(ObjSpan { end: pos + 1, empty: true });
    }
    loop {
        let key_end = parse_string(bytes, pos)?;
        let key = &bytes[pos + 1..key_end - 1];
        pos = skip_ws(bytes, key_end);
        if pos >= bytes.len() || bytes[pos] != b':' {
            return None;
        }
        let val_start = skip_ws(bytes, pos + 1);
        pos = skip_ws(bytes, on_field(key, val_start, depth + 1)?);
        if pos >= bytes.len() {
            return None;
        }
        match bytes[pos] {
            b',' => pos = skip_ws(bytes, pos + 1),
            b'}' => return Some(ObjSpan { end: pos + 1, empty: false }),
            _ => return None,
        }
    }
}

fn scan_child_obj<F>(bytes: &[u8], start: usize, depth: usize, slot: &mut ObjState, on_field: F) -> Option<usize>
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
    let start = skip_bom_and_ws(bytes);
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
    let mut safebrowsing = ObjState::Missing;
    let mut safebrowsing_enabled = None;
    let mut safebrowsing_enhanced = None;

    let root = scan_object(bytes, start, 0, |key, vs, d| match key {
        b"extensions" => {
            settings = ObjState::Missing;
            disabled = [ExtScan::default(); 2];
            scan_child_obj(bytes, vs, d, &mut extensions, |k, vs, d| {
                if k == b"settings" {
                    disabled = [ExtScan::default(); 2];
                    scan_child_obj(bytes, vs, d, &mut settings, |k, vs, d| {
                        if let Some(idx) = DISABLED_EXT_IDS.iter().position(|id| k == id.as_bytes()) {
                            let ext = &mut disabled[idx];
                            *ext = ExtScan::default();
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
            })
        }
        b"profile" => {
            cookie_controls_mode = None;
            scan_child_obj(bytes, vs, d, &mut profile, |k, vs, d| {
                let ve = parse_value(bytes, vs, d)?;
                if k == b"cookie_controls_mode" { cookie_controls_mode = Some((vs, ve)); }
                Some(ve)
            })
        }
        b"helium" => {
            helium_noise = ObjState::Missing;
            helium_noise_enabled = None;
            scan_child_obj(bytes, vs, d, &mut helium, |k, vs, d| {
                if k == b"noise" {
                    helium_noise_enabled = None;
                    scan_child_obj(bytes, vs, d, &mut helium_noise, |k, vs, d| {
                        let ve = parse_value(bytes, vs, d)?;
                        if k == b"enabled" { helium_noise_enabled = Some((vs, ve)); }
                        Some(ve)
                    })
                } else {
                    parse_value(bytes, vs, d)
                }
            })
        }
        b"net" => {
            network_prediction_options = None;
            scan_child_obj(bytes, vs, d, &mut net, |k, vs, d| {
                let ve = parse_value(bytes, vs, d)?;
                if k == b"network_prediction_options" { network_prediction_options = Some((vs, ve)); }
                Some(ve)
            })
        }
        b"safebrowsing" => {
            safebrowsing_enabled = None;
            safebrowsing_enhanced = None;
            scan_child_obj(bytes, vs, d, &mut safebrowsing, |k, vs, d| {
                let ve = parse_value(bytes, vs, d)?;
                match k {
                    b"enabled" => safebrowsing_enabled = Some((vs, ve)),
                    b"enhanced" => safebrowsing_enhanced = Some((vs, ve)),
                    _ => {}
                }
                Some(ve)
            })
        }
        _ => parse_value(bytes, vs, d),
    })?;
    if skip_ws(bytes, root.end) != bytes.len() {
        return None;
    }
    Some(Scan {
        root, extensions, settings, disabled, profile, cookie_controls_mode,
        helium, helium_noise, helium_noise_enabled, net, network_prediction_options,
        safebrowsing, safebrowsing_enabled, safebrowsing_enhanced,
    })
}

fn is_valid_root_object(bytes: &[u8]) -> bool {
    let start = skip_bom_and_ws(bytes);
    start < bytes.len()
        && bytes[start] == b'{'
        && parse_value(bytes, start, 0).is_some_and(|end| skip_ws(bytes, end) == bytes.len())
}

fn is_empty_object(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2 && bytes[span.0] == b'{' && bytes[span.1 - 1] == b'}' && trim_ascii(&bytes[span.0 + 1..span.1 - 1]).is_empty()
}

fn is_single_one_array(bytes: &[u8], span: (usize, usize)) -> bool {
    span.1 >= span.0 + 2 && bytes[span.0] == b'[' && bytes[span.1 - 1] == b']' && trim_ascii(&bytes[span.0 + 1..span.1 - 1]) == b"1"
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn patch_str(input: &str) -> PatchOutcome { patch_preferences_bytes(input.as_bytes()) }

    #[test]
    fn test_patch_existing_profile_enforces_anti1211_and_preserves_other_keys() {
        let raw = r#"{"account_info":[{"email":"user@example.com","note":"escaped \"quote\" \\"}],"extensions":{"settings":{"hgnhmoommlnhfljgoijnplbefookaepa":{"disable_reasons":[],"path":"/ext"},"blockjmkbacgjkknlgpkjjiijinjdanf":{"disable_reasons":[],"location":5,"preferences":{"a":false}}}},"helium":{"noise":{"enabled":true,"canvas":true},"services":{"enabled":false}},"net":{"http_server_properties":{},"network_prediction_options":2},"profile":{"name":"GeminiLite","cookie_controls_mode":1},"safebrowsing":{"enabled":true,"scout_reporting_enabled":false}}"#;
        let PatchOutcome::Patched(patched) = patch_str(raw) else { panic!("expected Patched") };
        let s = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(s.as_bytes()));
        for kept in [
            r#""email":"user@example.com""#, r#""name":"GeminiLite""#, "hgnhmoommlnhfljgoijnplbefookaepa",
            r#""services":{"enabled":false}"#, r#""http_server_properties":{}"#, r#""scout_reporting_enabled":false"#,
        ] {
            assert!(s.contains(kept), "missing {kept}");
        }
        assert!(s.contains(r#""cookie_controls_mode": 0"#) || s.contains(r#""cookie_controls_mode":0"#));
        assert!(s.contains(r#""enabled": false"#) || s.contains(r#""enabled":false"#));
        assert!(s.contains(r#""enhanced": false"#) || s.contains(r#""enhanced":false"#));
        assert!(s.contains(r#""network_prediction_options": 0"#) || s.contains(r#""network_prediction_options":0"#));
        assert_eq!(patch_str(&s), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_handles_omitted_state_vs_state_one() {
        let omitted = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0},"safebrowsing":{"enabled":false,"enhanced":false}}"#;
        assert_eq!(patch_str(omitted), PatchOutcome::AlreadyClean);

        let state_one = r#"{"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{"state":1,"disable_reasons":[1],"preferences":{}},"jfnekidfgkhnfagaabpddmioknbjglgp":{"disable_reasons":[1],"preferences":{}}}},"helium":{"noise":{"enabled":false}},"net":{"network_prediction_options":0},"profile":{"cookie_controls_mode":0},"safebrowsing":{"enabled":false,"enhanced":false}}"#;
        let PatchOutcome::Patched(patched) = patch_str(state_one) else { panic!("expected Patched") };
        let s = String::from_utf8(patched).unwrap();
        assert!(is_valid_root_object(s.as_bytes()) && s.contains(r#""state":0"#));
        assert_eq!(patch_str(&s), PatchOutcome::AlreadyClean);
    }

    #[test]
    fn test_patch_empty_partial_and_corrupt_objects() {
        for raw in [
            "{}",
            r#"{"theme":1}"#,
            r#"{"helium":{},"net":{},"profile":{},"safebrowsing":{},"extensions":{"settings":{"blockjmkbacgjkknlgpkjjiijinjdanf":{}}}}"#,
            r#"{"helium":{"noise":{}},"safebrowsing":{"enabled":false}}"#,
            r#"{"safebrowsing":{"enhanced":false}}"#,
        ] {
            let PatchOutcome::Patched(patched) = patch_str(raw) else { panic!("expected Patched for {raw}") };
            let s = String::from_utf8(patched).unwrap();
            assert!(is_valid_root_object(s.as_bytes()));
            assert!(DISABLED_EXT_IDS.iter().all(|id| s.contains(id)));
            assert!(s.contains(r#""safebrowsing""#) && s.contains(r#""enhanced":false"#));
            assert_eq!(patch_str(&s), PatchOutcome::AlreadyClean);
        }
        for bad in [
            "{not valid json", "{}{}", "[]", r#"{"extensions":123}"#,
            r#"{"profile":"wrong"}"#, r#"{"helium":true}"#, r#"{"helium":{"noise":[]}}"#,
            r#"{"net":42}"#, r#"{"safebrowsing":false}"#,
        ] {
            assert_eq!(patch_str(bad), PatchOutcome::Untouched);
        }
    }

    #[test]
    fn test_prepare_isolated_profile_sw_purge_local_state_and_live_singleton_lock() {
        let base = std::env::temp_dir().join(format!("gl_prefs_ut_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        let p_mig = base.join("mig");
        fs::create_dir_all(p_mig.join("Default/Service Worker/CacheStorage/blob")).unwrap();
        fs::create_dir_all(p_mig.join("Default/Service Worker/Database")).unwrap();
        fs::write(p_mig.join("Default/Service Worker/Database/000003.log"), b"stale").unwrap();
        fs::create_dir_all(p_mig.join("Default/Code Cache/js/entry")).unwrap();
        let cookies = p_mig.join("Default/Cookies");
        fs::write(&cookies, b"SQLite format 3").unwrap();
        fs::write(p_mig.join("Local State"), br#"{"performance_tuning":{"high_efficiency_mode":{"state":2}}}"#).unwrap();
        prepare_isolated_profile(&p_mig);
        assert!(!p_mig.join("Default/Service Worker").exists());
        assert!(!p_mig.join("Default/Code Cache/js").exists());
        assert!(cookies.exists(), "Cookies must never be deleted");
        assert_eq!(patch_str(&fs::read_to_string(p_mig.join("Default/Preferences")).unwrap()), PatchOutcome::AlreadyClean);
        assert_eq!(patch_local_state_bytes(&fs::read(p_mig.join("Local State")).unwrap()), PatchOutcome::AlreadyClean);

        let fake_proc = base.join("proc");
        fs::create_dir_all(fake_proc.join("4242")).unwrap();
        let p_lock = base.join("locked");
        fs::create_dir_all(p_lock.join("Default")).unwrap();
        symlink("cachyos-999999", p_lock.join("SingletonLock")).unwrap();
        assert!(!has_active_singleton_lock(&p_lock, Some("cachyos"), &fake_proc));
        assert!(fs::symlink_metadata(p_lock.join("SingletonLock")).is_err());

        symlink("cachyos-4242", p_lock.join("SingletonLock")).unwrap();
        assert!(has_active_singleton_lock(&p_lock, Some("cachyos"), &fake_proc));
        assert!(fs::symlink_metadata(p_lock.join("SingletonLock")).is_ok());
        assert!(has_active_singleton_lock(&p_lock, Some("otherhost"), &fake_proc));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_duplicate_keys_reset_child_spans_bom_and_object_depth() {
        assert!(matches!(patch_str(r#"{"safebrowsing":{"enabled":false,"enhanced":false},"safebrowsing":{}}"#), PatchOutcome::Patched(_)));
        assert!(matches!(patch_str(r#"{"profile":{"cookie_controls_mode":0},"profile":{}}"#), PatchOutcome::Patched(_)));
        let PatchOutcome::Patched(out) = patch_str("\u{FEFF}{}") else { panic!("expected BOM JSON patched"); };
        assert!(is_valid_root_object(&out));
        let deep = format!("{}1{}", r#"{"a":"#.repeat(70), "}".repeat(70));
        assert_eq!(patch_str(&deep), PatchOutcome::Untouched);
    }
}
