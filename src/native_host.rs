use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::diag;

pub const HOST_NAME: &str = "com.geminilite.opener";
#[allow(dead_code)]
pub const EXTENSION_ID: &str = "hgnhmoommlnhfljgoijnplbefookaepa";
pub const ALLOWED_ORIGIN: &str = "chrome-extension://hgnhmoommlnhfljgoijnplbefookaepa/";

const MAX_FRAME_LEN: usize = 64 * 1024;
const MAX_URL_LEN: usize = 8192;
const HELIUM_PREFIX: &str = "/opt/helium-browser-bin";

pub fn shared_helium_profile_dir() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("net.imput.helium");
    }
    crate::home_dir().join(".config/net.imput.helium")
}

pub fn resolve_host_binary() -> PathBuf {
    if let Ok(exe) = env::current_exe()
        && exe.is_file()
    {
        return exe;
    }
    crate::home_dir().join(".local/bin/gemini-lite")
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

fn build_manifest_json(bin_path: &Path) -> String {
    let escaped_bin = json_escape(&bin_path.to_string_lossy());
    format!(
        "{{\n  \"name\": \"{HOST_NAME}\",\n  \"description\": \"GeminiLite external browser opener\",\n  \"path\": \"{escaped_bin}\",\n  \"type\": \"stdio\",\n  \"allowed_origins\": [\n    \"{ALLOWED_ORIGIN}\"\n  ]\n}}\n"
    )
}

pub fn ensure_manifest(profile_dir: &Path, bin_path: &Path) -> io::Result<()> {
    let hosts_dir = profile_dir.join("NativeMessagingHosts");
    let manifest_path = hosts_dir.join(format!("{HOST_NAME}.json"));
    let expected = build_manifest_json(bin_path);

    if let Ok(existing) = fs::read_to_string(&manifest_path)
        && existing == expected
    {
        return Ok(());
    }

    fs::create_dir_all(&hosts_dir)?;
    let tmp = manifest_path.with_extension(format!("gl.{}.tmp", std::process::id()));
    fs::write(&tmp, expected.as_bytes())?;
    if let Err(err) = fs::rename(&tmp, &manifest_path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

pub fn install_manifests(isolated_profile_dir: &Path) {
    let bin = resolve_host_binary();
    let _ = ensure_manifest(isolated_profile_dir, &bin);
    let shared_dir = shared_helium_profile_dir();
    if fs::metadata(&shared_dir).is_ok() {
        let _ = ensure_manifest(&shared_dir, &bin);
    }
}

pub fn validate_external_url(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty() || raw.len() > MAX_URL_LEN {
        return Err("invalid url length");
    }
    if raw
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b' ' || b == b'\t')
    {
        return Err("invalid control or whitespace character");
    }
    let rest = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .ok_or("unsupported url scheme")?;
    let host_first = rest.bytes().next().ok_or("missing host")?;
    if matches!(host_first, b'/' | b'?' | b'#') {
        return Err("empty host");
    }
    Ok(raw)
}

fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid native messaging frame length",
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame<W: Write>(writer: &mut W, json: &str) -> io::Result<()> {
    let bytes = json.as_bytes();
    let len: u32 = bytes
        .len()
        .try_into()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "frame too large"))?;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(bytes)?;
    writer.flush()
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn parse_json_string(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut out = String::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some((out, i + 1));
        }
        if b == b'\\' {
            i += 1;
            let esc = *bytes.get(i)?;
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'b' => out.push('\u{0008}'),
                b'f' => out.push('\u{000c}'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'u' => {
                    let hex = std::str::from_utf8(bytes.get(i + 1..i + 5)?).ok()?;
                    let code = u16::from_str_radix(hex, 16).ok()?;
                    let ch = char::from_u32(u32::from(code))?;
                    out.push(ch);
                    i += 4;
                }
                _ => return None,
            }
            i += 1;
            continue;
        }
        if b < 0x20 {
            return None;
        }
        let rest = std::str::from_utf8(&bytes[i..]).ok()?;
        let ch = rest.chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    None
}

fn skip_json_value(bytes: &[u8], start: usize) -> Option<usize> {
    let i = skip_ws(bytes, start);
    let b = *bytes.get(i)?;
    match b {
        b'"' => parse_json_string(bytes, i).map(|(_, next)| next),
        b'{' | b'[' => {
            let mut depth = 0usize;
            let mut idx = i;
            while idx < bytes.len() {
                match bytes[idx] {
                    b'"' => {
                        let (_, next) = parse_json_string(bytes, idx)?;
                        idx = next;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        idx += 1;
                    }
                    b'}' | b']' => {
                        depth -= 1;
                        idx += 1;
                        if depth == 0 {
                            return Some(idx);
                        }
                    }
                    _ => idx += 1,
                }
            }
            None
        }
        _ => {
            let mut idx = i;
            while idx < bytes.len()
                && !matches!(bytes[idx], b',' | b'}' | b']')
                && !bytes[idx].is_ascii_whitespace()
            {
                idx += 1;
            }
            (idx > i).then_some(idx)
        }
    }
}

pub fn extract_url_field(payload: &[u8]) -> Option<String> {
    let mut i = skip_ws(payload, 0);
    if payload.get(i) != Some(&b'{') {
        return None;
    }
    i = skip_ws(payload, i + 1);
    if payload.get(i) == Some(&b'}') {
        return None;
    }
    while i < payload.len() {
        let (key, after_key) = parse_json_string(payload, i)?;
        i = skip_ws(payload, after_key);
        if payload.get(i) != Some(&b':') {
            return None;
        }
        i = skip_ws(payload, i + 1);
        if key == "url" {
            let (val, _) = parse_json_string(payload, i)?;
            return Some(val);
        }
        i = skip_json_value(payload, i)?;
        i = skip_ws(payload, i);
        match payload.get(i) {
            Some(b',') => i = skip_ws(payload, i + 1),
            Some(b'}') => return None,
            _ => return None,
        }
    }
    None
}

pub fn sanitize_ld_library_path(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let kept: Vec<&str> = raw
        .split(':')
        .filter(|seg| !seg.is_empty() && !seg.starts_with(HELIUM_PREFIX))
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(":"))
    }
}

pub fn open_url_in_default_browser(url: &str) -> Result<(), String> {
    let clean_ld = sanitize_ld_library_path(env::var("LD_LIBRARY_PATH").ok().as_deref());
    let candidates: &[(&str, &[&str])] = &[
        ("xdg-open", &[]),
        ("/usr/bin/xdg-open", &[]),
        ("kde-open", &[]),
        ("gio", &["open"]),
    ];

    let mut last_err = None;
    for (bin, prefix_args) in candidates {
        let mut cmd = Command::new(bin);
        cmd.args(*prefix_args)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env_remove("CHROME_WRAPPER")
            .env_remove("CHROME_VERSION_EXTRA")
            .env_remove("CHROME_DESKTOP")
            .process_group(0);
        match &clean_ld {
            Some(ld) => {
                cmd.env("LD_LIBRARY_PATH", ld);
            }
            None => {
                cmd.env_remove("LD_LIBRARY_PATH");
            }
        }
        match cmd.spawn() {
            Ok(_) => return Ok(()),
            Err(err) => last_err = Some(format!("{bin}: {err}")),
        }
    }

    Err(last_err.unwrap_or_else(|| "no external browser opener available".to_string()))
}

pub fn run_native_host(data_dir: &Path) -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut writer = io::BufWriter::new(stdout.lock());

    loop {
        let frame = match read_frame(&mut reader) {
            Ok(Some(frame)) => frame,
            Ok(None) => return 0,
            Err(err) => {
                diag::append_entry(data_dir, "ERROR", "native-host", &err.to_string());
                return 1;
            }
        };

        let response = match extract_url_field(&frame) {
            Some(url) => match validate_external_url(&url) {
                Ok(valid_url) => match open_url_in_default_browser(valid_url) {
                    Ok(()) => "{\"ok\":true}".to_string(),
                    Err(err) => {
                        diag::append_entry(data_dir, "ERROR", "native-host", &err);
                        format!("{{\"ok\":false,\"error\":\"{}\"}}", json_escape(&err))
                    }
                },
                Err(reason) => format!("{{\"ok\":false,\"error\":\"{}\"}}", json_escape(reason)),
            },
            None => "{\"ok\":false,\"error\":\"missing url\"}".to_string(),
        };

        if let Err(err) = write_frame(&mut writer, &response) {
            diag::append_entry(data_dir, "ERROR", "native-host", &err.to_string());
            return 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn test_validate_external_url() {
        assert_eq!(
            validate_external_url("https://example.com/a?b=1#c"),
            Ok("https://example.com/a?b=1#c")
        );
        assert_eq!(
            validate_external_url("http://localhost:8080"),
            Ok("http://localhost:8080")
        );
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,hi").is_err());
        assert!(validate_external_url("https://").is_err());
        assert!(validate_external_url("https:///path").is_err());
        assert!(validate_external_url("https://example.com/a\nb").is_err());
        assert!(validate_external_url("https://example.com/a b").is_err());
        let too_long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN));
        assert!(validate_external_url(&too_long).is_err());
    }

    #[test]
    fn test_extract_url_field() {
        assert_eq!(
            extract_url_field(br#"{"url":"https://example.com/a\/b?q=\"1\""}"#).as_deref(),
            Some("https://example.com/a/b?q=\"1\"")
        );
        assert_eq!(
            extract_url_field(br#"{"meta":{"n":1},"url":"https://a.test/\u0078"}"#).as_deref(),
            Some("https://a.test/x")
        );
        assert_eq!(extract_url_field(br#"{"other":"x"}"#), None);
        assert_eq!(extract_url_field(br#"not json"#), None);
    }

    #[test]
    fn test_frame_roundtrip() {
        let mut buf = Vec::new();
        write_frame(&mut buf, r#"{"ok":true}"#).unwrap();
        let mut cursor = Cursor::new(buf);
        let frame = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(frame, br#"{"ok":true}"#);
        assert_eq!(read_frame(&mut cursor).unwrap(), None);
    }

    #[test]
    fn test_sanitize_ld_library_path() {
        assert_eq!(
            sanitize_ld_library_path(Some(
                "/opt/helium-browser-bin:/opt/helium-browser-bin/lib:/usr/local/lib"
            )),
            Some("/usr/local/lib".to_string())
        );
        assert_eq!(
            sanitize_ld_library_path(Some("/opt/helium-browser-bin:/opt/helium-browser-bin/lib")),
            None
        );
        assert_eq!(sanitize_ld_library_path(None), None);
    }

    #[test]
    fn test_ensure_manifest_idempotent_and_escaped() {
        let dir = env::temp_dir().join(format!("geminilite-nh-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let bin = Path::new("/tmp/bin\"with\\chars/gemini-lite");

        ensure_manifest(&dir, bin).unwrap();
        let manifest_path = dir
            .join("NativeMessagingHosts")
            .join(format!("{HOST_NAME}.json"));
        let first = fs::read_to_string(&manifest_path).unwrap();
        assert!(first.contains(ALLOWED_ORIGIN));
        assert!(first.contains("/tmp/bin\\\"with\\\\chars/gemini-lite"));

        ensure_manifest(&dir, bin).unwrap();
        let second = fs::read_to_string(&manifest_path).unwrap();
        assert_eq!(first, second);

        let _ = fs::remove_dir_all(&dir);
    }
}
