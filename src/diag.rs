use std::borrow::Cow;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 128 * 1024;
const KEEP_RECENT_LINES: usize = 200;

pub fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("diagnostics.log")
}

pub fn append_entry(data_dir: &Path, level: &str, component: &str, message: &str) {
    if !data_dir.is_dir() && fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let path = log_path(data_dir);

    if let Ok(meta) = fs::metadata(&path)
        && meta.len() > MAX_LOG_BYTES
    {
        let kept = read_recent(data_dir, KEEP_RECENT_LINES);
        let mut rotated = kept.join("\n");
        if !rotated.is_empty() {
            rotated.push('\n');
        }
        let _ = crate::write_atomic(&path, rotated.as_bytes());
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let clean_msg: Cow<'_, str> = if message.contains(['\r', '\n']) {
        Cow::Owned(message.replace(['\r', '\n'], " "))
    } else {
        Cow::Borrowed(message)
    };

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{ts}] [{level}] [{component}] {clean_msg}");
    }
}

pub fn read_recent(data_dir: &Path, limit: usize) -> Vec<String> {
    if limit == 0 {
        return Vec::new();
    }
    let Ok(content) = fs::read_to_string(log_path(data_dir)) else {
        return Vec::new();
    };
    let mut tail: Vec<String> = content
        .lines()
        .rev()
        .take(limit)
        .map(str::to_owned)
        .collect();
    tail.reverse();
    tail
}

pub fn install_panic_hook(data_dir: PathBuf) {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        append_entry(&data_dir, "PANIC", "launcher", &info.to_string());
        prev(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_diag_append_and_read_recent() {
        let dir = std::env::temp_dir().join(format!("gl_diag_ut_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        assert!(read_recent(&dir, 10).is_empty());
        append_entry(&dir, "INFO", "test", "line one");
        append_entry(&dir, "ERROR", "test", "line\ntwo");

        let lines = read_recent(&dir, 10);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("[INFO] [test] line one"));
        assert!(lines[1].contains("[ERROR] [test] line two"));
        let last = read_recent(&dir, 1);
        assert_eq!(last.len(), 1);
        assert!(last[0].contains("[ERROR] [test] line two"));

        let _ = fs::remove_dir_all(&dir);
    }
}
