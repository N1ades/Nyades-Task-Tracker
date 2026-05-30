use active_win_pos_rs::get_active_window;
use device_query::{DeviceQuery, DeviceState};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State,
};
use rusqlite::{params, Connection};
use chrono::Utc;

#[derive(Clone, Serialize, Deserialize)]
pub struct ActivityRecord {
    pub timestamp: i64,
    pub app_name: String,
    pub window_title: String,
    pub is_idle: bool,
    pub mouse_clicks: i32,
    pub key_presses: i32,
}

pub struct DbState {
    pub conn: Mutex<Connection>,
}

#[tauri::command]
fn get_history(state: State<'_, DbState>, start_timestamp: i64) -> Result<Vec<ActivityRecord>, String> {
    let conn = state.conn.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT timestamp, app_name, window_title, is_idle, mouse_clicks, key_presses FROM activity WHERE timestamp >= ? ORDER BY timestamp ASC")
        .map_err(|e| e.to_string())?;
    
    let rows = stmt.query_map(params![start_timestamp], |row| {
        let is_idle_int: i32 = row.get(3)?;
        Ok(ActivityRecord {
            timestamp: row.get(0)?,
            app_name: row.get(1)?,
            window_title: row.get(2)?,
            is_idle: is_idle_int == 1,
            mouse_clicks: row.get(4)?,
            key_presses: row.get(5)?,
        })
    }).map_err(|e| e.to_string())?;

    let mut records = Vec::new();
    for row in rows {
        if let Ok(rec) = row {
            records.push(rec);
        }
    }
    Ok(records)
}

#[tauri::command]
fn save_settings(state: State<'_, DbState>, key: String, value: String) -> Result<(), String> {
    let conn = state.conn.lock().unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
        params![key, value],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn load_settings(state: State<'_, DbState>, key: String) -> Result<String, String> {
    let conn = state.conn.lock().unwrap();
    let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?").map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![key]).map_err(|e| e.to_string())?;
    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let val: String = row.get(0).map_err(|e| e.to_string())?;
        Ok(val)
    } else {
        Ok("[]".to_string())
    }
}

#[tauri::command]
fn set_autostart(enable: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe_str = exe_path.to_str().ok_or("Не удалось определить путь к приложению")?;
        
        if enable {
            Command::new("reg")
                .args(&["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "NyadesTaskTracker", "/t", "REG_SZ", "/d", exe_str, "/f"])
                .output()
                .map_err(|e| e.to_string())?;
        } else {
            Command::new("reg")
                .args(&["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "NyadesTaskTracker", "/f"])
                .output()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn is_autostart_enabled() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let output = Command::new("reg")
            .args(&["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "NyadesTaskTracker"])
            .output()
            .map_err(|e| e.to_string())?;
        Ok(output.status.success())
    }
    #[cfg(not(target_os = "windows"))]
    { Ok(false) }
}

fn start_activity_tracker(app_handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let device_state = DeviceState::new();
        let mut last_activity = Instant::now();
        let mut last_mouse_pos = device_state.get_mouse().coords;

        // Буферы для отслеживания переключений состояний клавиш/кнопок мыши
        let mut prev_keys = std::collections::HashSet::new();
        let mut prev_buttons = vec![];

        loop {
            let mut mouse_clicks = 0;
            let mut key_presses = 0;
            let mut any_input_in_this_second = false;

            // Дискретизация 1 секунды на 50 итераций по 20мс для точного подсчета кликов
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(20)).await;

                let mouse = device_state.get_mouse();
                let keys = device_state.get_keys();

                if !keys.is_empty() || mouse.coords != last_mouse_pos {
                    any_input_in_this_second = true;
                    last_mouse_pos = mouse.coords;
                }

                // Считаем клики клавиатуры (нажатие зафиксировано, если клавиши не было в предыдущем тике)
                let current_keys: std::collections::HashSet<_> = keys.into_iter().collect();
                for key in &current_keys {
                    if !prev_keys.contains(key) {
                        key_presses += 1;
                    }
                }
                prev_keys = current_keys;

                // Считаем клики мыши
                let current_buttons = mouse.button_pressed;
                while prev_buttons.len() < current_buttons.len() {
                    prev_buttons.push(false);
                }
                for (i, &curr_pressed) in current_buttons.iter().enumerate() {
                    let prev_pressed = prev_buttons[i];
                    if curr_pressed && !prev_pressed {
                        mouse_clicks += 1;
                    }
                }
                prev_buttons = current_buttons;
            }

            if any_input_in_this_second || mouse_clicks > 0 || key_presses > 0 {
                last_activity = Instant::now();
            }

            let is_idle = last_activity.elapsed() > Duration::from_secs(60);
            let mut app_name = String::from("Unknown");
            let mut window_title = String::from("Unknown");

            if let Ok(active_window) = get_active_window() {
                app_name = active_window.app_name;
                window_title = active_window.title;
            }

            let timestamp = Utc::now().timestamp();

            if let Some(db_state) = app_handle.try_state::<DbState>() {
                let conn = db_state.conn.lock().unwrap();
                let _ = conn.execute(
                    "INSERT INTO activity (timestamp, app_name, window_title, is_idle, mouse_clicks, key_presses) VALUES (?, ?, ?, ?, ?, ?)",
                    params![timestamp, app_name, window_title, if is_idle { 1 } else { 0 }, mouse_clicks, key_presses],
                );
            }

            let payload = ActivityRecord {
                timestamp,
                app_name,
                window_title,
                is_idle,
                mouse_clicks,
                key_presses,
            };

            let _ = app_handle.emit("activity-update", payload);
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let app_data = app.path().app_data_dir().unwrap_or_else(|_| std::env::current_dir().unwrap());
            std::fs::create_dir_all(&app_data).unwrap();
            let db_path = app_data.join("tracker.db");
            
            let conn = Connection::open(db_path).unwrap();
            
            // Создание таблиц базовой структуры
            conn.execute(
                "CREATE TABLE IF NOT EXISTS activity (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp INTEGER NOT NULL,
                    app_name TEXT NOT NULL,
                    window_title TEXT NOT NULL,
                    is_idle INTEGER NOT NULL
                )",
                [],
            ).unwrap();

            // МИГРАЦИЯ: Безопасно добавляем новые колонки ввода в существующую БД
            let _ = conn.execute("ALTER TABLE activity ADD COLUMN mouse_clicks INTEGER DEFAULT 0", []);
            let _ = conn.execute("ALTER TABLE activity ADD COLUMN key_presses INTEGER DEFAULT 0", []);
            
            conn.execute(
                "CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )",
                [],
            ).unwrap();

            app.manage(DbState { conn: Mutex::new(conn) });

            let quit_i = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
            let show_i = MenuItem::with_id(app, "show", "Показать трекер", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let tray_builder = TrayIconBuilder::new().menu(&menu);
            let tray_builder = if let Some(icon) = app.default_window_icon() {
                tray_builder.icon(icon.clone())
            } else {
                tray_builder
            };

            let _tray = tray_builder
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => { app.exit(0); }
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { .. } = event {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            start_activity_tracker(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let _ = window.hide();
                api.prevent_close();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_history, 
            save_settings, 
            load_settings,
            set_autostart,
            is_autostart_enabled
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}