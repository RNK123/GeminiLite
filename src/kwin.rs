use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::dbus::{self, DBusConn, DBusMsg, MSG_METHOD_CALL, PortalTheme, enc_str};

const KWIN_DEST: &str = "org.kde.KWin";
const SCRIPTING_PATH: &str = "/Scripting";
const SCRIPTING_IFACE: &str = "org.kde.kwin.Scripting";
const SCRIPT_IFACE: &str = "org.kde.kwin.Script";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Focus,
    Toggle,
    Close,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Self::Focus => "focus",
            Self::Toggle => "toggle",
            Self::Close => "close",
        }
    }
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ActionOutcome {
    pub handled: bool,
    pub portal_theme: Option<PortalTheme>,
}

pub fn run_action(action: Action, query_portal_on_miss: bool) -> ActionOutcome {
    run_action_dbus(action, query_portal_on_miss).unwrap_or(ActionOutcome {
        handled: false,
        portal_theme: None,
    })
}

fn runtime_dir() -> PathBuf {
    dbus::runtime_dir()
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn build_action_js(action: Action, unique_name: &str) -> String {
    format!(
        r#"(function(){{var wins=workspace.windowList(),target=null;for(var i=0;i<wins.length;i++){{var w=wins[i],df=w.desktopFileName;if(df&&df.toLowerCase()==="gemini-lite"){{target=w;break;}}var rc=w.resourceClass;if(rc){{var rcl=rc.toLowerCase();if(rcl==="gemini-lite"||rcl.indexOf("gemini.google.com")!==-1){{target=w;break;}}}}var rn=w.resourceName;if(rn){{var rnl=rn.toLowerCase();if(rnl==="gemini-lite"||rnl.indexOf("gemini.google.com")!==-1){{target=w;break;}}}}}}var found=false;if(target){{found=true;var action="{}";if(action==="close"){{target.closeWindow();}}else if(action==="toggle"&&workspace.activeWindow===target&&!target.minimized){{target.minimized=true;}}else{{target.minimized=false;workspace.activeWindow=target;}}}}callDBus("{}","/gl","org.gl.R","Done",found);}})();"#,
        action.as_str(),
        unique_name
    )
}

fn parse_done_callback(msg: &DBusMsg) -> Option<(bool, Option<(u32, String)>)> {
    if msg.mtype != MSG_METHOD_CALL || msg.member.as_deref() != Some("Done") {
        return None;
    }
    let found = msg.body_bool()?;
    let reply_to = msg
        .expects_reply()
        .then(|| msg.sender.clone().map(|s| (msg.serial, s)))
        .flatten();
    Some((found, reply_to))
}

const DONE_WAIT_TIMEOUT: Duration = Duration::from_millis(40);
const DONE_WAIT_DEADLINE: Duration = Duration::from_millis(240);
const PORTAL_WAIT_DEADLINE: Duration = Duration::from_millis(150);
const DONE_WAIT_MAX_READS: usize = 64;

fn load_script_id(conn: &mut DBusConn, load_body: &[u8], plugin: &str) -> Option<Result<i32, ()>> {
    let reply = conn.call_simple(
        KWIN_DEST,
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "loadScript",
        "ss",
        load_body,
    )?;
    if reply.is_error() {
        return Some(Err(()));
    }
    if !reply.is_reply() {
        return None;
    }
    let id = reply.body_i32()?;
    if id >= 0 {
        return Some(Ok(id));
    }
    // Stale plugin left behind by PID reuse after a crash: unload and retry once.
    let _ = conn.call_str_arg(KWIN_DEST, SCRIPTING_PATH, SCRIPTING_IFACE, "unloadScript", plugin);
    let retry = conn.call_simple(
        KWIN_DEST,
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "loadScript",
        "ss",
        load_body,
    )?;
    if retry.is_error() {
        return Some(Err(()));
    }
    if !retry.is_reply() {
        return None;
    }
    let retry_id = retry.body_i32()?;
    (retry_id >= 0).then_some(Ok(retry_id))
}

pub(crate) fn execute_script_dbus(
    conn: &mut DBusConn,
    plugin: &str,
    js: &str,
    query_portal_on_miss: bool,
) -> Option<ActionOutcome> {
    let guard = TempFileGuard(runtime_dir().join(format!("{plugin}.js")));
    fs::write(&guard.0, js).ok()?;

    let script_path_str = guard.0.to_str()?;
    let mut load_body = Vec::with_capacity(script_path_str.len() + plugin.len() + 16);
    enc_str(&mut load_body, script_path_str);
    enc_str(&mut load_body, plugin);

    let script_id = match load_script_id(conn, &load_body, plugin)? {
        Ok(id) => id,
        Err(()) => {
            let portal_theme = query_portal_on_miss.then(|| conn.query_portal_theme());
            return Some(ActionOutcome {
                handled: false,
                portal_theme,
            });
        }
    };

    let script_obj = format!("/Scripting/Script{script_id}");
    let run_serial = conn.send_call(KWIN_DEST, &script_obj, SCRIPT_IFACE, "run", "", &[])?;
    // Pipeline portal theme lookup on the same connection before waiting for KWin's Done callback.
    let portal_serial = query_portal_on_miss
        .then(|| conn.send_portal_read_one())
        .flatten();

    let mut run_reply: Option<bool> = None;
    let mut found: Option<bool> = None;
    let mut portal_msg: Option<DBusMsg> = None;

    let deadline = Instant::now() + DONE_WAIT_DEADLINE;
    for _ in 0..DONE_WAIT_MAX_READS {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        conn.set_read_timeout(remaining.min(DONE_WAIT_TIMEOUT));
        let Some(msg) = conn.recv_msg() else {
            break;
        };
        if msg.reply_serial == Some(run_serial) {
            run_reply = Some(msg.is_reply());
            if !msg.is_reply() || found.is_some() {
                break;
            }
        } else if portal_serial.is_some() && msg.reply_serial == portal_serial {
            portal_msg = Some(msg);
        } else if let Some((val, reply_to)) = parse_done_callback(&msg) {
            found = Some(val);
            if let Some((ser, dest)) = reply_to {
                conn.send_empty_reply(ser, &dest);
            }
            if run_reply.is_some() || val {
                break;
            }
        }
    }

    // Fire-and-forget unloadScript: avoids a full D-Bus round-trip on the exit path.
    conn.call_no_reply_str_arg(KWIN_DEST, SCRIPTING_PATH, SCRIPTING_IFACE, "unloadScript", plugin);

    let run_errored = matches!(run_reply, Some(false));
    let handled = if run_errored { false } else { found? };
    let portal_theme = (!handled && query_portal_on_miss).then(|| {
        if portal_msg.is_none()
            && let Some(pser) = portal_serial
        {
            let p_deadline = Instant::now() + PORTAL_WAIT_DEADLINE;
            for _ in 0..16 {
                let Some(rem) = p_deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                conn.set_read_timeout(rem);
                let Some(msg) = conn.recv_msg() else {
                    break;
                };
                if msg.reply_serial == Some(pser) {
                    portal_msg = Some(msg);
                    break;
                }
            }
        }
        match portal_msg {
            Some(m) if m.is_reply() => dbus::decode_portal_theme_msg(Some(m)),
            Some(_) => conn.query_portal_read_fallback(),
            None => PortalTheme::Unavailable,
        }
    });

    Some(ActionOutcome {
        handled,
        portal_theme,
    })
}

fn run_action_dbus(action: Action, query_portal_on_miss: bool) -> Option<ActionOutcome> {
    let mut conn = DBusConn::connect()?;
    let plugin = format!("gemini_lite_{}", std::process::id());
    let js = build_action_js(action, conn.unique_name());
    execute_script_dbus(&mut conn, &plugin, &js, query_portal_on_miss)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_kwin_js_contains_matchers() {
        let js = build_action_js(Action::Toggle, ":1.42");
        assert!(js.contains("gemini.google.com"));
        assert!(js.contains("gemini-lite"));
        assert!(js.contains(r#"var action="toggle";"#));
        assert!(js.contains(r#"callDBus(":1.42","/gl","org.gl.R","Done",found);"#));
    }

    #[test]
    fn test_direct_dbus_noop_script() {
        let Some(mut conn) = DBusConn::connect() else {
            return;
        };
        assert!(conn.unique_name().starts_with(':'));

        // Skip live KWin execution on headless/non-KDE environments where org.kde.KWin is absent.
        let has_kwin = conn
            .call_str_arg(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "NameHasOwner",
                KWIN_DEST,
            )
            .and_then(|msg| msg.body_bool())
            .unwrap_or(false);
        if !has_kwin {
            return;
        }

        let plugin = format!("gemini_lite_ut_{}", std::process::id());
        let js = format!(
            r#"(function(){{callDBus("{}","/gl","org.gl.R","Done",true);}})();"#,
            conn.unique_name()
        );
        assert_eq!(
            execute_script_dbus(&mut conn, &plugin, &js, false),
            Some(ActionOutcome {
                handled: true,
                portal_theme: None,
            })
        );
    }
}
