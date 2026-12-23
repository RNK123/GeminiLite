use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use crate::dbus::{DBusConn, DBusMsg, MSG_METHOD_CALL, PortalTheme, enc_str};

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
    if let Ok(dir) = env::var("XDG_RUNTIME_DIR")
        && !dir.is_empty()
    {
        let p = PathBuf::from(&dir);
        if p.is_dir() {
            return p;
        }
    }
    PathBuf::from("/tmp")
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
const DONE_WAIT_MAX_READS: usize = 6;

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
    let mut unload_body = Vec::with_capacity(plugin.len() + 8);
    enc_str(&mut unload_body, plugin);
    let _ = conn.call_simple(
        KWIN_DEST,
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "unloadScript",
        "s",
        &unload_body,
    );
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

fn execute_script_dbus(conn: &mut DBusConn, plugin: &str, js: &str) -> Option<bool> {
    let guard = TempFileGuard(runtime_dir().join(format!("{plugin}.js")));
    fs::write(&guard.0, js).ok()?;

    let script_path_str = guard.0.to_str()?;
    let mut load_body = Vec::with_capacity(script_path_str.len() + plugin.len() + 16);
    enc_str(&mut load_body, script_path_str);
    enc_str(&mut load_body, plugin);

    let script_id = match load_script_id(conn, &load_body, plugin)? {
        Ok(id) => id,
        Err(()) => return Some(false),
    };

    let script_obj = format!("/Scripting/Script{script_id}");
    let mut found: Option<bool> = None;
    let mut pending_reply: Option<(u32, String)> = None;

    let run_res = conn.call(
        KWIN_DEST,
        &script_obj,
        SCRIPT_IFACE,
        "run",
        "",
        &[],
        &mut |msg| {
            if let Some((val, reply_to)) = parse_done_callback(msg) {
                found = Some(val);
                pending_reply = reply_to;
            }
        },
    );

    if let Some((ser, dest)) = pending_reply.take() {
        conn.send_empty_reply(ser, &dest);
    }

    let run_errored = matches!(run_res, Some(ref r) if r.is_error());
    if matches!(run_res, Some(ref r) if r.is_reply()) && found.is_none() {
        let deadline = std::time::Instant::now() + DONE_WAIT_DEADLINE;
        for _ in 0..DONE_WAIT_MAX_READS {
            let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                break;
            };
            conn.set_read_timeout(remaining.min(DONE_WAIT_TIMEOUT));
            let Some(msg) = conn.recv_msg() else {
                break;
            };
            if let Some((val, reply_to)) = parse_done_callback(&msg) {
                found = Some(val);
                if let Some((ser, dest)) = reply_to {
                    conn.send_empty_reply(ser, &dest);
                }
                break;
            }
        }
    }

    // Fire-and-forget unloadScript: avoids a full D-Bus round-trip on the exit path.
    let mut unload_body = Vec::with_capacity(plugin.len() + 8);
    enc_str(&mut unload_body, plugin);
    conn.call_no_reply(
        KWIN_DEST,
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "unloadScript",
        "s",
        &unload_body,
    );

    if run_errored {
        return Some(false);
    }
    found
}

fn run_action_dbus(action: Action, query_portal_on_miss: bool) -> Option<ActionOutcome> {
    let mut conn = DBusConn::connect()?;
    let plugin = format!("gemini_lite_{}", std::process::id());
    let js = build_action_js(action, conn.unique_name());
    let handled = execute_script_dbus(&mut conn, &plugin, &js)?;
    let portal_theme = (!handled && query_portal_on_miss).then(|| conn.query_portal_theme());
    Some(ActionOutcome {
        handled,
        portal_theme,
    })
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
        let mut owner_body = Vec::with_capacity(KWIN_DEST.len() + 8);
        enc_str(&mut owner_body, KWIN_DEST);
        let has_kwin = conn
            .call_simple(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "NameHasOwner",
                "s",
                &owner_body,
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
        assert_eq!(execute_script_dbus(&mut conn, &plugin, &js), Some(true));
    }
}
