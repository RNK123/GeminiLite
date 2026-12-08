use std::env;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

pub const MSG_METHOD_CALL: u8 = 1;
pub const MSG_METHOD_RETURN: u8 = 2;
const MSG_ERROR: u8 = 3;
const FLAG_NO_REPLY_EXPECTED: u8 = 1;

const HDR_PATH: u8 = 1;
const HDR_INTERFACE: u8 = 2;
const HDR_MEMBER: u8 = 3;
const HDR_REPLY_SERIAL: u8 = 5;
const HDR_DESTINATION: u8 = 6;
const HDR_SENDER: u8 = 7;
const HDR_SIGNATURE: u8 = 8;

const MAX_PAYLOAD: usize = 65_536;
const MAX_NON_REPLY_MSGS: usize = 64;
const MAX_SASL_LINE: usize = 512;
const RX_CHUNK: usize = 4096;
const DEFAULT_TIMEOUT: Duration = Duration::from_millis(150);

pub struct MethodCall<'a> {
    pub dest: &'a str,
    pub path: &'a str,
    pub iface: &'a str,
    pub member: &'a str,
    pub sig: &'a str,
    pub body: &'a [u8],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalTheme {
    Unavailable,
    Light,
    Dark,
}

pub struct DBusMsg {
    pub mtype: u8,
    pub flags: u8,
    pub endian: u8,
    pub serial: u32,
    pub member: Option<String>,
    pub reply_serial: Option<u32>,
    pub sender: Option<String>,
    pub body: Vec<u8>,
}

impl DBusMsg {
    pub fn is_reply(&self) -> bool {
        self.mtype == MSG_METHOD_RETURN
    }

    pub fn is_error(&self) -> bool {
        self.mtype == MSG_ERROR
    }

    pub fn expects_reply(&self) -> bool {
        (self.flags & FLAG_NO_REPLY_EXPECTED) == 0
    }

    pub fn body_u32(&self) -> Option<u32> {
        (self.body.len() >= 4).then(|| read_u32(self.endian, &self.body[..4]))
    }

    pub fn body_i32(&self) -> Option<i32> {
        self.body_u32().map(|v| v as i32)
    }

    pub fn body_bool(&self) -> Option<bool> {
        self.body_u32().map(|v| v != 0)
    }

    pub fn body_str(&self) -> Option<String> {
        let len = self.body_u32()? as usize;
        (4 + len < self.body.len())
            .then(|| String::from_utf8_lossy(&self.body[4..4 + len]).into_owned())
    }

    pub fn body_variant_u32(&self) -> Option<u32> {
        let mut pos = 0usize;
        for _ in 0..2 {
            if pos >= self.body.len() {
                return None;
            }
            let sig_len = self.body[pos] as usize;
            if pos + 1 + sig_len >= self.body.len() || self.body[pos + 1 + sig_len] != 0 {
                return None;
            }
            let sig = &self.body[pos + 1..pos + 1 + sig_len];
            pos += sig_len + 2;
            if sig == b"v" {
                continue;
            }
            if sig == b"u" {
                pos = (pos + 3) & !3;
                return (pos + 4 <= self.body.len())
                    .then(|| read_u32(self.endian, &self.body[pos..pos + 4]));
            }
            return None;
        }
        None
    }
}

pub struct DBusConn {
    stream: UnixStream,
    serial: u32,
    unique_name: String,
    rx_buf: Vec<u8>,
    rx_pos: usize,
    tx_buf: Vec<u8>,
    hdr_buf: Vec<u8>,
}

impl DBusConn {
    pub fn connect() -> Option<Self> {
        let sock_path = session_bus_path()?;
        let uid = fs::metadata("/proc/self").ok()?.uid();

        let stream = UnixStream::connect(&sock_path).ok()?;
        let _ = stream.set_read_timeout(Some(DEFAULT_TIMEOUT));
        let _ = stream.set_write_timeout(Some(DEFAULT_TIMEOUT));

        let mut conn = Self {
            stream,
            serial: 0,
            unique_name: String::new(),
            rx_buf: Vec::with_capacity(RX_CHUNK),
            rx_pos: 0,
            tx_buf: Vec::with_capacity(512),
            hdr_buf: Vec::with_capacity(192),
        };

        conn.authenticate_and_hello(uid)?;
        Some(conn)
    }

    fn authenticate_and_hello(&mut self, uid: u32) -> Option<()> {
        // Format "\0AUTH EXTERNAL <hex(uid)>\r\n" directly into tx_buf (zero String allocs).
        self.tx_buf.clear();
        self.tx_buf.extend_from_slice(b"\0AUTH EXTERNAL ");
        write_uid_hex(&mut self.tx_buf, uid);
        self.tx_buf.extend_from_slice(b"\r\n");
        self.stream.write_all(&self.tx_buf).ok()?;

        // Read SASL "OK <guid>\r\n" in a single buffered read syscall (instead of 1-byte reads).
        let line_end = self.read_crlf_line()?;
        if !self.rx_buf[self.rx_pos..line_end].starts_with(b"OK ") {
            return None;
        }
        self.consume_rx(line_end - self.rx_pos);

        // Pipeline "BEGIN\r\n" + org.freedesktop.DBus.Hello in one single write_all() syscall.
        self.tx_buf.clear();
        self.tx_buf.extend_from_slice(b"BEGIN\r\n");
        let hello = MethodCall {
            dest: "org.freedesktop.DBus",
            path: "/org/freedesktop/DBus",
            iface: "org.freedesktop.DBus",
            member: "Hello",
            sig: "",
            body: &[],
        };
        let serial = self.append_method_call(&hello, 0);
        self.stream.write_all(&self.tx_buf).ok()?;

        let reply = self.wait_for_reply(serial, &mut |_| {})?;
        if !reply.is_reply() {
            return None;
        }
        let uniq = reply.body_str()?;
        if uniq.is_empty() || uniq.contains('"') || uniq.contains('\\') {
            return None;
        }
        self.unique_name = uniq;
        Some(())
    }

    pub fn unique_name(&self) -> &str {
        &self.unique_name
    }

    pub fn query_portal_theme(&mut self) -> PortalTheme {
        let mut body = Vec::with_capacity(64);
        enc_str(&mut body, "org.freedesktop.appearance");
        enc_str(&mut body, "color-scheme");
        let Some(reply) = self.call_simple(&MethodCall {
            dest: "org.freedesktop.portal.Desktop",
            path: "/org/freedesktop/portal/desktop",
            iface: "org.freedesktop.portal.Settings",
            member: "Read",
            sig: "ss",
            body: &body,
        }) else {
            return PortalTheme::Unavailable;
        };
        if !reply.is_reply() {
            return PortalTheme::Unavailable;
        }
        match reply.body_variant_u32() {
            Some(1) => PortalTheme::Dark,
            Some(_) => PortalTheme::Light,
            None => PortalTheme::Unavailable,
        }
    }

    pub fn set_read_timeout(&self, timeout: Duration) {
        let _ = self.stream.set_read_timeout(Some(timeout));
    }

    pub fn call_simple(&mut self, req: &MethodCall<'_>) -> Option<DBusMsg> {
        self.call(req, &mut |_| {})
    }

    pub fn call_no_reply(&mut self, req: &MethodCall<'_>) {
        self.tx_buf.clear();
        self.append_method_call(req, FLAG_NO_REPLY_EXPECTED);
        let _ = self.stream.write_all(&self.tx_buf);
    }

    pub fn call<F: FnMut(&DBusMsg)>(
        &mut self,
        req: &MethodCall<'_>,
        on_other: &mut F,
    ) -> Option<DBusMsg> {
        self.tx_buf.clear();
        let serial = self.append_method_call(req, 0);
        self.stream.write_all(&self.tx_buf).ok()?;
        self.wait_for_reply(serial, on_other)
    }

    pub fn send_empty_reply(&mut self, to_serial: u32, dest: &str) {
        self.hdr_buf.clear();
        push_hdr_u32(&mut self.hdr_buf, HDR_REPLY_SERIAL, to_serial);
        push_hdr_str(&mut self.hdr_buf, HDR_DESTINATION, "s", dest);
        self.tx_buf.clear();
        let _ = self.append_msg(MSG_METHOD_RETURN, FLAG_NO_REPLY_EXPECTED, &[]);
        let _ = self.stream.write_all(&self.tx_buf);
    }

    fn wait_for_reply<F: FnMut(&DBusMsg)>(
        &mut self,
        serial: u32,
        on_other: &mut F,
    ) -> Option<DBusMsg> {
        for _ in 0..=MAX_NON_REPLY_MSGS {
            let msg = self.recv_msg()?;
            if (msg.mtype == MSG_METHOD_RETURN || msg.mtype == MSG_ERROR)
                && msg.reply_serial == Some(serial)
            {
                return Some(msg);
            }
            on_other(&msg);
        }
        None
    }

    fn append_method_call(&mut self, req: &MethodCall<'_>, flags: u8) -> u32 {
        self.hdr_buf.clear();
        push_hdr_str(&mut self.hdr_buf, HDR_PATH, "o", req.path);
        push_hdr_str(&mut self.hdr_buf, HDR_INTERFACE, "s", req.iface);
        push_hdr_str(&mut self.hdr_buf, HDR_MEMBER, "s", req.member);
        push_hdr_str(&mut self.hdr_buf, HDR_DESTINATION, "s", req.dest);
        if !req.sig.is_empty() {
            push_hdr_sig(&mut self.hdr_buf, HDR_SIGNATURE, req.sig);
        }
        self.append_msg(MSG_METHOD_CALL, flags, req.body)
    }

    fn append_msg(&mut self, mtype: u8, flags: u8, body: &[u8]) -> u32 {
        self.serial = self.serial.wrapping_add(1);
        let serial = self.serial;
        let start = self.tx_buf.len();

        self.tx_buf.extend_from_slice(&[b'l', mtype, flags, 1]);
        self.tx_buf
            .extend_from_slice(&(body.len() as u32).to_le_bytes());
        self.tx_buf.extend_from_slice(&serial.to_le_bytes());
        self.tx_buf
            .extend_from_slice(&(self.hdr_buf.len() as u32).to_le_bytes());
        self.tx_buf.extend_from_slice(&self.hdr_buf);
        let rem = (self.tx_buf.len() - start) & 7;
        if rem != 0 {
            self.tx_buf.resize(self.tx_buf.len() + (8 - rem), 0);
        }
        self.tx_buf.extend_from_slice(body);
        serial
    }

    fn read_crlf_line(&mut self) -> Option<usize> {
        let mut scan = self.rx_pos;
        loop {
            if self.rx_buf.len() > scan + 1 {
                for i in scan..self.rx_buf.len() - 1 {
                    if self.rx_buf[i] == b'\r' && self.rx_buf[i + 1] == b'\n' {
                        return Some(i + 2);
                    }
                }
                scan = self.rx_buf.len() - 1;
            }
            if self.rx_buf.len() - self.rx_pos > MAX_SASL_LINE {
                return None;
            }
            self.fill_rx()?;
        }
    }

    fn ensure_rx(&mut self, needed: usize) -> Option<()> {
        while self.rx_buf.len() - self.rx_pos < needed {
            self.fill_rx()?;
        }
        Some(())
    }

    fn fill_rx(&mut self) -> Option<()> {
        if self.rx_pos > 0 {
            if self.rx_pos == self.rx_buf.len() {
                self.rx_buf.clear();
                self.rx_pos = 0;
            } else if self.rx_pos >= RX_CHUNK / 2 {
                self.rx_buf.drain(..self.rx_pos);
                self.rx_pos = 0;
            }
        }
        let old_len = self.rx_buf.len();
        self.rx_buf.resize(old_len + RX_CHUNK, 0);
        match self.stream.read(&mut self.rx_buf[old_len..]) {
            Ok(0) | Err(_) => {
                self.rx_buf.truncate(old_len);
                None
            }
            Ok(n) => {
                self.rx_buf.truncate(old_len + n);
                Some(())
            }
        }
    }

    fn consume_rx(&mut self, n: usize) {
        self.rx_pos += n;
        if self.rx_pos == self.rx_buf.len() {
            self.rx_buf.clear();
            self.rx_pos = 0;
        }
    }

    pub fn recv_msg(&mut self) -> Option<DBusMsg> {
        self.ensure_rx(16)?;
        let base = self.rx_pos;
        let endian = self.rx_buf[base];
        if endian != b'l' && endian != b'B' {
            return None;
        }
        let mtype = self.rx_buf[base + 1];
        let flags = self.rx_buf[base + 2];
        let body_len = read_u32(endian, &self.rx_buf[base + 4..base + 8]) as usize;
        let serial = read_u32(endian, &self.rx_buf[base + 8..base + 12]);
        let arr_len = read_u32(endian, &self.rx_buf[base + 12..base + 16]) as usize;

        if arr_len > MAX_PAYLOAD || body_len > MAX_PAYLOAD {
            return None;
        }
        let arr_padded = (arr_len + 7) & !7;
        let total = 16 + arr_padded + body_len;
        self.ensure_rx(total)?;

        let base = self.rx_pos;
        let hdr_start = base + 16;
        let body_start = hdr_start + arr_padded;
        let (member, reply_serial, sender) =
            parse_header_fields(endian, &self.rx_buf[hdr_start..hdr_start + arr_len]);
        let body = if body_len == 0 {
            Vec::new()
        } else {
            self.rx_buf[body_start..body_start + body_len].to_vec()
        };
        self.consume_rx(total);

        Some(DBusMsg {
            mtype,
            flags,
            endian,
            serial,
            member,
            reply_serial,
            sender,
            body,
        })
    }
}

pub fn query_portal_theme_oneshot() -> PortalTheme {
    DBusConn::connect().map_or(PortalTheme::Unavailable, |mut conn| {
        conn.query_portal_theme()
    })
}

pub fn enc_str(buf: &mut Vec<u8>, s: &str) {
    align_pad(buf, 4);
    buf.extend_from_slice(&(s.len() as u32).to_le_bytes());
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn write_uid_hex(out: &mut Vec<u8>, mut uid: u32) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut digits = [0u8; 10];
    let mut len = 0;
    loop {
        digits[len] = b'0' + (uid % 10) as u8;
        len += 1;
        uid /= 10;
        if uid == 0 {
            break;
        }
    }
    for &b in digits[..len].iter().rev() {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 0x0f) as usize]);
    }
}

fn parse_header_fields(endian: u8, hdr: &[u8]) -> (Option<String>, Option<u32>, Option<String>) {
    let mut pos = 0usize;
    let mut member = None;
    let mut reply_serial = None;
    let mut sender = None;

    while pos < hdr.len() {
        pos = (pos + 7) & !7;
        if pos + 2 > hdr.len() {
            break;
        }
        let code = hdr[pos];
        let sig_len = hdr[pos + 1] as usize;
        pos += 2;
        if pos + sig_len + 1 > hdr.len() {
            break;
        }
        let sig = &hdr[pos..pos + sig_len];
        pos += sig_len + 1;

        match sig {
            b"s" | b"o" => {
                pos = (pos + 3) & !3;
                if pos + 4 > hdr.len() {
                    break;
                }
                let len = read_u32(endian, &hdr[pos..pos + 4]) as usize;
                pos += 4;
                if pos + len + 1 > hdr.len() {
                    break;
                }
                if code == HDR_MEMBER {
                    member = Some(String::from_utf8_lossy(&hdr[pos..pos + len]).into_owned());
                } else if code == HDR_SENDER {
                    sender = Some(String::from_utf8_lossy(&hdr[pos..pos + len]).into_owned());
                }
                pos += len + 1;
            }
            b"u" | b"i" | b"b" | b"h" => {
                pos = (pos + 3) & !3;
                if pos + 4 > hdr.len() {
                    break;
                }
                if code == HDR_REPLY_SERIAL {
                    reply_serial = Some(read_u32(endian, &hdr[pos..pos + 4]));
                }
                pos += 4;
            }
            b"g" => {
                if pos >= hdr.len() {
                    break;
                }
                pos += 2 + hdr[pos] as usize;
            }
            b"y" => pos += 1,
            b"n" | b"q" => pos = ((pos + 1) & !1) + 2,
            b"x" | b"t" | b"d" => pos = ((pos + 7) & !7) + 8,
            _ => break,
        }
    }

    (member, reply_serial, sender)
}

fn parse_unix_bus_address(addr: &str) -> Option<PathBuf> {
    for entry in addr.split(';') {
        if let Some(rest) = entry.strip_prefix("unix:") {
            for kv in rest.split(',') {
                if let Some(path) = kv.strip_prefix("path=")
                    && !path.is_empty()
                {
                    return Some(PathBuf::from(decode_percent(path)));
                }
            }
        }
    }
    None
}

fn session_bus_path() -> Option<PathBuf> {
    if let Ok(addr) = env::var("DBUS_SESSION_BUS_ADDRESS")
        && let Some(path) = parse_unix_bus_address(&addr)
    {
        return Some(path);
    }
    if let Ok(rt) = env::var("XDG_RUNTIME_DIR") {
        let p = PathBuf::from(rt).join("bus");
        if p.exists() {
            return Some(p);
        }
    }
    None
}

fn decode_percent(input: &str) -> String {
    if !input.as_bytes().contains(&b'%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn align_pad(buf: &mut Vec<u8>, align: usize) {
    let rem = buf.len() & (align - 1);
    if rem != 0 {
        buf.resize(buf.len() + (align - rem), 0);
    }
}

fn enc_sig(buf: &mut Vec<u8>, s: &str) {
    buf.push(s.len() as u8);
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn push_hdr_str(arr: &mut Vec<u8>, code: u8, sig: &str, val: &str) {
    align_pad(arr, 8);
    arr.push(code);
    enc_sig(arr, sig);
    enc_str(arr, val);
}

fn push_hdr_u32(arr: &mut Vec<u8>, code: u8, val: u32) {
    align_pad(arr, 8);
    arr.push(code);
    enc_sig(arr, "u");
    align_pad(arr, 4);
    arr.extend_from_slice(&val.to_le_bytes());
}

fn push_hdr_sig(arr: &mut Vec<u8>, code: u8, val: &str) {
    align_pad(arr, 8);
    arr.push(code);
    enc_sig(arr, "g");
    enc_sig(arr, val);
}

fn read_u32(endian: u8, bytes: &[u8]) -> u32 {
    let arr = [bytes[0], bytes[1], bytes[2], bytes[3]];
    if endian == b'B' {
        u32::from_be_bytes(arr)
    } else {
        u32::from_le_bytes(arr)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decode_percent() {
        assert_eq!(decode_percent("/run/user/1000/bus"), "/run/user/1000/bus");
        assert_eq!(decode_percent("/tmp/a%20b%2Fc"), "/tmp/a b/c");
    }

    #[test]
    fn test_parse_unix_bus_address() {
        assert_eq!(
            parse_unix_bus_address("unix:path=/run/user/1000/bus"),
            Some(PathBuf::from("/run/user/1000/bus"))
        );
        assert_eq!(
            parse_unix_bus_address("tcp:host=127.0.0.1;unix:guid=abc,path=/tmp/my%20bus"),
            Some(PathBuf::from("/tmp/my bus"))
        );
        assert_eq!(parse_unix_bus_address("unix:abstract=/tmp/foo"), None);
    }

    #[test]
    fn test_write_uid_hex() {
        let mut buf = Vec::new();
        write_uid_hex(&mut buf, 1000);
        assert_eq!(&buf, b"31303030");
        buf.clear();
        write_uid_hex(&mut buf, 0);
        assert_eq!(&buf, b"30");
    }

    #[test]
    fn test_dbus_str_encoding_alignment() {
        let mut buf = Vec::new();
        enc_str(&mut buf, "ab");
        assert_eq!(buf.len(), 7);
        enc_str(&mut buf, "c");
        assert_eq!(buf.len(), 14);
        assert_eq!(buf[7], 0);
        assert_eq!(read_u32(b'l', &buf[8..12]), 1);
        assert_eq!(buf[12], b'c');
        assert_eq!(buf[13], 0);
    }

    #[test]
    fn test_body_variant_u32() {
        let make_msg = |endian: u8, body: Vec<u8>| DBusMsg {
            mtype: MSG_METHOD_RETURN,
            flags: 0,
            endian,
            serial: 1,
            member: None,
            reply_serial: Some(1),
            sender: None,
            body,
        };

        let nested_le = make_msg(b'l', vec![1, b'v', 0, 1, b'u', 0, 0, 0, 1, 0, 0, 0]);
        assert_eq!(nested_le.body_variant_u32(), Some(1));

        let single_be = make_msg(b'B', vec![1, b'u', 0, 0, 0, 0, 0, 2]);
        assert_eq!(single_be.body_variant_u32(), Some(2));

        let wrong_sig = make_msg(b'l', vec![1, b's', 0, 0, 1, 0, 0, 0, b'a', 0]);
        assert_eq!(wrong_sig.body_variant_u32(), None);

        let truncated = make_msg(b'l', vec![1, b'v', 0, 1, b'u', 0, 0, 0, 1]);
        assert_eq!(truncated.body_variant_u32(), None);
        assert_eq!(make_msg(b'l', vec![]).body_variant_u32(), None);
    }

    #[test]
    fn test_portal_theme_live_roundtrip() {
        if let Some(mut conn) = DBusConn::connect() {
            let _ = conn.query_portal_theme();
        }
    }
}
