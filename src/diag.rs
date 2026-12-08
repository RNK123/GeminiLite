use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 64 * 1024;
const LOG_FILENAME: &str = "diagnostics.log";

pub fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOG_FILENAME)
}

fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn append_entry(data_dir: &Path, level: &str, tag: &str, msg: &str) {
    let path = log_path(data_dir);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(&path)
        && meta.len() >= MAX_LOG_BYTES
    {
        let backup = data_dir.join("diagnostics.log.1");
        let _ = fs::rename(&path, &backup);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let clean = msg.replace(['\r', '\n'], " ");
        let _ = writeln!(file, "[{}] {} [{}] {}", unix_secs(), level, tag, clean);
    }
}

pub fn read_recent(data_dir: &Path, max_lines: usize) -> Vec<String> {
    let Ok(content) = fs::read_to_string(log_path(data_dir)) else {
        return Vec::new();
    };
    let lines: Vec<String> = content.lines().map(String::from).collect();
    if lines.len() <= max_lines {
        lines
    } else {
        lines[lines.len() - max_lines..].to_vec()
    }
}

pub fn install_panic_hook(data_dir: PathBuf) {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "non-string panic payload".to_string()
        };
        append_entry(&data_dir, "PANIC", &loc, &payload);
        prev(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn test_append_read_and_rotate() {
        let dir = env::temp_dir().join(format!("geminilite-diag-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        append_entry(&dir, "ERROR", "helium", "first line\nwith newline");
        append_entry(&dir, "WARN", "kwin", "second line");
        let recent = read_recent(&dir, 10);
        assert_eq!(recent.len(), 2);
        assert!(recent[0].contains("ERROR [helium] first line with newline"));
        assert!(recent[1].contains("WARN [kwin] second line"));
        assert_eq!(read_recent(&dir, 1).len(), 1);

        // Force rotation past MAX_LOG_BYTES
        let big = "x".repeat((MAX_LOG_BYTES as usize) + 128);
        append_entry(&dir, "ERROR", "rot", &big);
        append_entry(&dir, "ERROR", "after", "fresh");
        assert!(dir.join("diagnostics.log.1").exists());
        let post = read_recent(&dir, 5);
        assert_eq!(post.len(), 1);
        assert!(post[0].contains("ERROR [after] fresh"));
        let _ = fs::remove_dir_all(&dir);
    }
}
