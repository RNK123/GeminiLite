use std::borrow::Cow;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_LOG_BYTES: u64 = 128 * 1024;
const KEEP_RECENT_LINES: usize = 200;
const TAIL_CHUNK_BYTES: usize = 8192;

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
        let kept = read_tail_lines(&path, KEEP_RECENT_LINES);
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

fn read_tail_lines(path: &Path, limit: usize) -> Vec<String> {
    if limit == 0 { return Vec::new(); }
    let Ok(mut file) = File::open(path) else { return Vec::new(); };
    let Ok(mut pos) = file.metadata().map(|m| m.len()) else { return Vec::new(); };
    if pos == 0 { return Vec::new(); }

    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let (mut total_bytes, mut newlines, mut checked_eof_nl) = (0usize, 0usize, false);

    while pos > 0 {
        let to_read = pos.min(TAIL_CHUNK_BYTES as u64) as usize;
        pos -= to_read as u64;
        if file.seek(SeekFrom::Start(pos)).is_err() { return Vec::new(); }
        let mut buf = vec![0u8; to_read];
        if file.read_exact(&mut buf).is_err() { return Vec::new(); }
        let scan = if !checked_eof_nl {
            checked_eof_nl = true;
            buf.strip_suffix(b"\n").unwrap_or(&buf)
        } else {
            &buf
        };
        newlines += scan.iter().filter(|&&b| b == b'\n').count();
        total_bytes += buf.len();
        chunks.push(buf);
        if newlines >= limit { break; }
    }

    let mut raw = Vec::with_capacity(total_bytes);
    for chunk in chunks.into_iter().rev() {
        raw.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&raw);
    let mut tail: Vec<String> = text.lines().rev().take(limit).map(str::to_owned).collect();
    tail.reverse();
    tail
}

pub fn read_recent(data_dir: &Path, limit: usize) -> Vec<String> {
    read_tail_lines(&log_path(data_dir), limit)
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

        let mut big = String::with_capacity(MAX_LOG_BYTES as usize + 4096);
        for i in 0..2000 {
            big.push_str(&format!("[0] [INFO] [bulk] entry-{i:04}-payload-padding-0123456789abcdefghijklmnopqrstuvwxyz\n"));
        }
        assert!(big.len() as u64 > MAX_LOG_BYTES);
        fs::write(log_path(&dir), big).unwrap();
        append_entry(&dir, "WARN", "rotate", "after-rotation");
        let rotated = read_recent(&dir, 500);
        assert_eq!(rotated.len(), KEEP_RECENT_LINES + 1);
        assert!(rotated.last().unwrap().contains("after-rotation"));
        assert!(fs::metadata(log_path(&dir)).unwrap().len() < MAX_LOG_BYTES);

        let _ = fs::remove_dir_all(&dir);
    }
}
