use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

struct Backend {
  child: Child,
  url: String,
}

#[derive(Default)]
struct BackendState(Mutex<Option<Backend>>);

fn free_port() -> Result<u16, String> {
  let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
  let port = listener.local_addr().map_err(|e| e.to_string())?.port();
  drop(listener);
  Ok(port)
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf {
  if let Some(value) = std::env::var_os("RUNBOOK_DATA_DIR") {
    let path = PathBuf::from(value);
    if !path.as_os_str().is_empty() {
      return path;
    }
  }
  if let Some(appdata) = std::env::var_os("APPDATA") {
    return PathBuf::from(appdata).join("db-runbook").join("data");
  }
  app
    .path()
    .app_data_dir()
    .unwrap_or_else(|_| PathBuf::from("."))
    .join("data")
}

fn health_ok(port: u16) -> bool {
  let Ok(mut stream) = TcpStream::connect_timeout(
    &format!("127.0.0.1:{port}").parse().unwrap(),
    Duration::from_millis(500),
  ) else {
    return false;
  };
  let _ = stream.set_read_timeout(Some(Duration::from_millis(700)));
  if stream
    .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    .is_err()
  {
    return false;
  }
  let mut response = String::new();
  let _ = stream.read_to_string(&mut response);
  response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")
}

fn wait_for_health(port: u16, timeout: Duration) -> bool {
  let deadline = Instant::now() + timeout;
  while Instant::now() < deadline {
    if health_ok(port) {
      return true;
    }
    thread::sleep(Duration::from_millis(180));
  }
  false
}

fn open_log(path: &Path) -> Result<Stdio, String> {
  let file = OpenOptions::new()
    .create(true)
    .append(true)
    .open(path)
    .map_err(|e| format!("无法打开日志文件 {}：{e}", path.display()))?;
  Ok(Stdio::from(file))
}

#[cfg(windows)]
fn hide_console(command: &mut Command) {
  use std::os::windows::process::CommandExt;
  command.creation_flags(0x08000000);
}

#[cfg(not(windows))]
fn hide_console(_command: &mut Command) {}

fn start_backend(app: &tauri::AppHandle) -> Result<Backend, String> {
  let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;
  let app_root = resource_dir.join("app");
  let node_exe = resource_dir.join("node.exe");
  let server_entry = app_root.join("server").join("index.js");
  if !node_exe.exists() {
    return Err(format!("Node 运行时不存在：{}", node_exe.display()));
  }
  if !server_entry.exists() {
    return Err(format!("后端入口不存在：{}", server_entry.display()));
  }

  let data_dir = data_dir(app);
  let log_dir = data_dir.join("logs");
  fs::create_dir_all(&log_dir).map_err(|e| format!("无法创建数据目录：{e}"))?;
  let port = free_port()?;
  let url = format!("http://127.0.0.1:{port}");

  let mut command = Command::new(&node_exe);
  command
    .arg("--disable-warning=ExperimentalWarning")
    .arg(&server_entry)
    .current_dir(&app_root)
    .env("RUNBOOK_DESKTOP", "1")
    .env("RUNBOOK_HOST", "127.0.0.1")
    .env("RUNBOOK_PORT", port.to_string())
    .env("RUNBOOK_DATA_DIR", &data_dir)
    .env("RUNBOOK_LOG_FILE", log_dir.join("tauri-server.log"))
    .stdin(Stdio::null())
    .stdout(open_log(&log_dir.join("tauri-stdout.log"))?)
    .stderr(open_log(&log_dir.join("tauri-stderr.log"))?);
  hide_console(&mut command);

  let child = command
    .spawn()
    .map_err(|e| format!("无法启动内置 Node 服务：{e}"))?;
  if !wait_for_health(port, Duration::from_secs(30)) {
    return Err("内置 Node 服务在 30 秒内未就绪，请查看数据目录下的 logs".to_string());
  }
  Ok(Backend { child, url })
}

fn shutdown_backend(state: &BackendState) {
  let Some(mut backend) = state.0.lock().ok().and_then(|mut slot| slot.take()) else {
    return;
  };

  let client = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(3))
    .build();
  if let Ok(client) = client {
    if let Ok(response) = client.get(format!("{}/api/session", backend.url)).send() {
      if let Ok(body) = response.json::<Value>() {
        if let Some(token) = body.get("token").and_then(Value::as_str) {
          let _ = client
            .post(format!("{}/api/system/shutdown", backend.url))
            .header("x-runbook-token", token)
            .header("content-type", "application/json")
            .body("{}")
            .send();
        }
      }
    }
  }

  let deadline = Instant::now() + Duration::from_secs(5);
  while Instant::now() < deadline {
    if matches!(backend.child.try_wait(), Ok(Some(_))) {
      return;
    }
    thread::sleep(Duration::from_millis(150));
  }
  let _ = backend.child.kill();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let app = tauri::Builder::default()
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
      }
    }))
    .manage(BackendState::default())
    .setup(|app| {
      let backend = start_backend(app.handle())?;
      let url = backend.url.clone();
      *app.state::<BackendState>().0.lock().unwrap() = Some(backend);
      WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
        .title("DB-Runbook")
        .inner_size(1320.0, 860.0)
        .min_inner_size(980.0, 640.0)
        .build()?;
      Ok(())
    })
    .on_window_event(|window, event| {
      if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        shutdown_backend(&window.state::<BackendState>());
        // Tauri 在部分 Windows/WebView2 环境下会保留事件循环；
        // sidecar 已优雅停止后直接结束主进程，确保不会残留 PID。
        std::process::exit(0);
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building DB-Runbook");

  app.run(|app_handle, event| {
    if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
      shutdown_backend(&app_handle.state::<BackendState>());
    }
  });
}
