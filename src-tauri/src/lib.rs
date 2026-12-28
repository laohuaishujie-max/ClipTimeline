mod clipboard;
mod db;

use arboard::{Clipboard, ImageData};
use base64::Engine;
use db::{Clip, Database};
use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct AppState {
    db: Arc<Database>,
    ignore_next: Arc<AtomicBool>,
    settings_path: PathBuf,
    current_shortcut: Mutex<String>,
}

fn load_saved_shortcut(path: &PathBuf) -> String {
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(s) = val.get("shortcut").and_then(|v| v.as_str()) {
                if !s.trim().is_empty() {
                    return s.trim().to_string();
                }
            }
        }
    }
    "Alt+V".to_string()
}

fn save_shortcut(path: &PathBuf, shortcut: &str) -> Result<(), String> {
    let json = serde_json::json!({ "shortcut": shortcut });
    std::fs::write(path, serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_clips(state: State<AppState>, limit: Option<i64>) -> Result<Vec<Clip>, String> {
    state
        .db
        .list_clips(limit.unwrap_or(500))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn read_image_data_url(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let ext = std::path::Path::new(&path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{};base64,{}", mime, encoded))
}

#[cfg(target_os = "windows")]
fn set_clipboard_files(paths: &[String]) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};
    use windows_sys::Win32::UI::Shell::DROPFILES;

    const CF_HDROP: u32 = 15;

    let mut wide_chars: Vec<u16> = Vec::new();
    for p in paths {
        wide_chars.extend(OsStr::new(p).encode_wide());
        wide_chars.push(0);
    }
    wide_chars.push(0); // double-null terminator

    let header_size = std::mem::size_of::<DROPFILES>();
    let total_bytes = header_size + wide_chars.len() * std::mem::size_of::<u16>();

    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("无法打开剪贴板".to_string());
        }
        EmptyClipboard();
        let hmem = GlobalAlloc(GHND, total_bytes);
        if hmem.is_null() {
            CloseClipboard();
            return Err("内存分配失败".to_string());
        }
        let ptr = GlobalLock(hmem) as *mut u8;
        if ptr.is_null() {
            CloseClipboard();
            return Err("内存锁定失败".to_string());
        }

        let df = DROPFILES {
            pFiles: header_size as u32,
            pt: windows_sys::Win32::Foundation::POINT { x: 0, y: 0 },
            fNC: 0,
            fWide: 1,
        };
        std::ptr::copy_nonoverlapping(&df as *const DROPFILES as *const u8, ptr, header_size);
        std::ptr::copy_nonoverlapping(
            wide_chars.as_ptr() as *const u8,
            ptr.add(header_size),
            wide_chars.len() * 2,
        );
        GlobalUnlock(hmem);

        if SetClipboardData(CF_HDROP, hmem).is_null() {
            CloseClipboard();
            return Err("写入文件到剪贴板失败".to_string());
        }
        CloseClipboard();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_clipboard_files(paths: &[String]) -> Result<(), String> {
    let first = paths.first().ok_or_else(|| "路径为空".to_string())?;
    let escaped = first.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!("set the clipboard to (POSIX file \"{}\")", escaped);
    let status = std::process::Command::new("osascript")
        .args(["-e", &script])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("写入文件到 macOS 剪贴板失败".to_string());
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn set_clipboard_files(_paths: &[String]) -> Result<(), String> {
    Err("仅支持 Windows / macOS".to_string())
}

#[cfg(target_os = "windows")]
fn autostart_command(args: &[&str]) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("reg");
    cmd.args(args);
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

#[cfg(target_os = "macos")]
fn mac_launch_agent_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h)
            .join("Library")
            .join("LaunchAgents")
            .join("com.cliptimeline.desktop.plist")
    })
}

#[tauri::command]
fn get_autostart() -> bool {
    #[cfg(target_os = "windows")]
    {
        return autostart_command(&[
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            "ClipTimeline",
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    }
    #[cfg(target_os = "macos")]
    {
        return mac_launch_agent_path()
            .map(|p| p.exists())
            .unwrap_or(false);
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    false
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let val = format!("\"{}\"", exe.to_string_lossy());
            let status = autostart_command(&[
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "ClipTimeline",
                "/t",
                "REG_SZ",
                "/d",
                &val,
                "/f",
            ])
            .status()
            .map_err(|e| e.to_string())?;
            if !status.success() {
                return Err("写入开机自启失败".to_string());
            }
        } else {
            let _ = autostart_command(&[
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "ClipTimeline",
                "/f",
            ])
            .status();
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let plist_path = mac_launch_agent_path()
            .ok_or_else(|| "无法定位 LaunchAgents 目录".to_string())?;
        if enabled {
            if let Some(parent) = plist_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let plist = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.cliptimeline.desktop</string>
  <key>ProgramArguments</key><array><string>{}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>"#,
                exe.to_string_lossy()
            );
            std::fs::write(&plist_path, plist).map_err(|e| e.to_string())?;
        } else if plist_path.exists() {
            let _ = std::fs::remove_file(&plist_path);
        }
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = enabled;
        Ok(())
    }
}

#[tauri::command]
fn copy_clip_to_clipboard(
    state: State<AppState>,
    id: i64,
    one_time: bool,
) -> Result<String, String> {
    let clip = state
        .db
        .get_clip(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "片段不存在".to_string())?;

    let mut cb = Clipboard::new().map_err(|e| e.to_string())?;
    let prev_text = if one_time { cb.get_text().ok() } else { None };

    state.ignore_next.store(true, Ordering::SeqCst);

    if clip.clip_type == "image" {
        let is_internal_png = clip.content.starts_with(&*state.db.media_dir.to_string_lossy());
        if is_internal_png {
            let img = image::open(&clip.content)
                .map_err(|e| e.to_string())?
                .to_rgba8();
            let (w, h) = img.dimensions();
            cb.set_image(ImageData {
                width: w as usize,
                height: h as usize,
                bytes: Cow::Owned(img.into_raw()),
            })
            .map_err(|e| e.to_string())?;
        } else {
            drop(cb);
            set_clipboard_files(&[clip.content.clone()])?;
        }
    } else if clip.clip_type == "file" || clip.clip_type == "video" {
        let paths: Vec<String> = clip
            .content
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        drop(cb);
        set_clipboard_files(&paths)?;
    } else {
        cb.set_text(clip.content.clone())
            .map_err(|e| e.to_string())?;
    }

    if one_time {
        if let Some(prev) = prev_text {
            let ignore = state.ignore_next.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1800));
                if let Ok(mut cb2) = Clipboard::new() {
                    ignore.store(true, Ordering::SeqCst);
                    let _ = cb2.set_text(prev);
                }
            });
            return Ok("已复制（一次性模式：1.8 秒后恢复上一条）".to_string());
        }
    }

    Ok(format!("已复制：{}", clip.title))
}

#[tauri::command]
fn delete_clip(state: State<AppState>, id: i64) -> Result<(), String> {
    state.db.delete_clip(id).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_clips_batch(state: State<AppState>, ids: Vec<i64>) -> Result<usize, String> {
    state.db.delete_clips_batch(&ids).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_all_clips(state: State<AppState>) -> Result<(), String> {
    state.db.clear_all().map_err(|e| e.to_string())
}

#[tauri::command]
fn open_file_location(path: String) -> Result<(), String> {
    let first = path.lines().next().unwrap_or(&path).trim();
    if first.is_empty() {
        return Err("路径为空".to_string());
    }
    let p = std::path::Path::new(first);
    if !p.exists() {
        return Err("文件不存在或已被移动".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(first)
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", first])
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    Err("仅支持 Windows / macOS".to_string())
}

#[tauri::command]
fn get_global_shortcut(state: State<AppState>) -> String {
    state.current_shortcut.lock().unwrap().clone()
}

#[tauri::command]
fn update_global_shortcut(
    app: AppHandle,
    state: State<AppState>,
    shortcut: String,
) -> Result<String, String> {
    let trimmed = shortcut.trim().to_string();
    let parsed: Shortcut = trimmed
        .parse()
        .map_err(|_| format!("不支持的快捷键格式：{}", trimmed))?;

    let mut current = state.current_shortcut.lock().unwrap();
    let old_str = current.clone();

    if let Ok(old_parsed) = old_str.parse::<Shortcut>() {
        let _ = app.global_shortcut().unregister(old_parsed);
    }

    if let Err(e) = app.global_shortcut().register(parsed) {
        // Restore old shortcut on failure
        if let Ok(old_parsed) = old_str.parse::<Shortcut>() {
            let _ = app.global_shortcut().register(old_parsed);
        }
        return Err(format!("注册快捷键失败（可能已被其他软件占用）：{}", e));
    }

    save_shortcut(&state.settings_path, &trimmed)?;
    *current = trimmed.clone();
    Ok(trimmed)
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let visible = w.is_visible().unwrap_or(false);
        if visible {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg(target_os = "windows")]
fn apply_titlebar_color(window: &tauri::WebviewWindow, dark: bool, r: u8, g: u8, b: u8) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    if let Ok(hwnd) = window.hwnd() {
        let dark_val: i32 = if dark { 1 } else { 0 };
        let caption_color: u32 = (r as u32) | ((g as u32) << 8) | ((b as u32) << 16);
        let text_color: u32 = if dark { 0x00F7F5F5 } else { 0x001F1D1D };
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                &dark_val as *const _ as *const _,
                std::mem::size_of::<i32>() as u32,
            );
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_CAPTION_COLOR,
                &caption_color as *const _ as *const _,
                std::mem::size_of::<u32>() as u32,
            );
            DwmSetWindowAttribute(
                hwnd.0 as _,
                DWMWA_TEXT_COLOR,
                &text_color as *const _ as *const _,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[tauri::command]
fn set_titlebar_theme(app: AppHandle, dark: bool, r: u8, g: u8, b: u8) {
    #[cfg(target_os = "windows")]
    if let Some(win) = app.get_webview_window("main") {
        apply_titlebar_color(&win, dark, r, g, b);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (app, dark, r, g, b);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let ignore_next = Arc::new(AtomicBool::new(false));
    let ignore_for_watcher = ignore_next.clone();

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_main_window(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let app_data = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");
            let db = Arc::new(Database::open(app_data.clone()).expect("failed to open sqlite db"));
            let _ = db.cleanup_older_than(7);

            let settings_path = app_data.join("settings.json");
            let saved_shortcut = load_saved_shortcut(&settings_path);

            app.manage(AppState {
                db: db.clone(),
                ignore_next: ignore_next.clone(),
                settings_path,
                current_shortcut: Mutex::new(saved_shortcut.clone()),
            });

            // Apply default Space Gray dark title bar
            #[cfg(target_os = "windows")]
            if let Some(win) = app.get_webview_window("main") {
                apply_titlebar_color(&win, true, 0x1e, 0x1e, 0x20);
            }

            // Start background clipboard listener
            clipboard::start_clipboard_watcher(
                app.handle().clone(),
                db.clone(),
                ignore_for_watcher.clone(),
            );

            // Register saved global shortcut (fallback Alt+V)
            if let Ok(sc) = saved_shortcut.parse::<Shortcut>() {
                let _ = app.global_shortcut().register(sc);
            } else if let Ok(fallback) = "Alt+V".parse::<Shortcut>() {
                let _ = app.global_shortcut().register(fallback);
            }

            // System tray menu
            let show_i = MenuItem::with_id(app, "show", "打开时间轴", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("ClipTimeline · 剪贴板时光机")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // Close button hides to system tray instead of exiting
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_clips,
            read_image_data_url,
            copy_clip_to_clipboard,
            delete_clip,
            delete_clips_batch,
            clear_all_clips,
            open_file_location,
            get_global_shortcut,
            update_global_shortcut,
            hide_window,
            set_titlebar_theme,
            get_autostart,
            set_autostart
        ])
        .run(tauri::generate_context!())
        .expect("error while running ClipTimeline");
}
