use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use crate::dbus::{DBusConn, DBusMsg, MSG_METHOD_CALL, MethodCall, PortalTheme, enc_str};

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

pub fn run_action(action: Action) -> bool {
    run_action_with_portal(action, false).handled
}

pub fn run_action_with_portal(action: Action, query_portal_on_miss: bool) -> ActionOutcome {
    run_action_dbus_with_portal(action, query_portal_on_miss).unwrap_or_else(|| ActionOutcome {
        handled: run_action_cli(action),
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

fn build_action_js(action: Action, on_done_js: &str) -> String {
    format!(
        r#"(function(){{var wins=workspace.windowList(),target=null;for(var i=0;i<wins.length;i++){{var w=wins[i],df=w.desktopFileName;if(df&&df.toLowerCase()==="gemini-lite"){{target=w;break;}}var rc=w.resourceClass;if(rc&&rc.toLowerCase().indexOf("gemini.google.com")!==-1){{target=w;break;}}var rn=w.resourceName;if(rn&&rn.toLowerCase().indexOf("gemini.google.com")!==-1){{target=w;break;}}}}var found=false;if(target){{found=true;var action="{}";if(action==="close"){{target.closeWindow();}}else if(action==="toggle"&&workspace.activeWindow===target&&!target.minimized){{target.minimized=true;}}else{{target.minimized=false;workspace.activeWindow=target;}}}}{}}})();"#,
        action.as_str(),
        on_done_js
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

fn execute_script_dbus(conn: &mut DBusConn, plugin: &str, js: &str) -> Option<bool> {
    let script_path = runtime_dir().join(format!("{plugin}.js"));
    let _guard = TempFileGuard(script_path.clone());
    fs::write(&script_path, js).ok()?;

    let script_path_str = script_path.to_str()?;
    let mut load_body = Vec::with_capacity(script_path_str.len() + plugin.len() + 16);
    enc_str(&mut load_body, script_path_str);
    enc_str(&mut load_body, plugin);

    let load_reply = conn.call_simple(&MethodCall {
        dest: KWIN_DEST,
        path: SCRIPTING_PATH,
        iface: SCRIPTING_IFACE,
        member: "loadScript",
        sig: "ss",
        body: &load_body,
    })?;
    if load_reply.is_error() {
        return Some(false);
    }
    if !load_reply.is_reply() {
        return None;
    }
    let script_id = load_reply.body_i32()?;
    if script_id < 0 {
        return None;
    }

    let script_obj = format!("/Scripting/Script{script_id}");
    let mut found: Option<bool> = None;
    let mut pending_reply: Option<(u32, String)> = None;

    let run_res = conn.call(
        &MethodCall {
            dest: KWIN_DEST,
            path: &script_obj,
            iface: SCRIPT_IFACE,
            member: "run",
            sig: "",
            body: &[],
        },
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
        conn.set_read_timeout(Duration::from_millis(80));
        for _ in 0..8 {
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
    conn.call_no_reply(&MethodCall {
        dest: KWIN_DEST,
        path: SCRIPTING_PATH,
        iface: SCRIPTING_IFACE,
        member: "unloadScript",
        sig: "s",
        body: &unload_body,
    });

    if run_errored {
        return Some(false);
    }
    found
}

fn run_action_dbus_with_portal(
    action: Action,
    query_portal_on_miss: bool,
) -> Option<ActionOutcome> {
    let mut conn = DBusConn::connect()?;
    let plugin = format!("gemini_lite_{}", std::process::id());
    let callback_js = format!(
        r#"callDBus("{}","/gl","org.gl.R","Done",found);"#,
        conn.unique_name()
    );
    let js = build_action_js(action, &callback_js);
    let handled = execute_script_dbus(&mut conn, &plugin, &js)?;
    let portal_theme = (!handled && query_portal_on_miss).then(|| conn.query_portal_theme());
    Some(ActionOutcome {
        handled,
        portal_theme,
    })
}

// ---------------------------------------------------------------------------
// Compact CLI fallback (dbus-send preferred over qdbus6) if direct Unix socket
// D-Bus is unavailable. Uses XDG_RUNTIME_DIR tmpfs and a tight 2 ms poll.
// ---------------------------------------------------------------------------

fn dbus_cli_call(path: &str, iface: &str, method: &str, str_args: &[&str]) -> Option<String> {
    if Path::new("/usr/bin/dbus-send").exists() {
        let mut cmd = Command::new("/usr/bin/dbus-send");
        cmd.args([
            "--session",
            "--print-reply=literal",
            "--dest=org.kde.KWin",
            path,
            &format!("{iface}.{method}"),
        ]);
        for arg in str_args {
            cmd.arg(format!("string:{arg}"));
        }
        let out = cmd
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        return out.status.success().then(|| {
            String::from_utf8_lossy(&out.stdout)
                .split_whitespace()
                .last()
                .unwrap_or_default()
                .to_string()
        });
    }

    let out = Command::new("/usr/bin/qdbus6")
        .args([KWIN_DEST, path, method])
        .args(str_args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn unload_script_cli(plugin: &str) {
    let _ = dbus_cli_call(SCRIPTING_PATH, SCRIPTING_IFACE, "unloadScript", &[plugin]);
}

fn run_action_cli(action: Action) -> bool {
    let pid = std::process::id();
    let rt = runtime_dir();
    let marker_plugin = format!("gemini_lite_m_{pid}");
    let action_plugin = format!("gemini_lite_a_{pid}");
    let marker_path = rt.join(format!("{marker_plugin}.js"));
    let action_path = rt.join(format!("{action_plugin}.js"));

    let _marker_guard = TempFileGuard(marker_path.clone());
    let _action_guard = TempFileGuard(action_path.clone());

    let on_done_js = format!(
        r#"if(found){{callDBus("{KWIN_DEST}","{SCRIPTING_PATH}","{SCRIPTING_IFACE}","unloadScript","{marker_plugin}");}}"#,
    );
    let action_js = build_action_js(action, &on_done_js);

    if fs::write(&marker_path, "// GeminiLite marker\n").is_err()
        || fs::write(&action_path, action_js).is_err()
    {
        return false;
    }

    let (Some(m_str), Some(a_str)) = (marker_path.to_str(), action_path.to_str()) else {
        return false;
    };

    if dbus_cli_call(
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "loadScript",
        &[m_str, &marker_plugin],
    )
    .is_none()
    {
        return false;
    }

    let Some(script_id) = dbus_cli_call(
        SCRIPTING_PATH,
        SCRIPTING_IFACE,
        "loadScript",
        &[a_str, &action_plugin],
    ) else {
        unload_script_cli(&marker_plugin);
        return false;
    };

    let script_obj = format!("/Scripting/Script{script_id}");
    let _ = dbus_cli_call(&script_obj, SCRIPT_IFACE, "run", &[]);

    let mut found = false;
    for attempt in 0..10 {
        if let Some(val) = dbus_cli_call(
            SCRIPTING_PATH,
            SCRIPTING_IFACE,
            "isScriptLoaded",
            &[&marker_plugin],
        ) && val == "false"
        {
            found = true;
            break;
        }
        if attempt < 9 {
            thread::sleep(Duration::from_millis(2));
        }
    }

    if !found {
        unload_script_cli(&marker_plugin);
    }
    unload_script_cli(&action_plugin);

    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_kwin_js_contains_matchers() {
        let js = build_action_js(Action::Toggle, "/* done */");
        assert!(js.contains("gemini.google.com"));
        assert!(js.contains("gemini-lite"));
        assert!(js.contains(r#"var action="toggle";"#));
        assert!(js.contains("/* done */"));
    }

    #[test]
    fn test_direct_dbus_noop_script() {
        let Some(mut conn) = DBusConn::connect() else {
            return;
        };
        assert!(conn.unique_name().starts_with(':'));

        let plugin = format!("gemini_lite_ut_{}", std::process::id());
        let js = format!(
            r#"(function(){{callDBus("{}","/gl","org.gl.R","Done",true);}})();"#,
            conn.unique_name()
        );
        assert_eq!(execute_script_dbus(&mut conn, &plugin, &js), Some(true));
    }
}
