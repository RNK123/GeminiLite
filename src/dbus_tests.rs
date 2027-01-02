use super::*;
use crate::kwin::{ActionOutcome, execute_script_dbus};

fn mock_conn(stream: UnixStream) -> DBusConn {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    DBusConn {
        reader: BufReader::with_capacity(4096, stream),
        next_serial: 2,
        unique_name: ":1.50".to_owned(),
        fields_buf: Vec::new(),
    }
}

fn build_test_frame(mtype: u8, serial: u32, reply_serial: u32, sig: &str, body: &[u8]) -> Vec<u8> {
    let mut fields = vec![HDR_REPLY_SERIAL];
    enc_sig(&mut fields, "u");
    pad_to(&mut fields, 4);
    fields.extend_from_slice(&reply_serial.to_ne_bytes());
    if !sig.is_empty() {
        pad_to(&mut fields, 8);
        fields.push(HDR_SIGNATURE);
        enc_sig(&mut fields, "g");
        enc_sig(&mut fields, sig);
    }
    let mut f = vec![ENDIAN_BYTE, mtype, 0, 1];
    f.extend_from_slice(&(body.len() as u32).to_ne_bytes());
    f.extend_from_slice(&serial.to_ne_bytes());
    f.extend_from_slice(&(fields.len() as u32).to_ne_bytes());
    f.extend_from_slice(&fields);
    pad_to(&mut f, 8);
    f.extend_from_slice(body);
    f
}

fn build_done_call(serial: u32, found: bool) -> Vec<u8> {
    let mut body = Vec::new();
    body.extend_from_slice(&(u32::from(found)).to_ne_bytes());
    let mut msg = start_message(MSG_METHOD_CALL, FLAG_NO_REPLY_EXPECTED, serial, body.len(), 64);
    enc_hdr_str(&mut msg, HDR_PATH, "o", "/gl");
    enc_hdr_str(&mut msg, HDR_INTERFACE, "s", "org.gl.R");
    enc_hdr_str(&mut msg, HDR_MEMBER, "s", "Done");
    finish_message(msg, &body)
}

fn portal_variant_body(val: u32, nested: bool) -> Vec<u8> {
    let mut body = Vec::new();
    if nested {
        enc_sig(&mut body, "v");
    }
    enc_sig(&mut body, "u");
    pad_to(&mut body, 4);
    body.extend_from_slice(&val.to_ne_bytes());
    body
}

#[test]
fn test_enc_dec_str_roundtrip() {
    let mut buf = Vec::new();
    enc_str(&mut buf, "hello");
    enc_str(&mut buf, "world!");
    let (s1, next) = dec_str(&buf, 0).unwrap();
    let (s2, end) = dec_str(&buf, next).unwrap();
    assert_eq!(s1, "hello");
    assert_eq!(s2, "world!");
    assert_eq!(end, buf.len());
}

#[test]
fn test_decode_percent() {
    assert_eq!(decode_percent("/run/user/1000/bus"), "/run/user/1000/bus");
    assert_eq!(decode_percent("/tmp/a%20b%2Fc"), "/tmp/a b/c");
}

#[test]
fn test_portal_variant_decoding() {
    let mk = |val, nested| DBusMsg {
        mtype: MSG_METHOD_RETURN,
        flags: 0,
        serial: 1,
        reply_serial: Some(1),
        member: None,
        sender: None,
        body: portal_variant_body(val, nested),
    };
    assert_eq!(mk(1, false).body_portal_color_scheme(), Some(1));
    assert_eq!(mk(2, true).body_portal_color_scheme(), Some(2));
}

#[test]
fn test_oneshot_pipelines_hello_and_read_one_with_read_fallback() {
    let (client, mut server) = UnixStream::pair().unwrap();
    let handle = std::thread::spawn(move || {
        let mut buf = [0u8; 2048];
        let n = std::io::Read::read(&mut server, &mut buf).unwrap();
        assert!(buf[..n].starts_with(b"\0AUTH EXTERNAL 31303030\r\nBEGIN\r\n"));
        assert!(buf[..n].windows(5).any(|w| w == b"Hello") && buf[..n].windows(7).any(|w| w == b"ReadOne"));
        let mut hello_body = Vec::new();
        enc_str(&mut hello_body, ":1.99");
        let mut out = b"OK 0123456789abcdef\r\n".to_vec();
        out.extend_from_slice(&build_test_frame(MSG_METHOD_RETURN, 10, 1, "s", &hello_body));
        out.extend_from_slice(&build_test_frame(MSG_ERROR, 11, 2, "", &[]));
        server.write_all(&out).unwrap();
        let n2 = std::io::Read::read(&mut server, &mut buf).unwrap();
        assert!(buf[..n2].windows(4).any(|w| w == b"Read"));
        let rb = portal_variant_body(1, true);
        server.write_all(&build_test_frame(MSG_METHOD_RETURN, 12, 3, "v", &rb)).unwrap();
    });
    assert_eq!(query_portal_theme_on_stream(client, "31303030"), PortalTheme::Dark);
    handle.join().unwrap();
}

fn read_until_contains(stream: &mut UnixStream, needle: &[u8]) {
    let mut acc = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    while !acc.windows(needle.len()).any(|w| w == needle) {
        let n = stream.read(&mut chunk).unwrap();
        assert!(n > 0, "EOF before receiving {:?}", String::from_utf8_lossy(needle));
        acc.extend_from_slice(&chunk[..n]);
    }
}

fn run_kwin_pipeline_test(
    suffix: &str,
    script_id: i32,
    expected: ActionOutcome,
    respond: impl FnOnce(&mut UnixStream) + Send + 'static,
) {
    let (client, mut server) = UnixStream::pair().unwrap();
    let handle = std::thread::spawn(move || {
        read_until_contains(&mut server, b"loadScript");
        server.write_all(&build_test_frame(MSG_METHOD_RETURN, 20, 2, "i", &script_id.to_ne_bytes())).unwrap();
        read_until_contains(&mut server, b"ReadOne");
        respond(&mut server);
    });
    let mut conn = mock_conn(client);
    let plugin = format!("gemini_lite_ut_{suffix}_{}", std::process::id());
    assert_eq!(execute_script_dbus(&mut conn, &plugin, "/*noop*/", true), Some(expected));
    handle.join().unwrap();
}

#[test]
fn test_kwin_pipeline_reply_before_done() {
    run_kwin_pipeline_test("pre", 7, ActionOutcome { handled: false, portal_theme: Some(PortalTheme::Dark) }, |srv| {
        let mut out = build_test_frame(MSG_METHOD_RETURN, 21, 4, "v", &portal_variant_body(1, false));
        out.extend_from_slice(&build_test_frame(MSG_METHOD_RETURN, 22, 3, "", &[]));
        out.extend_from_slice(&build_done_call(23, false));
        srv.write_all(&out).unwrap();
    });
}

#[test]
fn test_kwin_pipeline_reply_after_done() {
    run_kwin_pipeline_test("post", 3, ActionOutcome { handled: false, portal_theme: Some(PortalTheme::Light) }, |srv| {
        let mut out = build_test_frame(MSG_METHOD_RETURN, 31, 3, "", &[]);
        out.extend_from_slice(&build_done_call(32, false));
        srv.write_all(&out).unwrap();
        read_until_contains(srv, b"unloadScript");
        srv.write_all(&build_test_frame(MSG_METHOD_RETURN, 33, 4, "v", &portal_variant_body(2, false))).unwrap();
    });
}

#[test]
fn test_kwin_pipeline_read_one_error_falls_back_to_read() {
    run_kwin_pipeline_test("fb", 5, ActionOutcome { handled: false, portal_theme: Some(PortalTheme::Dark) }, |srv| {
        let mut out = build_test_frame(MSG_ERROR, 41, 4, "", &[]);
        out.extend_from_slice(&build_test_frame(MSG_METHOD_RETURN, 42, 3, "", &[]));
        out.extend_from_slice(&build_done_call(43, false));
        srv.write_all(&out).unwrap();
        read_until_contains(srv, b"Read");
        srv.write_all(&build_test_frame(MSG_METHOD_RETURN, 44, 6, "v", &portal_variant_body(1, true))).unwrap();
    });
}

#[test]
fn test_kwin_pipeline_handled_true_returns_without_waiting_for_portal() {
    run_kwin_pipeline_test("hit", 9, ActionOutcome { handled: true, portal_theme: None }, |srv| {
        let mut out = build_test_frame(MSG_METHOD_RETURN, 51, 3, "", &[]);
        out.extend_from_slice(&build_done_call(52, true));
        srv.write_all(&out).unwrap();
    });
}
