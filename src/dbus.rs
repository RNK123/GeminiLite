use std::borrow::Cow;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::{SocketAddr, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

pub const MSG_METHOD_CALL: u8 = 1;
const MSG_METHOD_RETURN: u8 = 2;
const MSG_ERROR: u8 = 3;

const FLAG_NO_REPLY_EXPECTED: u8 = 0x01;

const HDR_PATH: u8 = 1;
const HDR_INTERFACE: u8 = 2;
const HDR_MEMBER: u8 = 3;
const HDR_REPLY_SERIAL: u8 = 5;
const HDR_DESTINATION: u8 = 6;
const HDR_SENDER: u8 = 7;
const HDR_SIGNATURE: u8 = 8;

const DEFAULT_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_BODY_LEN: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalTheme {
    Dark,
    Light,
    Unavailable,
}

#[derive(Debug)]
pub struct DBusMsg {
    pub mtype: u8,
    pub flags: u8,
    pub serial: u32,
    pub reply_serial: Option<u32>,
    pub member: Option<String>,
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

    pub fn body_bool(&self) -> Option<bool> {
        if self.body.len() < 4 {
            return None;
        }
        let v = u32::from_ne_bytes(self.body[0..4].try_into().ok()?);
        Some(v != 0)
    }

    pub fn body_i32(&self) -> Option<i32> {
        if self.body.len() < 4 {
            return None;
        }
        Some(i32::from_ne_bytes(self.body[0..4].try_into().ok()?))
    }

    fn body_str(&self) -> Option<String> {
        let (s, _) = dec_str(&self.body, 0)?;
        Some(s.to_owned())
    }

    fn body_portal_color_scheme(&self) -> Option<u32> {
        // Handles both ReadOne -> v(u) and Read -> v(v(u)).
        let mut pos = 0usize;
        for _ in 0..3 {
            let sig_len = *self.body.get(pos)? as usize;
            let sig_start = pos + 1;
            let sig_end = sig_start.checked_add(sig_len)?;
            let sig = self.body.get(sig_start..sig_end)?;
            if *self.body.get(sig_end)? != 0 {
                return None;
            }
            pos = sig_end + 1;
            match sig {
                b"v" => continue,
                b"u" => {
                    pos = align_up(pos, 4);
                    let bytes: [u8; 4] = self.body.get(pos..pos + 4)?.try_into().ok()?;
                    return Some(u32::from_ne_bytes(bytes));
                }
                _ => return None,
            }
        }
        None
    }
}

pub struct DBusConn {
    reader: BufReader<UnixStream>,
    next_serial: u32,
    unique_name: String,
    fields_buf: Vec<u8>,
}

#[inline]
fn align_up(n: usize, align: usize) -> usize {
    (n + (align - 1)) & !(align - 1)
}

#[inline]
fn pad_to(buf: &mut Vec<u8>, align: usize) {
    let target = align_up(buf.len(), align);
    buf.resize(target, 0);
}

pub fn enc_str(buf: &mut Vec<u8>, s: &str) {
    pad_to(buf, 4);
    let len = s.len() as u32;
    buf.extend_from_slice(&len.to_ne_bytes());
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn enc_sig(buf: &mut Vec<u8>, sig: &str) {
    buf.push(sig.len() as u8);
    buf.extend_from_slice(sig.as_bytes());
    buf.push(0);
}

fn enc_hdr_str(fields: &mut Vec<u8>, code: u8, type_sig: &str, val: &str) {
    pad_to(fields, 8);
    fields.push(code);
    enc_sig(fields, type_sig);
    enc_str(fields, val);
}

fn enc_hdr_sig(fields: &mut Vec<u8>, code: u8, val: &str) {
    pad_to(fields, 8);
    fields.push(code);
    enc_sig(fields, "g");
    enc_sig(fields, val);
}

fn enc_hdr_u32(fields: &mut Vec<u8>, code: u8, val: u32) {
    pad_to(fields, 8);
    fields.push(code);
    enc_sig(fields, "u");
    pad_to(fields, 4);
    fields.extend_from_slice(&val.to_ne_bytes());
}

fn dec_str(buf: &[u8], offset: usize) -> Option<(&str, usize)> {
    let p = align_up(offset, 4);
    let len = u32::from_ne_bytes(buf.get(p..p + 4)?.try_into().ok()?) as usize;
    let s_start = p + 4;
    let s_end = s_start.checked_add(len)?;
    let s = std::str::from_utf8(buf.get(s_start..s_end)?).ok()?;
    if *buf.get(s_end)? != 0 {
        return None;
    }
    Some((s, s_end + 1))
}

fn dec_sig(buf: &[u8], offset: usize) -> Option<(&[u8], usize)> {
    let len = *buf.get(offset)? as usize;
    let start = offset + 1;
    let end = start.checked_add(len)?;
    let sig = buf.get(start..end)?;
    if *buf.get(end)? != 0 {
        return None;
    }
    Some((sig, end + 1))
}

#[cfg(target_endian = "little")]
const ENDIAN_BYTE: u8 = b'l';
#[cfg(target_endian = "big")]
const ENDIAN_BYTE: u8 = b'B';

fn start_message(
    mtype: u8,
    flags: u8,
    serial: u32,
    body_len: usize,
    fields_cap: usize,
) -> Vec<u8> {
    let mut msg = Vec::with_capacity(16 + fields_cap + body_len);
    msg.push(ENDIAN_BYTE);
    msg.push(mtype);
    msg.push(flags);
    msg.push(1); // D-Bus protocol major version
    msg.extend_from_slice(&(body_len as u32).to_ne_bytes());
    msg.extend_from_slice(&serial.to_ne_bytes());
    msg.extend_from_slice(&0u32.to_ne_bytes()); // fields_len placeholder
    msg
}

fn finish_message(mut msg: Vec<u8>, body: &[u8]) -> Vec<u8> {
    let fields_len = (msg.len() - 16) as u32;
    msg[12..16].copy_from_slice(&fields_len.to_ne_bytes());
    pad_to(&mut msg, 8);
    msg.extend_from_slice(body);
    msg
}

#[allow(clippy::too_many_arguments)]
fn build_method_call(
    serial: u32,
    flags: u8,
    dest: &str,
    path: &str,
    iface: &str,
    member: &str,
    sig: &str,
    body: &[u8],
) -> Vec<u8> {
    let fields_cap = dest.len() + path.len() + iface.len() + member.len() + 64;
    let mut msg = start_message(MSG_METHOD_CALL, flags, serial, body.len(), fields_cap);
    enc_hdr_str(&mut msg, HDR_PATH, "o", path);
    if !iface.is_empty() {
        enc_hdr_str(&mut msg, HDR_INTERFACE, "s", iface);
    }
    enc_hdr_str(&mut msg, HDR_MEMBER, "s", member);
    enc_hdr_str(&mut msg, HDR_DESTINATION, "s", dest);
    if !sig.is_empty() {
        enc_hdr_sig(&mut msg, HDR_SIGNATURE, sig);
    }
    finish_message(msg, body)
}

fn decode_percent(input: &str) -> Cow<'_, str> {
    if !input.as_bytes().contains(&b'%') {
        return Cow::Borrowed(input);
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    Cow::Owned(String::from_utf8_lossy(&out).into_owned())
}

pub fn runtime_dir() -> Option<PathBuf> {
    env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
}

fn connect_session_socket() -> Option<UnixStream> {
    if let Ok(addr_env) = env::var("DBUS_SESSION_BUS_ADDRESS") {
        for entry in addr_env.split(';') {
            let Some(rest) = entry.strip_prefix("unix:") else {
                continue;
            };
            for kv in rest.split(',') {
                if let Some(p) = kv.strip_prefix("path=") {
                    let decoded = decode_percent(p);
                    if let Ok(stream) = UnixStream::connect(&*decoded) {
                        return Some(stream);
                    }
                } else if let Some(a) = kv.strip_prefix("abstract=") {
                    let decoded = decode_percent(a);
                    if let Ok(addr) = SocketAddr::from_abstract_name(decoded.as_bytes())
                        && let Ok(stream) = UnixStream::connect_addr(&addr)
                    {
                        return Some(stream);
                    }
                }
            }
        }
    }

    if let Some(dir) = runtime_dir() {
        let sock = dir.join("bus");
        if let Ok(stream) = UnixStream::connect(&sock) {
            return Some(stream);
        }
    }
    None
}

fn current_uid_hex() -> Option<String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let uid = fs::metadata("/proc/self").ok()?.uid();
    let uid_str = uid.to_string();
    let mut hex = String::with_capacity(uid_str.len() * 2);
    for b in uid_str.bytes() {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    Some(hex)
}

impl DBusConn {
    fn connect_on_stream(mut stream: UnixStream, uid_hex: &str, extra: &[u8], timeout: Duration) -> Option<Self> {
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let hello = build_method_call(1, 0, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello", "", &[]);
        // Pipeline NUL + SASL AUTH EXTERNAL + BEGIN + Hello (+ optional pipelined call) in one write.
        let auth_hdr = format!("\0AUTH EXTERNAL {uid_hex}\r\nBEGIN\r\n");
        let mut init_buf = Vec::with_capacity(auth_hdr.len() + hello.len() + extra.len());
        init_buf.extend_from_slice(auth_hdr.as_bytes());
        init_buf.extend_from_slice(&hello);
        init_buf.extend_from_slice(extra);
        stream.write_all(&init_buf).ok()?;
        let mut reader = BufReader::with_capacity(4096, stream);
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        if !line.starts_with("OK ") { return None; }
        Some(Self { reader, next_serial: 2, unique_name: String::new(), fields_buf: Vec::new() })
    }

    pub fn connect() -> Option<Self> {
        let mut conn = Self::connect_on_stream(connect_session_socket()?, &current_uid_hex()?, &[], DEFAULT_TIMEOUT)?;
        for _ in 0..8 {
            let msg = conn.recv_msg()?;
            if msg.reply_serial == Some(1) && msg.is_reply() {
                conn.unique_name = msg.body_str()?;
                return Some(conn);
            }
        }
        None
    }

    pub fn unique_name(&self) -> &str {
        &self.unique_name
    }

    pub fn set_read_timeout(&mut self, timeout: Duration) {
        let _ = self.reader.get_ref().set_read_timeout(Some(timeout));
    }

    fn alloc_serial(&mut self) -> u32 {
        let s = self.next_serial;
        self.next_serial = self.next_serial.wrapping_add(1).max(1);
        s
    }

    fn write_all(&mut self, bytes: &[u8]) -> Option<()> {
        self.reader.get_mut().write_all(bytes).ok()
    }

    pub fn recv_msg(&mut self) -> Option<DBusMsg> {
        let mut fixed = [0u8; 16];
        self.reader.read_exact(&mut fixed).ok()?;
        if fixed[0] != ENDIAN_BYTE {
            return None;
        }
        let mtype = fixed[1];
        let flags = fixed[2];
        let body_len = u32::from_ne_bytes(fixed[4..8].try_into().ok()?) as usize;
        let serial = u32::from_ne_bytes(fixed[8..12].try_into().ok()?);
        let fields_len = u32::from_ne_bytes(fixed[12..16].try_into().ok()?) as usize;
        if body_len > MAX_BODY_LEN || fields_len > MAX_BODY_LEN {
            return None;
        }

        let fields_padded = align_up(fields_len, 8);
        self.fields_buf.clear();
        if fields_padded > 0 {
            self.fields_buf.resize(fields_padded, 0);
            self.reader.read_exact(&mut self.fields_buf).ok()?;
        }

        let mut body = Vec::new();
        if body_len > 0 {
            body.resize(body_len, 0);
            self.reader.read_exact(&mut body).ok()?;
        }

        let mut reply_serial = None;
        let mut member = None;
        let mut sender = None;

        let fields_buf = &self.fields_buf;
        let mut pos = 0usize;
        while pos < fields_len {
            pos = align_up(pos, 8);
            if pos >= fields_len {
                break;
            }
            let code = fields_buf[pos];
            pos += 1;
            let (sig, after_sig) = dec_sig(fields_buf, pos)?;
            pos = after_sig;
            match sig {
                b"s" | b"o" => {
                    let (val, next) = dec_str(fields_buf, pos)?;
                    pos = next;
                    match code {
                        HDR_MEMBER => member = Some(val.to_owned()),
                        HDR_SENDER => sender = Some(val.to_owned()),
                        _ => {}
                    }
                }
                b"g" => {
                    let (_, next) = dec_sig(fields_buf, pos)?;
                    pos = next;
                }
                b"u" => {
                    pos = align_up(pos, 4);
                    let val = u32::from_ne_bytes(fields_buf.get(pos..pos + 4)?.try_into().ok()?);
                    pos += 4;
                    if code == HDR_REPLY_SERIAL {
                        reply_serial = Some(val);
                    }
                }
                b"y" => {
                    fields_buf.get(pos)?;
                    pos += 1;
                }
                b"n" | b"q" => {
                    pos = align_up(pos, 2);
                    fields_buf.get(pos..pos + 2)?;
                    pos += 2;
                }
                b"b" | b"i" | b"h" => {
                    pos = align_up(pos, 4);
                    fields_buf.get(pos..pos + 4)?;
                    pos += 4;
                }
                b"x" | b"t" | b"d" => {
                    pos = align_up(pos, 8);
                    fields_buf.get(pos..pos + 8)?;
                    pos += 8;
                }
                _ => break,
            }
        }

        Some(DBusMsg {
            mtype,
            flags,
            serial,
            reply_serial,
            member,
            sender,
            body,
        })
    }

    pub fn send_empty_reply(&mut self, reply_serial: u32, dest: &str) {
        let serial = self.alloc_serial();
        let mut msg = start_message(
            MSG_METHOD_RETURN,
            FLAG_NO_REPLY_EXPECTED,
            serial,
            0,
            dest.len() + 32,
        );
        enc_hdr_u32(&mut msg, HDR_REPLY_SERIAL, reply_serial);
        enc_hdr_str(&mut msg, HDR_DESTINATION, "s", dest);
        let msg = finish_message(msg, &[]);
        let _ = self.write_all(&msg);
    }

    pub fn send_call(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        sig: &str,
        body: &[u8],
    ) -> Option<u32> {
        let serial = self.alloc_serial();
        let msg = build_method_call(serial, 0, dest, path, iface, member, sig, body);
        self.write_all(&msg)?;
        Some(serial)
    }

    pub fn call_no_reply(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        sig: &str,
        body: &[u8],
    ) {
        let serial = self.alloc_serial();
        let msg = build_method_call(
            serial,
            FLAG_NO_REPLY_EXPECTED,
            dest,
            path,
            iface,
            member,
            sig,
            body,
        );
        let _ = self.write_all(&msg);
    }

    pub fn call_no_reply_str_arg(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        arg: &str,
    ) {
        let mut body = Vec::with_capacity(arg.len() + 8);
        enc_str(&mut body, arg);
        self.call_no_reply(dest, path, iface, member, "s", &body);
    }

    pub fn call_str_arg(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        arg: &str,
    ) -> Option<DBusMsg> {
        let mut body = Vec::with_capacity(arg.len() + 8);
        enc_str(&mut body, arg);
        self.call_simple(dest, path, iface, member, "s", &body)
    }

    pub fn call_simple(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        sig: &str,
        body: &[u8],
    ) -> Option<DBusMsg> {
        self.call(dest, path, iface, member, sig, body, &mut |_| {})
    }

    #[allow(clippy::too_many_arguments)]
    pub fn call<F: FnMut(&DBusMsg)>(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        sig: &str,
        body: &[u8],
        on_other: &mut F,
    ) -> Option<DBusMsg> {
        let serial = self.send_call(dest, path, iface, member, sig, body)?;

        for _ in 0..64 {
            let incoming = self.recv_msg()?;
            if incoming.reply_serial == Some(serial) {
                return Some(incoming);
            }
            on_other(&incoming);
        }
        None
    }

    fn query_portal_read(&mut self, method: &str, body: &[u8]) -> Option<DBusMsg> {
        self.call_simple("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Settings", method, "ss", body)
            .filter(|m| m.is_reply())
    }

    pub fn send_portal_read_one(&mut self) -> Option<u32> {
        let body = portal_color_scheme_body();
        self.send_call(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.Settings",
            "ReadOne",
            "ss",
            &body,
        )
    }

    pub fn query_portal_read_fallback(&mut self) -> PortalTheme {
        let body = portal_color_scheme_body();
        decode_portal_theme_msg(self.query_portal_read("Read", &body))
    }

    pub fn query_portal_theme(&mut self) -> PortalTheme {
        let body = portal_color_scheme_body();
        let reply = self.query_portal_read("ReadOne", &body).or_else(|| self.query_portal_read("Read", &body));
        decode_portal_theme_msg(reply)
    }
}

fn portal_color_scheme_body() -> Vec<u8> {
    let mut body = Vec::with_capacity(64);
    enc_str(&mut body, "org.freedesktop.appearance");
    enc_str(&mut body, "color-scheme");
    body
}

pub fn decode_portal_theme_msg(reply: Option<DBusMsg>) -> PortalTheme {
    match reply.and_then(|m| m.body_portal_color_scheme()) {
        Some(1) => PortalTheme::Dark,
        Some(2) => PortalTheme::Light,
        _ => PortalTheme::Unavailable,
    }
}

fn query_portal_theme_on_stream(stream: UnixStream, uid_hex: &str) -> PortalTheme {
    let body = portal_color_scheme_body();
    let read_one = build_method_call(2, 0, "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Settings", "ReadOne", "ss", &body);
    let Some(mut conn) = DBusConn::connect_on_stream(stream, uid_hex, &read_one, Duration::from_millis(150)) else {
        return PortalTheme::Unavailable;
    };
    conn.next_serial = 3;
    let (mut got_hello, mut read_one_msg) = (false, None);
    for _ in 0..16 {
        let Some(msg) = conn.recv_msg() else { break; };
        if msg.reply_serial == Some(1) && msg.is_reply() {
            conn.unique_name = msg.body_str().unwrap_or_default();
            got_hello = true;
        } else if msg.reply_serial == Some(2) {
            read_one_msg = Some(msg);
            break;
        }
    }
    let reply = match read_one_msg {
        Some(m) if m.is_reply() => Some(m),
        Some(_) if got_hello => conn.query_portal_read("Read", &body),
        _ => None,
    };
    decode_portal_theme_msg(reply)
}

pub fn query_portal_theme_oneshot() -> PortalTheme {
    let (Some(stream), Some(uid_hex)) = (connect_session_socket(), current_uid_hex()) else {
        return PortalTheme::Unavailable;
    };
    query_portal_theme_on_stream(stream, &uid_hex)
}

#[cfg(test)]
#[path = "dbus_tests.rs"]
mod tests;
