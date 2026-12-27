#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod brain_server;
mod capture_policy;
mod clipboard;
mod commands;
// CP3 wires only the read-only broker status surface; the execution core is
// exercised by tests and opened to IPC in CP4 with the GitHub adapter.
#[cfg_attr(not(test), allow(dead_code))]
mod execution_broker;
// CP4 adapter core: five read-only GitHub CLI bindings compiled against the
// frozen CP3 broker. Production registration is best-effort at startup via
// github_cli::bootstrap; no generic execute IPC is exposed. The typed
// output parsers are exercised by tests and by the E2E harness only.
#[cfg_attr(not(test), allow(dead_code))]
mod github_cli;
mod hardware;
mod hardware_actions;
mod import_recovery;
#[cfg_attr(not(test), allow(dead_code))]
mod local_git;
mod log_writer;
mod mcp_helper;
mod screen_capture;
mod startup_instance;
mod udp_listener;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;
use tauri::{CustomMenuItem, SystemTray, SystemTrayEvent, SystemTrayMenu, SystemTrayMenuItem};
use tokio::sync::mpsc;

// 默认最小化到托盘。
pub static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
// The tray keeps the desktop process alive, so a Brain child that exits must
// be recoverable without requiring the user to discover the settings panel.
// This flag prevents the monitor from racing an intentional full shutdown.
pub static APP_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

// Controlled observations must not claim global shortcuts, show windows,
// or access the host foreground. Normal desktop startup is unchanged.
pub(crate) fn low_resource_evaluation_enabled(value: Option<&str>) -> bool {
    value == Some("1")
}

fn configure_evaluation_windows(
    windows: &mut [tauri::utils::config::WindowConfig],
    evaluation_mode: Option<&str>,
) {
    if low_resource_evaluation_enabled(evaluation_mode) {
        for window in windows.iter_mut().filter(|window| window.label == "main") {
            window.focus = false;
            window.visible = false;
            window.skip_taskbar = true;
        }
    }
}

const PRIVATE_ALPHA_ID: &str = "com.omni-context.alpha";

fn configure_private_alpha(config: &mut tauri::utils::config::TauriConfig) {
    if config.bundle.identifier == PRIVATE_ALPHA_ID {
        // Keep the production Cargo feature graph. Disabling the updater
        // in CLI config rewrites both Cargo.toml and Cargo.lock. Disable it
        // before Tauri registers listeners and before any startup check.
        config.updater.active = false;
        config.updater.endpoints = None;
    }
}

// The Windows installers have distinct names, but the existing Brain and
// MCP clients share a fixed local data path. Never adopt a pre-existing
// profile for this first-install-only trial, even after an uninstall.
#[cfg(windows)]
fn claim_private_alpha_profile(local: &std::path::Path, roaming: &std::path::Path) -> std::io::Result<()> {
    use std::fs;
    use std::io::{Error, ErrorKind, Write};
    use std::os::windows::fs::MetadataExt;

    let conflict = || Error::new(ErrorKind::AlreadyExists, "existing or unverifiable Omni profile");
    if !local.is_absolute() || !roaming.is_absolute()
        || local.join("com.omni-context.app").try_exists()?
        || roaming.join("com.omni-context.app").try_exists()?
    {
        return Err(conflict());
    }
    let root = local.join("omni-context");
    let marker = root.join(".private-alpha-profile");
    match fs::create_dir(&root) {
        Ok(()) => {
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(marker)?;
            file.write_all(PRIVATE_ALPHA_ID.as_bytes())?;
            file.sync_all()
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            const REPARSE: u32 = 0x400;
            let meta = fs::symlink_metadata(&root)?;
            if !meta.is_dir() || meta.file_attributes() & REPARSE != 0 {
                return Err(conflict());
            }
            let flag = fs::symlink_metadata(&marker)?;
            if !flag.is_file() || flag.file_attributes() & REPARSE != 0
                || flag.len() != PRIVATE_ALPHA_ID.len() as u64
                || fs::read(marker)? != PRIVATE_ALPHA_ID.as_bytes()
                || root.join("Omni-Context.exe").try_exists()?
            {
                return Err(conflict());
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub enum ButtonEvent {
    Precipitate,
    Decision,
    Reset,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SystemStatus {
    pub brain_server_running: bool,
    pub udp_listener_running: bool,
    pub last_event: Option<String>,
}

#[tokio::main]
async fn main() {
    println!("[Omni-Context] 启动桌面守护进程...");

    let mut context = tauri::generate_context!();
    configure_private_alpha(&mut context.config_mut().tauri);
    let updates_enabled = context.config().tauri.updater.active;
    let evaluation_mode = std::env::var("OMNI_EVALUATION_MODE").ok();
    #[cfg(windows)]
    if context.config().tauri.bundle.identifier == PRIVATE_ALPHA_ID {
        let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
        let roaming = std::env::var("APPDATA").unwrap_or_default();
        if claim_private_alpha_profile(local.as_ref(), roaming.as_ref()).is_err() {
            eprintln!("[Omni-Context] Alpha profile unavailable. No services started.");
            if !low_resource_evaluation_enabled(evaluation_mode.as_deref()) {
                use windows::core::w;
                use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};
                // SAFETY: both arguments are static, null-terminated strings.
                unsafe {
                    MessageBoxW(
                        None,
                        w!("检测到已有资料或无法确认资料目录。为保护数据，试用版未启动。请保留原有文件并联系邀请方。"),
                        w!("Omni-Context Alpha"),
                        MB_OK | MB_ICONWARNING,
                    );
                }
            }
            std::process::exit(2);
        }
    }
    configure_evaluation_windows(
        &mut context.config_mut().tauri.windows,
        evaluation_mode.as_deref(),
    );

    let show = CustomMenuItem::new("show_main".to_string(), "显示主窗口");
    let status_text = if brain_server::is_ready() {
        "Brain Server: 在线"
    } else {
        "Brain Server: 启动中"
    };
    let status = CustomMenuItem::new("server_status".to_string(), status_text).disabled();
    let restart = CustomMenuItem::new("restart_server".to_string(), "重启 Brain Server");
    let open_data = CustomMenuItem::new("open_data".to_string(), "打开数据目录");
    let open_logs = CustomMenuItem::new("open_logs".to_string(), "打开日志目录");
    let settings = CustomMenuItem::new("settings".to_string(), "设置...");
    let pause_capture = CustomMenuItem::new("pause_capture".to_string(), "暂停捕获");
    let quit = CustomMenuItem::new("quit".to_string(), "退出 Omni-Context");

    let tray_menu = SystemTrayMenu::new()
        .add_item(show)
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(status)
        .add_item(restart)
        .add_item(open_data)
        .add_item(open_logs)
        .add_item(settings)
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(pause_capture)
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(quit);

    let system_tray = SystemTray::new()
        .with_menu(tray_menu)
        .with_tooltip(&context.package_info().name);

    tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("omni-loopback")
                .js_init_script(format!(
                    "Object.defineProperties(window, {{ __OMNI_BRAIN_PORT__: {{ value: {} }}, __OMNI_UPDATES_ENABLED__: {{ value: {updates_enabled} }} }});",
                    brain_server::brain_port()
                ))
                .build(),
        )
        // Resolve the user-visible single-instance endpoint first: otherwise
        // two near-simultaneous launches could win different independent locks.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_window("main") {
                if window.is_minimized().unwrap_or(false) {
                    let _ = window.unminimize();
                }
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        // The plugin is a no-op on macOS. This lease still prevents duplicate
        // processes from initializing Brain/broker services on every platform.
        .plugin(startup_instance::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None::<Vec<&str>>,
        ))
        .system_tray(system_tray)
        .on_system_tray_event(|app, event| match event {
            SystemTrayEvent::LeftClick { .. } => {
                if let Some(window) = app.get_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            SystemTrayEvent::MenuItemClick { id, .. } => {
                match id.as_str() {
                    "show_main" => {
                        if let Some(window) = app.get_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "restart_server" => {
                        let app_handle = app.clone();
                        let _ = app
                            .tray_handle()
                            .get_item("server_status")
                            .set_title("Brain Server: 重启中");
                        std::thread::spawn(move || {
                            let result = brain_server::restart();
                            let status_text = if result.is_ok() && brain_server::is_ready() {
                                "Brain Server: 在线"
                            } else {
                                "Brain Server: 离线"
                            };
                            let _ = app_handle
                                .tray_handle()
                                .get_item("server_status")
                                .set_title(status_text);
                        });
                    }
                    "open_data" => {
                        let _ = brain_server::open_folder_in_explorer();
                    }
                    "open_logs" => {
                        let _ = brain_server::open_logs_folder();
                    }
                    "settings" => {
                        if let Some(window) = app.get_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                            let _ = window.emit("open-settings", ());
                        }
                    }
                    "pause_capture" => {
                        if let Some(window) = app.get_window("main") {
                            window.trigger("request-capture-pause", None);
                        }
                    }
                    "quit" => {
                        println!("[Omni-Context] 正在通过托盘菜单退出应用，清理 Brain Server...");
                        APP_SHUTTING_DOWN.store(true, Ordering::SeqCst);
                        let _ = brain_server::stop();
                        std::process::exit(0);
                    }
                    _ => {}
                }
            }
            _ => {}
        })
        .setup(|app| {
            if !app.state::<startup_instance::StartupInstanceGate>().is_primary() {
                println!("[Omni-Context] 已转交给正在运行的实例；跳过重复服务初始化");
                app.app_handle().exit(0);
                return Ok(());
            }

            let main_window = app.get_window("main").ok_or_else(|| anyhow::anyhow!("missing main window"))?;
            capture_policy::bind_main_window(main_window.clone());
            let pause_window = main_window.clone();
            main_window.listen("request-capture-pause", move |_| {
                capture_policy::request_pause(pause_window.clone());
            });

            // Native approval authority is initialized before Brain and uses
            // durable app-data paths so replay protection survives a restart.
            // The bridge secret is process-local and inherited only by Brain.
            let broker_data = brain_server::user_data_dir();
            std::fs::create_dir_all(&broker_data)?;
            execution_broker::configure_global_broker_with_persistence(
                &broker_data.join("approval-store.json"),
                &broker_data.join("plan-ledger.json"),
                &broker_data.join("execution-receipts.json"),
            );
            let native_bridge = execution_broker::native_control::start();
            std::env::set_var("NATIVE_BRIDGE_SECRET", &native_bridge.secret);
            std::env::set_var(
                "NATIVE_BRIDGE_URL",
                format!("http://127.0.0.1:{}", native_bridge.port),
            );

            // Best-effort registration of the supported GitHub CLI and local
            // Git bindings happens only in the primary desktop process.
            let gh_bootstrap = github_cli::bootstrap::bootstrap_production(
                crate::execution_broker::global_broker(),
            );
            if let Some(path) = &gh_bootstrap.resolved_gh {
                println!(
                    "[Omni-Context] GitHub CLI adapter ready: {} ({} read-only, {} write, {} read-back)",
                    path.display(),
                    gh_bootstrap.read_only_bindings,
                    gh_bootstrap.write_bindings,
                    gh_bootstrap.readback_bindings
                );
            } else {
                println!(
                    "[Omni-Context] GitHub CLI adapter unavailable: {}",
                    gh_bootstrap.message
                );
            }
            let git_bootstrap = local_git::bootstrap_production(
                crate::execution_broker::global_broker(),
                broker_data.join("git-workspaces"),
            );
            if let Some(path) = &git_bootstrap.resolved_git {
                println!(
                    "[Omni-Context] local Git adapter ready: {} ({} bindings)",
                    path.display(),
                    git_bootstrap.registered_bindings
                );
            } else {
                println!(
                    "[Omni-Context] local Git adapter unavailable: {}",
                    git_bootstrap.message
                );
            }

            let hardware_registry_path = app
                .path_resolver()
                .app_data_dir()
                .ok_or_else(|| anyhow::anyhow!("unable to resolve app data directory"))?
                .join("hardware-devices.json");
            hardware::initialize_registry(hardware_registry_path).map_err(anyhow::Error::msg)?;

            // Brain Server 冷启动可能需要几十秒加载数据库和索引，放到后台避免桌面窗口卡住。
            let startup_handle = app.app_handle().clone();
            std::thread::spawn(move || {
                let result = brain_server::start();
                match &result {
                    Ok(()) => {
                        if let Some(pid) = brain_server::get_pid() {
                            println!("[Omni-Context] Brain Server 已启动 (PID: {})", pid);
                        }
                    }
                    Err(e) => {
                        eprintln!("[Omni-Context] 警告: Brain Server 启动失败: {}", e);
                        eprintln!("[Omni-Context] 请确保 Node.js 已安装且 brain-server 已构建");
                    }
                }

                let status_text = if result.is_ok() && brain_server::is_ready() {
                    "Brain Server: 在线"
                } else {
                    "Brain Server: 离线"
                };
                let _ = startup_handle
                    .tray_handle()
                    .get_item("server_status")
                    .set_title(status_text);
            });

            // Keep the user-visible desktop alive across a Brain child crash.
            // The monitor only auto-recovers when the owned child is gone; a
            // still-running but temporarily busy server remains untouched so
            // an in-flight SQLite/LLM operation is never duplicated.  Startup
            // itself is serialized by brain_server::start().
            let monitor_handle = app.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(5));
                while !APP_SHUTTING_DOWN.load(Ordering::SeqCst) {
                    if brain_server::auto_recovery_enabled()
                        && !brain_server::is_running()
                        && !brain_server::is_ready()
                    {
                        let _ = monitor_handle
                            .tray_handle()
                            .get_item("server_status")
                            .set_title("Brain Server: 重连中");
                        let result = brain_server::start();
                        let status_text = if result.is_ok() && brain_server::is_ready() {
                            "Brain Server: 在线"
                        } else {
                            "Brain Server: 离线"
                        };
                        let _ = monitor_handle
                            .tray_handle()
                            .get_item("server_status")
                            .set_title(status_text);
                    }
                    std::thread::sleep(std::time::Duration::from_secs(3));
                }
            });

            // 启动 30 秒后检查更新（避免拖慢启动）。
            // 仅当配置启用 updater（active=true）时 tauri-build 才会发出 cfg(updater)，
            // AppHandle::updater() 方法随之才存在。CI 用 updater 关闭的配置打包，
            // 故对整段更新检查加 cfg 守卫，关闭时直接编译掉、跳过检查。
            #[cfg(updater)]
            if app.config().tauri.updater.active {
                let update_handle = app.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    println!("[Omni-Context] 检查更新...");
                    match update_handle.updater().check().await {
                        Ok(response) => {
                            if response.is_update_available() {
                                println!(
                                    "[Omni-Context] 发现新版本: {}",
                                    response.current_version()
                                );
                                let body = response.body().map(|s| s.clone()).unwrap_or_default();
                                let date =
                                    response.date().map(|d| d.to_string()).unwrap_or_default();
                                let _ = update_handle.emit_all(
                                    "update-available",
                                    serde_json::json!({
                                        "version": response.current_version(),
                                        "body": body,
                                        "date": date,
                                    }),
                                );
                            } else {
                                println!("[Omni-Context] 已是最新版本");
                            }
                        }
                        Err(e) => {
                            eprintln!("[Omni-Context] 检查更新失败: {}", e);
                        }
                    }
                });
            }

            let (event_tx, mut event_rx) = mpsc::channel::<udp_listener::HardwareRequest>(32);

            let udp_event_tx = event_tx.clone();
            let hardware_app = app.handle();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = udp_listener::start_udp_listener(udp_event_tx).await {
                    eprintln!("[Omni-Context] UDP 监听器错误: {}", e);
                }
            });

            tauri::async_runtime::spawn(async move {
                while let Some(request) = event_rx.recv().await {
                    let event = request.event;
                    let event_name = match event {
                        ButtonEvent::Precipitate => "precipitate",
                        ButtonEvent::Decision => "decision",
                        ButtonEvent::Reset => "reset",
                    };

                    println!("[Omni-Context] 收到事件: {}", event_name);

                    match event {
                        ButtonEvent::Precipitate => {
                            let result = hardware_actions::execute_precipitate().await;
                            let _ = hardware_app.emit_all("hardware-precipitate-result", &result);
                            let completion = result
                                .map(|jobs| format!("ingested {} capture job(s)", jobs.len()));
                            let _ = request.reply.send(completion);
                        }
                        ButtonEvent::Decision => {
                            if let Some(window) = hardware_app.get_window("main") {
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                            let _ = hardware_app.emit_all("hardware-decision-requested", ());
                            let _ = request
                                .reply
                                .send(Ok("decision assistant opened".to_string()));
                        }
                        ButtonEvent::Reset => {
                            // Reset only clears transient capture/decision UI state. It never
                            // deletes memories, revokes devices, or rotates credentials.
                            let _ = hardware_app.emit_all("hardware-reset-transient-ui", ());
                            let _ = request
                                .reply
                                .send(Ok("transient UI state reset".to_string()));
                        }
                    }
                }
            });

            println!("[Omni-Context] 桌面守护进程已启动");
            Ok(())
        })
        .on_window_event(|event| match event.event() {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if event.window().label() == "main" {
                    if CLOSE_TO_TRAY.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = event.window().hide();
                    } else {
                        println!("[Omni-Context] 窗口关闭且配置为直接退出，正在清理...");
                        APP_SHUTTING_DOWN.store(true, Ordering::SeqCst);
                        let _ = brain_server::stop();
                        std::process::exit(0);
                    }
                }
            }
            tauri::WindowEvent::Destroyed if event.window().label() == "main" => {
                println!("[Omni-Context] 主窗口销毁，清理中...");
                APP_SHUTTING_DOWN.store(true, Ordering::SeqCst);
                if let Err(e) = brain_server::stop() {
                    eprintln!("[Omni-Context] Brain Server 停止失败: {}", e);
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            capture_policy::sync_capture_policy,
            capture_policy::invalidate_capture_policy,
            commands::start_listening,
            commands::capture_screen,
            commands::capture_all_screens,
            commands::capture_screen_region,
            commands::get_clipboard,
            commands::get_clipboard_detailed,
            commands::set_clipboard,
            commands::clear_clipboard,
            commands::send_to_brain_server,
            commands::get_system_status,
            commands::start_brain_server,
            commands::stop_brain_server,
            commands::restart_brain_server,
            commands::trigger_precipitate,
            hardware_actions::capture_and_extract,
            commands::trigger_decision,
            commands::trigger_reset,
            commands::register_global_shortcuts,
            commands::set_close_behavior,
            commands::set_hud_visibility,
            commands::quit_app,
            commands::open_data_folder,
            commands::open_logs_folder,
            commands::process_dropped_paths,
            commands::mcp_get_server_command,
            commands::mcp_get_clients_status,
            commands::mcp_install_to,
            commands::mcp_open_config_folder,
            commands::get_pair_code,
            commands::regenerate_pair_code,
            commands::get_local_api_token,
            commands::execute_ready_plan,
            commands::approve_pending_plan,
            commands::verify_pending_plan,
            commands::reopen_decision,
            commands::get_broker_status,
            commands::open_trusted_external_url,
            commands::regenerate_local_api_token,
            commands::enable_cli_approvals,
            commands::disable_cli_approvals,
            commands::enable_cli_verification,
            commands::disable_cli_verification,
            commands::enable_cli_reopen,
            commands::disable_cli_reopen,
            import_recovery::load_import_recovery,
            import_recovery::save_import_recovery,
            hardware::list_hardware_devices,
            hardware::pair_hardware_device,
            hardware::unpair_hardware_device,
            hardware::forget_hardware_device,
        ])
        .run(context)
        .expect("error while running tauri application");

    // Tauri 退出后的清理（保险措施）
    println!("[Omni-Context] 应用退出，清理 Brain Server...");
    APP_SHUTTING_DOWN.store(true, Ordering::SeqCst);
    let _ = brain_server::stop();
}

#[cfg(test)]
mod low_resource_evaluation_tests {
    use super::{
        configure_evaluation_windows, configure_private_alpha, low_resource_evaluation_enabled,
        PRIVATE_ALPHA_ID,
    };
    use tauri::utils::config::WindowConfig;

    #[test]
    fn only_private_alpha_disables_the_production_updater() {
        let mut config = tauri::utils::config::TauriConfig::default();
        config.updater.active = true;
        config.bundle.identifier = "com.omni-context.app".into();
        configure_private_alpha(&mut config);
        assert!(config.updater.active);
        config.bundle.identifier = PRIVATE_ALPHA_ID.into();
        configure_private_alpha(&mut config);
        assert!(!config.updater.active);
        assert!(config.updater.endpoints.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn private_alpha_never_claims_an_existing_standard_profile() {
        use super::claim_private_alpha_profile as claim;
        use std::fs;
        let path = std::env::temp_dir().join(format!(
            "omni-profile-check-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_micros(),
        ));
        fs::create_dir(&path).unwrap();
        let root = path.join("omni-context");
        fs::create_dir(&root).unwrap();
        let old = root.join("existing.db");
        fs::write(&old, b"synthetic").unwrap();
        assert!(claim(&path, &path).is_err());
        assert_eq!(fs::read(&old).unwrap(), b"synthetic");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_file(old).unwrap();
        fs::remove_dir(&root).unwrap();
        claim(&path, &path).unwrap();
        claim(&path, &path).unwrap();
        let other = path.join("com.omni-context.app");
        fs::create_dir(&other).unwrap();
        assert!(claim(&path, &path).is_err());
        fs::remove_dir(other).unwrap();
        let marker = root.join(".private-alpha-profile");
        fs::write(&marker, b"wrong").unwrap();
        assert!(claim(&path, &path).is_err());
        fs::remove_file(marker).unwrap();
        fs::remove_dir(root).unwrap();
        fs::remove_dir(path).unwrap();
    }

    #[test]
    fn requires_the_exact_evaluation_opt_in() {
        assert!(low_resource_evaluation_enabled(Some("1")));
        for value in [
            None,
            Some(""),
            Some("0"),
            Some("true"),
            Some("01"),
            Some(" 1"),
        ] {
            assert!(!low_resource_evaluation_enabled(value));
        }
    }

    #[test]
    fn ordinary_window_configuration_is_unchanged() {
        for value in [None, Some("0"), Some("true")] {
            let mut windows = vec![WindowConfig::default()];
            let before = serde_json::to_value(&windows).unwrap();
            configure_evaluation_windows(&mut windows, value);
            assert_eq!(serde_json::to_value(&windows).unwrap(), before);
        }
    }

    #[test]
    fn evaluation_keeps_the_main_window_hidden_and_does_not_change_the_hud() {
        let mut windows = vec![
            WindowConfig {
                label: "main".into(),
                focus: true,
                visible: true,
                ..WindowConfig::default()
            },
            WindowConfig {
                label: "hud".into(),
                focus: false,
                visible: false,
                ..WindowConfig::default()
            },
        ];
        let mut expected = windows.clone();
        expected[0].focus = false;
        expected[0].visible = false;
        expected[0].skip_taskbar = true;
        configure_evaluation_windows(&mut windows, Some("1"));
        assert_eq!(
            serde_json::to_value(&windows).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
    }
}
