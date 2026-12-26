use crate::db::{now_ms, Database};
use arboard::Clipboard;
use image::{ImageBuffer, Rgba};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use url::Url;

const EXCLUDED_APPS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "enpass",
    "lastpass",
    "dashlane",
];

pub fn hash_bytes(bytes: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    format!("{:016x}", h.finish())
}

#[cfg(target_os = "windows")]
pub fn get_clipboard_seq() -> u32 {
    unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

#[cfg(target_os = "macos")]
pub fn get_clipboard_seq() -> u32 {
    // Poll using arboard hash inside watcher loop on macOS when seq returns 0
    0
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn get_clipboard_seq() -> u32 {
    0
}

#[cfg(target_os = "windows")]
pub fn get_foreground_app_name() -> String {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return "Windows".to_string();
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return "Windows".to_string();
        }
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return "Windows".to_string();
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);

        if ok == 0 || len == 0 {
            return "Windows".to_string();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let stem = std::path::Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Windows");
        stem.to_string()
    }
}

#[cfg(target_os = "macos")]
pub fn get_foreground_app_name() -> String {
    let output = std::process::Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to get name of first application process whose frontmost is true",
        ])
        .output();
    if let Ok(out) = output {
        if out.status.success() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "macOS".to_string()
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn get_foreground_app_name() -> String {
    "Unknown".to_string()
}

#[cfg(target_os = "windows")]
pub fn get_clipboard_files() -> Vec<String> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::UI::Shell::DragQueryFileW;

    const CF_HDROP: u32 = 15;

    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return Vec::new();
        }
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Vec::new();
        }
        let hdrop = GetClipboardData(CF_HDROP);
        let mut files = Vec::new();
        if !hdrop.is_null() {
            let count = DragQueryFileW(hdrop as _, u32::MAX, std::ptr::null_mut(), 0);
            for i in 0..count {
                let len = DragQueryFileW(hdrop as _, i, std::ptr::null_mut(), 0);
                if len == 0 {
                    continue;
                }
                let mut buf = vec![0u16; (len + 1) as usize];
                let copied = DragQueryFileW(hdrop as _, i, buf.as_mut_ptr(), len + 1);
                if copied > 0 {
                    files.push(String::from_utf16_lossy(&buf[..copied as usize]));
                }
            }
        }
        CloseClipboard();
        files
    }
}

#[cfg(target_os = "macos")]
pub fn get_clipboard_files() -> Vec<String> {
    let script = r#"
try
  set f to the clipboard as «class furl»
  return POSIX path of f
on error
  return ""
end try
"#;
    let output = std::process::Command::new("osascript")
        .args(["-e", script])
        .output();
    if let Ok(out) = output {
        if out.status.success() {
            let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !path.is_empty() {
                return vec![path];
            }
        }
    }
    Vec::new()
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn get_clipboard_files() -> Vec<String> {
    Vec::new()
}

pub fn is_excluded_app(app_name: &str) -> bool {
    let lower = app_name.to_lowercase();
    EXCLUDED_APPS.iter().any(|name| lower.contains(name))
}

fn classify_text(text: &str) -> (&'static str, String, Option<String>, Option<String>, String) {
    let trimmed = text.trim();
    if (trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        && !trimmed.contains('\n')
    {
        if let Ok(parsed) = Url::parse(trimmed) {
            let domain = parsed.host_str().map(|s| s.to_string());
            let title = domain
                .clone()
                .map(|d| format!("{} {}", d, parsed.path()))
                .unwrap_or_else(|| trimmed.to_string());
            let meta = format!("HTTPS 链接 · {} 字符", trimmed.chars().count());
            return ("link", truncate(&title, 64), domain, None, meta);
        }
    }

    let first_line = trimmed.lines().next().unwrap_or(trimmed);
    let chars = trimmed.chars().count();
    let lines = trimmed.lines().count();
    let meta = format!("{} 字符 · {} 行", chars, lines);
    ("text", truncate(first_line, 64), None, None, meta)
}

fn truncate(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

pub fn start_clipboard_watcher(
    app: AppHandle,
    db: Arc<Database>,
    ignore_next: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        let mut last_seq = get_clipboard_seq();
        let mut last_hash = String::new();
        loop {
            thread::sleep(Duration::from_millis(if cfg!(target_os = "macos") { 650 } else { 320 }));

            let seq = get_clipboard_seq();
            if cfg!(target_os = "windows") && (seq == 0 || seq == last_seq) {
                continue;
            }
            last_seq = seq;

            if ignore_next.swap(false, Ordering::SeqCst) {
                continue;
            }

            let source_app = get_foreground_app_name();
            if is_excluded_app(&source_app) {
                continue;
            }

            // Skip recording copies made inside ClipTimeline itself
            if source_app.to_lowercase().contains("cliptimeline") {
                continue;
            }

            // 1. Check files (CF_HDROP on Windows / POSIX file URL on macOS)
            let files = get_clipboard_files();
            if !files.is_empty() {
                let content = files.join("\n");
                let hash = hash_bytes(content.as_bytes());
                if cfg!(target_os = "macos") && hash == last_hash {
                    continue;
                }
                last_hash = hash.clone();
                let first_path = std::path::Path::new(&files[0]);
                let first_name = first_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&files[0]);
                let ext = first_path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_uppercase());

                let is_single_image = files.len() == 1
                    && matches!(
                        ext.as_deref(),
                        Some("PNG" | "JPG" | "JPEG" | "WEBP" | "GIF" | "BMP")
                    );

                let is_single_video = files.len() == 1
                    && matches!(
                        ext.as_deref(),
                        Some("MP4" | "MOV" | "MKV" | "AVI" | "WEBM" | "M4V" | "FLV" | "WMV")
                    );

                if is_single_image {
                    let ext_label = ext.as_deref().unwrap_or("IMG");
                    let meta = format!("{} 图片文件", ext_label);
                    if let Ok(Some(clip)) = db.insert_clip(
                        "image",
                        &truncate(first_name, 64),
                        &files[0],
                        &source_app,
                        None,
                        ext.as_deref(),
                        Some(&meta),
                        Some(&files[0]),
                        &hash,
                        now_ms(),
                    ) {
                        let _ = app.emit("clip-added", clip);
                    }
                } else if is_single_video {
                    let ext_label = ext.as_deref().unwrap_or("VIDEO");
                    let meta = format!("{} 视频文件", ext_label);
                    if let Ok(Some(clip)) = db.insert_clip(
                        "video",
                        &truncate(first_name, 64),
                        &files[0],
                        &source_app,
                        None,
                        ext.as_deref(),
                        Some(&meta),
                        None,
                        &hash,
                        now_ms(),
                    ) {
                        let _ = app.emit("clip-added", clip);
                    }
                } else {
                    let title = if files.len() == 1 {
                        truncate(first_name, 64)
                    } else {
                        format!("{} 等 {} 个文件", truncate(first_name, 42), files.len())
                    };
                    let meta = format!(
                        "{} 个文件{}",
                        files.len(),
                        ext.as_deref()
                            .map(|e| format!(" · {}", e))
                            .unwrap_or_default()
                    );
                    if let Ok(Some(clip)) = db.insert_clip(
                        "file",
                        &title,
                        &content,
                        &source_app,
                        None,
                        ext.as_deref(),
                        Some(&meta),
                        None,
                        &hash,
                        now_ms(),
                    ) {
                        let _ = app.emit("clip-added", clip);
                    }
                }
                continue;
            }

            let mut clipboard = match Clipboard::new() {
                Ok(cb) => cb,
                Err(_) => continue,
            };

            // 2. Check text / link
            if let Ok(text) = clipboard.get_text() {
                if !text.trim().is_empty() {
                    let hash = hash_bytes(text.as_bytes());
                    if cfg!(target_os = "macos") && hash == last_hash {
                        continue;
                    }
                    last_hash = hash.clone();
                    let (clip_type, title, domain, file_ext, meta) = classify_text(&text);
                    if let Ok(Some(clip)) = db.insert_clip(
                        clip_type,
                        &title,
                        &text,
                        &source_app,
                        domain.as_deref(),
                        file_ext.as_deref(),
                        Some(&meta),
                        None,
                        &hash,
                        now_ms(),
                    ) {
                        let _ = app.emit("clip-added", clip);
                    }
                    continue;
                }
            }

            // 2. Check image
            if let Ok(img) = clipboard.get_image() {
                if img.width > 0 && img.height > 0 {
                    let hash = hash_bytes(&img.bytes);
                    if cfg!(target_os = "macos") && hash == last_hash {
                        continue;
                    }
                    last_hash = hash.clone();
                    let ts = now_ms();
                    let filename = format!("img_{}.png", ts);
                    let full_path = db.media_dir.join(&filename);

                    if let Some(buf) = ImageBuffer::<Rgba<u8>, _>::from_raw(
                        img.width as u32,
                        img.height as u32,
                        img.bytes.into_owned(),
                    ) {
                        if buf.save(&full_path).is_ok() {
                            let path_str = full_path.to_string_lossy().to_string();
                            let title = format!("截图 {}×{}", img.width, img.height);
                            let meta = format!("{} × {} · PNG", img.width, img.height);
                            if let Ok(Some(clip)) = db.insert_clip(
                                "image",
                                &title,
                                &path_str,
                                &source_app,
                                None,
                                Some("PNG"),
                                Some(&meta),
                                Some(&path_str),
                                &hash,
                                ts,
                            ) {
                                let _ = app.emit("clip-added", clip);
                            }
                        }
                    }
                }
            }
        }
    });
}
