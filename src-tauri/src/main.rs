// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use device_query::{DeviceQuery, DeviceState};
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    AppHandle, CustomMenuItem, Manager, PhysicalPosition, PhysicalSize, SystemTray,
    SystemTrayEvent, SystemTrayMenu, SystemTrayMenuItem, WindowEvent,
};

#[derive(Clone, Deserialize)]
struct InteractiveRect {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

#[derive(Clone, Default)]
struct HitTestState {
    regions: Arc<Mutex<Vec<InteractiveRect>>>,
    force_interactive: Arc<AtomicBool>,
    last_ignore: Arc<AtomicBool>,
}

#[tauri::command]
fn update_interactive_regions(
    state: tauri::State<HitTestState>,
    regions: Vec<InteractiveRect>,
) -> Result<(), String> {
    let mut guard = state
        .regions
        .lock()
        .map_err(|_| "Failed to lock interactive regions".to_string())?;
    *guard = regions;
    Ok(())
}

#[tauri::command]
fn set_interaction_lock(state: tauri::State<HitTestState>, active: bool) -> Result<(), String> {
    state.force_interactive.store(active, Ordering::Relaxed);
    Ok(())
}

fn point_in_rect(x: f64, y: f64, rect: &InteractiveRect) -> bool {
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

fn setup_window(window: &tauri::Window) -> Result<(), Box<dyn std::error::Error>> {
    // 让透明窗口覆盖当前显示器，使胶囊的活动边界与屏幕一致
    let monitor = window.current_monitor()?;

    if let Some(monitor) = monitor {
        let screen_size = monitor.size();
        let screen_position = monitor.position();

        window.set_position(PhysicalPosition::new(screen_position.x, screen_position.y))?;
        window.set_size(PhysicalSize::new(screen_size.width, screen_size.height))?;
    }

    Ok(())
}

fn create_tray() -> SystemTray {
    let show = CustomMenuItem::new("show".to_string(), "显示");
    let quit = CustomMenuItem::new("quit".to_string(), "退出");

    let menu = SystemTrayMenu::new()
        .add_item(show)
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(quit);

    SystemTray::new().with_menu(menu)
}

fn handle_tray_event(app: &AppHandle, event: SystemTrayEvent) {
    match event {
        SystemTrayEvent::LeftClick {
            position: _,
            size: _,
            ..
        } => {
            // 左键点击托盘图标，显示/隐藏窗口
            if let Some(window) = app.get_window("main") {
                if window.is_visible().unwrap_or(false) {
                    let _ = window.hide();
                } else {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
        SystemTrayEvent::MenuItemClick { id, .. } => {
            if let Some(window) = app.get_window("main") {
                match id.as_str() {
                    "show" => {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    "quit" => {
                        let _ = window.close();
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn main() {
    let tray = create_tray();

    tauri::Builder::default()
        .manage(HitTestState::default())
        .system_tray(tray)
        .on_system_tray_event(handle_tray_event)
        .setup(|app: &mut tauri::App| {
            let window = app.get_window("main").ok_or("main window not found")?;

            // 设置窗口属性
            window.set_decorations(false)?;
            window.set_always_on_top(true)?;
            window.set_skip_taskbar(true)?;

            // 监听窗口事件，关闭时隐藏到系统托盘
            let window_clone = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // 关闭时隐藏到托盘而不是真正关闭
                    api.prevent_close();
                    let _ = window_clone.hide();
                }
            });

            // 设置窗口位置
            setup_window(&window)?;

            // 后台轮询全局鼠标位置，动态切换穿透
            let state = app.state::<HitTestState>().inner().clone();
            let hit_window = window.clone();
            std::thread::spawn(move || {
                let device_state = DeviceState::new();
                loop {
                    let (mx, my) = device_state.get_mouse().coords;
                    let force_interactive = state.force_interactive.load(Ordering::Relaxed);

                    let in_region = match (hit_window.outer_position(), hit_window.scale_factor()) {
                        (Ok(window_pos), Ok(scale)) => {
                            // 全局物理像素 -> 窗口逻辑坐标（与前端 DOMRect 坐标系一致）
                            let local_x = (mx - window_pos.x) as f64 / scale;
                            let local_y = (my - window_pos.y) as f64 / scale;
                            state
                                .regions
                                .lock()
                                .map(|regions| {
                                    regions.iter().any(|r| point_in_rect(local_x, local_y, r))
                                })
                                .unwrap_or(false)
                        }
                        _ => false,
                    };

                    let should_ignore = !(force_interactive || in_region);
                    let last = state.last_ignore.swap(should_ignore, Ordering::Relaxed);
                    if should_ignore != last {
                        let _ = hit_window.set_ignore_cursor_events(should_ignore);
                    }

                    std::thread::sleep(Duration::from_millis(40));
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            update_interactive_regions,
            set_interaction_lock
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
