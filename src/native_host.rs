use std::borrow::Cow;
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use crate::diag;

pub const HOST_NAME: &str = "com.geminilite.opener";
#[allow(dead_code)] // Verified against extension/manifest.json SPKI key by tests/extension.test.js
pub const EXTENSION_ID: &str = "hgnhmoommlnhfljgoijnplbefookaepa";
pub const ALLOWED_ORIGIN: &str = "chrome-extension://hgnhmoommlnhfljgoijnplbefookaepa/";

const MAX_FRAME_LEN: usize = 64 * 1024;
const MAX_URL_LEN: usize = 8192;
const HELIUM_PREFIX: &str = "/opt/helium-browser-bin";

pub fn shared_helium_profile_dir() -> PathBuf {
    crate::config_dir().join("net.imput.helium")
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
    crate::write_atomic(&manifest_path, expected.as_bytes())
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

fn read_frame<R: Read>(reader: &mut R, buf: &mut Vec<u8>) -> io::Result<bool> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(false),
        Err(err) => return Err(err),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid native messaging frame length",
        ));
    }
    buf.resize(len, 0);
    reader.read_exact(buf)?;
    Ok(true)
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

use crate::prefs::{parse_value, skip_ws};

fn parse_hex_u16(bytes: &[u8], start: usize) -> Option<u16> {
    let hex = std::str::from_utf8(bytes.get(start..start + 4)?).ok()?;
    u16::from_str_radix(hex, 16).ok()
}

fn parse_json_string(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut out = String::with_capacity(64);
    while i < bytes.len() {
        let run_start = i;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'"' || b == b'\\' {
                break;
            }
            if b < 0x20 {
                return None;
            }
            i += 1;
        }
        if i > run_start {
            let s = std::str::from_utf8(&bytes[run_start..i]).ok()?;
            out.push_str(s);
        }
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'"' {
            return Some((out, i + 1));
        }
        // bytes[i] == b'\\'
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
                let code = parse_hex_u16(bytes, i + 1)?;
                if (0xD800..=0xDBFF).contains(&code) {
                    if bytes.get(i + 5) != Some(&b'\\') || bytes.get(i + 6) != Some(&b'u') {
                        return None;
                    }
                    let low = parse_hex_u16(bytes, i + 7)?;
                    if !(0xDC00..=0xDFFF).contains(&low) {
                        return None;
                    }
                    let combined = 0x10000
                        + ((u32::from(code - 0xD800) << 10) | u32::from(low - 0xDC00));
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
        i = parse_value(payload, i, 0)?;
        i = skip_ws(payload, i);
        match payload.get(i) {
            Some(b',') => i = skip_ws(payload, i + 1),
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

pub fn open_url_in_default_browser(url: &str, clean_ld: Option<&str>) -> Result<Child, String> {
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
        match clean_ld {
            Some(ld) => {
                cmd.env("LD_LIBRARY_PATH", ld);
            }
            None => {
                cmd.env_remove("LD_LIBRARY_PATH");
            }
        }
        match cmd.spawn() {
            Ok(child) => return Ok(child),
            Err(err) => last_err = Some(format!("{bin}: {err}")),
        }
    }

    Err(last_err.unwrap_or_else(|| "no external browser opener available".to_string()))
}

pub fn run_native_host(data_dir: &Path) -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::with_capacity(1024, stdin.lock());
    let mut writer = stdout.lock();
    let clean_ld = sanitize_ld_library_path(env::var("LD_LIBRARY_PATH").ok().as_deref());
    let mut children: Vec<Child> = Vec::new();
    let mut frame = Vec::with_capacity(256);

    loop {
        children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));

        match read_frame(&mut reader, &mut frame) {
            Ok(true) => {}
            Ok(false) => {
                children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));
                return 0;
            }
            Err(err) => {
                children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));
                diag::append_entry(data_dir, "ERROR", "native-host", &err.to_string());
                return 1;
            }
        }

        let response: Cow<'static, str> = match extract_url_field(&frame) {
            Some(url) => match validate_external_url(&url) {
                Ok(valid_url) => match open_url_in_default_browser(valid_url, clean_ld.as_deref()) {
                    Ok(child) => {
                        children.push(child);
                        Cow::Borrowed("{\"ok\":true}")
                    }
                    Err(err) => {
                        diag::append_entry(data_dir, "ERROR", "native-host", &err);
                        Cow::Owned(format!(
                            "{{\"ok\":false,\"error\":\"{}\"}}",
                            json_escape(&err)
                        ))
                    }
                },
                Err(reason) => Cow::Owned(format!(
                    "{{\"ok\":false,\"error\":\"{}\"}}",
                    json_escape(reason)
                )),
            },
            None => Cow::Borrowed("{\"ok\":false,\"error\":\"missing url\"}"),
        };

        if frame.capacity() > 1024 {
            frame.clear();
            frame.shrink_to(1024);
        }

        if let Err(err) = write_frame(&mut writer, &response) {
            children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));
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
        assert_eq!(
            extract_url_field(br#"{"url":"https://a.test/\uD83D\uDE80"}"#).as_deref(),
            Some("https://a.test/🚀")
        );
        assert_eq!(
            extract_url_field("{\"url\":\"https://exämple.test/café/🚀\"}".as_bytes()).as_deref(),
            Some("https://exämple.test/café/🚀")
        );
        assert_eq!(extract_url_field(b"{\"url\":\"https://a.test/\xff\"}"), None);
        assert_eq!(extract_url_field(b"{\"url\":\"https://a.test/\n\"}"), None);
        assert_eq!(extract_url_field(br#"{"other":"x"}"#), None);
        assert_eq!(extract_url_field(br#"not json"#), None);
    }

    #[test]
    fn test_frame_roundtrip_and_reuse() {
        let mut buf = Vec::new();
        write_frame(&mut buf, r#"{"ok":true}"#).unwrap();
        let large = format!(r#"{{"url":"https://example.com/{}"}}"#, "a".repeat(2048));
        write_frame(&mut buf, &large).unwrap();
        let mut cursor = Cursor::new(buf);
        let mut frame = Vec::with_capacity(256);

        assert!(read_frame(&mut cursor, &mut frame).unwrap());
        assert_eq!(frame, br#"{"ok":true}"#);

        assert!(read_frame(&mut cursor, &mut frame).unwrap());
        assert_eq!(frame, large.as_bytes());
        assert!(frame.capacity() > 1024);
        frame.clear();
        frame.shrink_to(1024);
        assert!(frame.capacity() <= 1024);

        assert!(!read_frame(&mut cursor, &mut frame).unwrap());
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
