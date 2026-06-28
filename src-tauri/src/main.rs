// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use device_query::{DeviceQuery, DeviceState};
use fs2::FileExt;
use futures_util::StreamExt;
use reqwest::header::{CONTENT_LENGTH, CONTENT_RANGE, RANGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, CustomMenuItem, Manager, PhysicalPosition, PhysicalSize, SystemTray,
    SystemTrayEvent, SystemTrayMenu, SystemTrayMenuItem, WindowEvent,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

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

#[derive(Default)]
struct AsrServiceState {
    child: Mutex<Option<Child>>,
    download_in_progress: AtomicBool,
}

struct SingleInstanceGuard {
    _file: File,
}

#[derive(Clone)]
struct ModelFile {
    relative_path: &'static str,
    size: u64,
    sha256: &'static str,
    urls: &'static [&'static str],
}

#[derive(Serialize)]
struct AsrServiceStatus {
    model_ready: bool,
    service_ready: bool,
    download_in_progress: bool,
    asr_dir: String,
    model_dir: String,
    missing_files: Vec<String>,
    message: String,
}

#[derive(Clone, Serialize)]
struct AsrDownloadProgress {
    file: String,
    downloaded: u64,
    total: u64,
    percent: f64,
    source_index: usize,
    status: String,
}

const ASR_HEALTH_URL: &str = "http://127.0.0.1:7999/health";
const ASR_MODEL_FILES: &[ModelFile] = &[
    ModelFile {
        relative_path: "model/silero_vad.onnx",
        size: 643_854,
        sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
        urls: &[
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
            "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
            "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
        ],
    },
    ModelFile {
        relative_path: "model/tokens.txt",
        size: 340_949,
        sha256: "883c9f8569d40762dd4e8c9a389d17778098b873dd9fb5399f6ee431c7110106",
        urls: &[
            "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
            "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
            "https://ghproxy.net/https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
            "https://gh-proxy.com/https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
        ],
    },
    ModelFile {
        relative_path: "model/model.onnx",
        size: 937_617_369,
        sha256: "bfe1fd99e49d4fdbd96bec62aa6c3221757a7f10d06e008ba65b745271329176",
        urls: &[
            "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.onnx",
            "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.onnx",
            "https://ghproxy.net/https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.onnx",
            "https://gh-proxy.com/https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.onnx",
        ],
    },
];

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

#[tauri::command]
fn quit_app(app: AppHandle, state: tauri::State<'_, AsrServiceState>) {
    stop_asr_sidecar(&app, state.inner());
    app.exit(0);
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("无法读取文件 {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 1024 * 1024];

    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败 {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }

    Ok(hex_lower(&hasher.finalize()))
}

async fn sha256_file_background(path: PathBuf) -> Result<String, String> {
    tokio::task::spawn_blocking(move || sha256_file(&path))
        .await
        .map_err(|e| format!("模型校验任务失败: {e}"))?
}

fn is_valid_asr_dir(path: &Path) -> bool {
    path.join("senseVoice.exe").exists()
        && path.join("config.json").exists()
        && path.join("_internal").is_dir()
}

fn resolve_asr_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(path) = app.path_resolver().resolve_resource("asr/senseVoice") {
        if is_valid_asr_dir(&path) {
            return Ok(path);
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let installed_resource_path = exe_dir.join("resources").join("asr").join("senseVoice");
            if is_valid_asr_dir(&installed_resource_path) {
                return Ok(installed_resource_path);
            }
        }
    }

    let dev_path = std::env::current_dir()
        .map_err(|e| format!("无法获取当前目录: {e}"))?
        .join("src-tauri")
        .join("resources")
        .join("asr")
        .join("senseVoice");

    if is_valid_asr_dir(&dev_path) {
        return Ok(dev_path);
    }

    Err("未找到随包的 SenseVoice 运行目录".to_string())
}

fn model_file_path(asr_dir: &Path, model_file: &ModelFile) -> PathBuf {
    asr_dir.join(model_file.relative_path.replace('/', "\\"))
}

fn same_path(left: &Path, right: &Path) -> bool {
    let left = left.canonicalize().unwrap_or_else(|_| left.to_path_buf());
    let right = right.canonicalize().unwrap_or_else(|_| right.to_path_buf());
    left == right
}

fn legacy_asr_dirs(app: &AppHandle, target_asr_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    if let Some(path) = app.path_resolver().resolve_resource("asr/senseVoice") {
        if !same_path(&path, target_asr_dir) {
            dirs.push(path);
        }
    }

    if let Some(path) = app
        .path_resolver()
        .app_local_data_dir()
        .map(|dir| dir.join("asr").join("senseVoice"))
    {
        if !same_path(&path, target_asr_dir) && !dirs.iter().any(|dir| same_path(dir, &path)) {
            dirs.push(path);
        }
    }

    dirs
}

async fn migrate_existing_model_files(
    app: &AppHandle,
    target_asr_dir: &Path,
) -> Result<(), String> {
    for source_asr_dir in legacy_asr_dirs(app, target_asr_dir) {
        for model_file in ASR_MODEL_FILES {
            let source_path = model_file_path(&source_asr_dir, model_file);
            if !source_path.exists() {
                continue;
            }

            let source_size_ok = fs::metadata(&source_path)
                .map(|meta| meta.len() == model_file.size)
                .unwrap_or(false);
            if !source_size_ok
                || sha256_file_background(source_path.clone()).await? != model_file.sha256
            {
                continue;
            }

            let target_path = model_file_path(target_asr_dir, model_file);
            let target_ok = fs::metadata(&target_path)
                .map(|meta| meta.len() == model_file.size)
                .unwrap_or(false);
            if target_ok && sha256_file_background(target_path.clone()).await? == model_file.sha256
            {
                continue;
            }

            let parent = target_path
                .parent()
                .ok_or_else(|| format!("无效模型路径: {}", target_path.display()))?;
            fs::create_dir_all(parent)
                .map_err(|e| format!("无法创建模型目录 {}: {e}", parent.display()))?;
            fs::copy(&source_path, &target_path).map_err(|e| {
                format!(
                    "迁移模型文件失败 {} -> {}: {e}",
                    source_path.display(),
                    target_path.display()
                )
            })?;
        }
    }

    Ok(())
}

async fn migrate_existing_model_files_if_missing(
    app: &AppHandle,
    target_asr_dir: &Path,
) -> Result<(), String> {
    if missing_model_files(target_asr_dir).is_empty() {
        return Ok(());
    }

    migrate_existing_model_files(app, target_asr_dir).await
}

fn missing_model_files(asr_dir: &Path) -> Vec<String> {
    ASR_MODEL_FILES
        .iter()
        .filter_map(|model_file| {
            let path = model_file_path(asr_dir, model_file);
            if !path.exists() {
                return Some(model_file.relative_path.to_string());
            }

            match fs::metadata(&path) {
                Ok(meta) if meta.len() == model_file.size => None,
                _ => Some(model_file.relative_path.to_string()),
            }
        })
        .collect()
}

async fn health_ready() -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };

    match client.get(ASR_HEALTH_URL).send().await {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

fn build_asr_status(
    app: &AppHandle,
    state: &AsrServiceState,
    service_ready: bool,
    message: String,
) -> Result<AsrServiceStatus, String> {
    let asr_dir = resolve_asr_dir(app)?;
    let model_dir = asr_dir.join("model");
    let missing_files = missing_model_files(&asr_dir);

    Ok(AsrServiceStatus {
        model_ready: missing_files.is_empty(),
        service_ready,
        download_in_progress: state.download_in_progress.load(Ordering::Relaxed),
        asr_dir: asr_dir.display().to_string(),
        model_dir: model_dir.display().to_string(),
        missing_files,
        message,
    })
}

#[tauri::command]
async fn get_asr_service_status(
    app: AppHandle,
    state: tauri::State<'_, AsrServiceState>,
) -> Result<AsrServiceStatus, String> {
    let ready = health_ready().await;
    build_asr_status(&app, &state, ready, String::new())
}

fn emit_download_progress(app: &AppHandle, progress: AsrDownloadProgress) {
    let _ = app.emit_all("asr-download-progress", progress);
}

fn parse_content_range_total(value: &str) -> Option<u64> {
    value
        .rsplit_once('/')
        .and_then(|(_, total)| total.trim().parse::<u64>().ok())
}

fn response_declared_total_size(response: &reqwest::Response, resume_offset: u64) -> Option<u64> {
    if let Some(total) = response
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_content_range_total)
    {
        return Some(total);
    }

    response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .map(|length| length + resume_offset)
}

async fn download_one_model_file(
    app: &AppHandle,
    client: &reqwest::Client,
    asr_dir: &Path,
    model_file: &ModelFile,
) -> Result<(), String> {
    let final_path = model_file_path(asr_dir, model_file);

    if final_path.exists() {
        let size_ok = fs::metadata(&final_path)
            .map(|meta| meta.len() == model_file.size)
            .unwrap_or(false);
        if size_ok && sha256_file_background(final_path.clone()).await? == model_file.sha256 {
            return Ok(());
        }
    }

    let parent = final_path
        .parent()
        .ok_or_else(|| format!("无效模型路径: {}", final_path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("无法创建模型目录 {}: {e}", parent.display()))?;

    let temp_path = final_path.with_extension("part");
    let mut last_error = String::new();

    'sources: for (source_index, url) in model_file.urls.iter().enumerate() {
        let mut resume_offset = fs::metadata(&temp_path).map(|meta| meta.len()).unwrap_or(0);
        if resume_offset == model_file.size {
            emit_download_progress(
                app,
                AsrDownloadProgress {
                    file: model_file.relative_path.to_string(),
                    downloaded: model_file.size,
                    total: model_file.size,
                    percent: 100.0,
                    source_index,
                    status: "validating".to_string(),
                },
            );

            let hash = sha256_file_background(temp_path.clone()).await?;
            if hash == model_file.sha256 {
                emit_download_progress(
                    app,
                    AsrDownloadProgress {
                        file: model_file.relative_path.to_string(),
                        downloaded: model_file.size,
                        total: model_file.size,
                        percent: 100.0,
                        source_index,
                        status: "installing".to_string(),
                    },
                );

                fs::rename(&temp_path, &final_path)
                    .or_else(|_| {
                        fs::copy(&temp_path, &final_path)?;
                        fs::remove_file(&temp_path)
                    })
                    .map_err(|e| format!("移动模型文件失败 {}: {e}", final_path.display()))?;

                emit_download_progress(
                    app,
                    AsrDownloadProgress {
                        file: model_file.relative_path.to_string(),
                        downloaded: model_file.size,
                        total: model_file.size,
                        percent: 100.0,
                        source_index,
                        status: "done".to_string(),
                    },
                );
                return Ok(());
            }

            emit_download_progress(
                app,
                AsrDownloadProgress {
                    file: model_file.relative_path.to_string(),
                    downloaded: model_file.size,
                    total: model_file.size,
                    percent: 100.0,
                    source_index,
                    status: "hash_failed".to_string(),
                },
            );
            let _ = fs::remove_file(&temp_path);
            resume_offset = 0;
        } else if resume_offset > model_file.size {
            let _ = fs::remove_file(&temp_path);
            resume_offset = 0;
        }

        emit_download_progress(
            app,
            AsrDownloadProgress {
                file: model_file.relative_path.to_string(),
                downloaded: resume_offset,
                total: model_file.size,
                percent: (resume_offset as f64 / model_file.size as f64 * 100.0).min(100.0),
                source_index,
                status: if resume_offset > 0 {
                    "resuming"
                } else {
                    "starting"
                }
                .to_string(),
            },
        );

        let mut request = client.get(*url);
        if resume_offset > 0 {
            request = request.header(RANGE, format!("bytes={resume_offset}-"));
        }

        let response = match request.send().await {
            Ok(response) => response,
            Err(e) => {
                last_error = format!("{url}: {e}");
                continue;
            }
        };

        if resume_offset > 0 && response.status() == reqwest::StatusCode::OK {
            resume_offset = 0;
        } else if resume_offset > 0 && response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            last_error = format!("{url}: 服务器不支持断点续传，HTTP {}", response.status());
            continue;
        }

        if !response.status().is_success() {
            last_error = format!("{url}: HTTP {}", response.status());
            continue;
        }

        if let Some(total_size) = response_declared_total_size(&response, resume_offset) {
            if total_size != model_file.size {
                last_error = format!(
                    "{url}: 源文件大小不一致，期望 {} 字节，源声明 {} 字节",
                    model_file.size, total_size
                );
                if resume_offset > 0 {
                    let _ = fs::remove_file(&temp_path);
                }
                continue;
            }
        }

        let mut file: Box<dyn Write + Send> = if resume_offset > 0 {
            Box::new(
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&temp_path)
                    .map_err(|e| format!("无法继续写入 {}: {e}", temp_path.display()))?,
            )
        } else {
            Box::new(
                File::create(&temp_path)
                    .map_err(|e| format!("无法写入 {}: {e}", temp_path.display()))?,
            )
        };
        let mut stream = response.bytes_stream();
        let mut downloaded = resume_offset;
        let mut last_emit = Instant::now();

        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(e) => {
                    last_error = format!("{url}: 下载中断: {e}");
                    continue 'sources;
                }
            };

            file.write_all(&chunk)
                .map_err(|e| format!("写入模型文件失败 {}: {e}", temp_path.display()))?;
            downloaded += chunk.len() as u64;

            if last_emit.elapsed() >= Duration::from_millis(250) {
                emit_download_progress(
                    app,
                    AsrDownloadProgress {
                        file: model_file.relative_path.to_string(),
                        downloaded,
                        total: model_file.size,
                        percent: (downloaded as f64 / model_file.size as f64 * 100.0).min(100.0),
                        source_index,
                        status: "downloading".to_string(),
                    },
                );
                last_emit = Instant::now();
            }
        }

        file.flush()
            .map_err(|e| format!("刷新模型文件失败 {}: {e}", temp_path.display()))?;
        drop(file);

        if downloaded != model_file.size {
            last_error = format!(
                "{url}: 文件大小不一致，期望 {} 字节，实际 {} 字节",
                model_file.size, downloaded
            );
            let _ = fs::remove_file(&temp_path);
            continue;
        }

        emit_download_progress(
            app,
            AsrDownloadProgress {
                file: model_file.relative_path.to_string(),
                downloaded,
                total: model_file.size,
                percent: 100.0,
                source_index,
                status: "validating".to_string(),
            },
        );

        let hash = sha256_file_background(temp_path.clone()).await?;
        if hash != model_file.sha256 {
            last_error = format!(
                "{url}: SHA-256 校验失败，期望 {}，实际 {}",
                model_file.sha256, hash
            );
            emit_download_progress(
                app,
                AsrDownloadProgress {
                    file: model_file.relative_path.to_string(),
                    downloaded,
                    total: model_file.size,
                    percent: 100.0,
                    source_index,
                    status: "hash_failed".to_string(),
                },
            );
            let _ = fs::remove_file(&temp_path);
            continue;
        }

        emit_download_progress(
            app,
            AsrDownloadProgress {
                file: model_file.relative_path.to_string(),
                downloaded,
                total: model_file.size,
                percent: 100.0,
                source_index,
                status: "installing".to_string(),
            },
        );

        fs::rename(&temp_path, &final_path)
            .or_else(|_| {
                fs::copy(&temp_path, &final_path)?;
                fs::remove_file(&temp_path)
            })
            .map_err(|e| format!("移动模型文件失败 {}: {e}", final_path.display()))?;

        emit_download_progress(
            app,
            AsrDownloadProgress {
                file: model_file.relative_path.to_string(),
                downloaded,
                total: model_file.size,
                percent: 100.0,
                source_index,
                status: "done".to_string(),
            },
        );
        return Ok(());
    }

    Err(format!(
        "下载 {} 失败，最后错误：{}",
        model_file.relative_path, last_error
    ))
}

#[tauri::command]
async fn download_asr_model(
    app: AppHandle,
    state: tauri::State<'_, AsrServiceState>,
) -> Result<AsrServiceStatus, String> {
    if state
        .download_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        loop {
            let status = build_asr_status(
                &app,
                &state,
                health_ready().await,
                "模型正在下载中".to_string(),
            )?;
            if status.model_ready || !status.download_in_progress {
                return Ok(status);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    let result = async {
        let asr_dir = resolve_asr_dir(&app)?;
        migrate_existing_model_files_if_missing(&app, &asr_dir).await?;
        let model_dir = asr_dir.join("model");
        fs::create_dir_all(&model_dir)
            .map_err(|e| format!("无法创建模型目录 {}: {e}", model_dir.display()))?;

        let probe = model_dir.join(".write_test");
        match File::create(&probe).and_then(|mut file| file.write_all(b"ok")) {
            Ok(_) => {
                let _ = fs::remove_file(probe);
            }
            Err(e) => {
                return Err(format!(
                    "模型目录不可写：{}。请将应用安装到用户目录，或以管理员身份运行后重试。原始错误：{e}",
                    model_dir.display()
                ));
            }
        }

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(60 * 60))
            .build()
            .map_err(|e| format!("创建下载客户端失败: {e}"))?;

        for model_file in ASR_MODEL_FILES {
            download_one_model_file(&app, &client, &asr_dir, model_file).await?;
        }

        build_asr_status(&app, &state, health_ready().await, "模型下载完成".to_string())
    }
    .await;

    state.download_in_progress.store(false, Ordering::SeqCst);
    result
}

fn sidecar_log_file(app: &AppHandle, name: &str) -> Option<File> {
    let dir = app.path_resolver().app_log_dir()?;
    if fs::create_dir_all(&dir).is_err() {
        return None;
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(name))
        .ok()
}

async fn wait_for_health(timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if health_ready().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    false
}

/// Returns the path to the PID file used to track the sidecar process.
fn sidecar_pid_file(app: &AppHandle) -> Option<PathBuf> {
    app.path_resolver()
        .app_local_data_dir()
        .map(|dir| dir.join("sensevoice.pid"))
}

/// Persists the sidecar PID so a subsequent launch can detect and kill
/// an orphaned process left behind by a previous crash.
fn write_sidecar_pid(app: &AppHandle, pid: u32) {
    if let Some(path) = sidecar_pid_file(app) {
        let _ = fs::write(&path, pid.to_string());
    }
}

/// Reads the last-known sidecar PID from the PID file (if any).
fn read_sidecar_pid(app: &AppHandle) -> Option<u32> {
    let path = sidecar_pid_file(app)?;
    fs::read_to_string(&path)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
}

/// Forcefully terminates a process by PID.
fn kill_process_by_pid(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(&["/F", "/PID", &pid.to_string()]);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
    Command::new("kill")
            .args(&["-9", &pid.to_string()])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
}

/// Kills an orphaned sidecar process (if any) and removes the stale PID file.
fn kill_orphaned_sidecar(app: &AppHandle) {
    if let Some(pid) = read_sidecar_pid(app) {
        kill_process_by_pid(pid);
    }
    if let Some(path) = sidecar_pid_file(app) {
        let _ = fs::remove_file(path);
    }
}

#[tauri::command]
async fn ensure_asr_service(
    app: AppHandle,
    state: tauri::State<'_, AsrServiceState>,
) -> Result<AsrServiceStatus, String> {
    if health_ready().await {
        // Check whether we actually own the running sidecar process.
        // If the previous Tauri instance crashed, senseVoice.exe may still
        // be alive (orphan) responding to /health, but we have no handle
        // to manage it. In that case, kill the orphan and respawn our own.
        let owns_child = state
            .child
            .lock()
            .map(|mut guard| {
                guard
                    .as_mut()
                    .map_or(false, |child| matches!(child.try_wait(), Ok(None)))
            })
            .unwrap_or(false);

        if owns_child {
            return build_asr_status(&app, &state, true, "识别服务已运行".to_string());
        }

        // Orphan detected — kill it and wait for the port to free up.
        kill_orphaned_sidecar(&app);
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !health_ready().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        // Fall through to spawn our own child.
    }

    let asr_dir = resolve_asr_dir(&app)?;
    migrate_existing_model_files_if_missing(&app, &asr_dir).await?;
    let missing = missing_model_files(&asr_dir);
    if !missing.is_empty() {
        return Ok(AsrServiceStatus {
            model_ready: false,
            service_ready: false,
            download_in_progress: state.download_in_progress.load(Ordering::Relaxed),
            asr_dir: asr_dir.display().to_string(),
            model_dir: asr_dir.join("model").display().to_string(),
            missing_files: missing,
            message: "首次使用需要下载 SenseVoice 模型".to_string(),
        });
    }

    {
        let mut child_guard = state
            .child
            .lock()
            .map_err(|_| "无法锁定 ASR sidecar 状态".to_string())?;

        if let Some(child) = child_guard.as_mut() {
            match child.try_wait() {
                Ok(None) => {}
                Ok(Some(_)) | Err(_) => {
                    *child_guard = None;
                }
            }
        }

        if child_guard.is_none() {
            let exe = asr_dir.join("senseVoice.exe");
            if !exe.exists() {
                return Err(format!("未找到 SenseVoice 可执行文件：{}", exe.display()));
            }

            let stdout = sidecar_log_file(&app, "sensevoice-stdout.log")
                .map(Stdio::from)
                .unwrap_or_else(Stdio::null);
            let stderr = sidecar_log_file(&app, "sensevoice-stderr.log")
                .map(Stdio::from)
                .unwrap_or_else(Stdio::null);

            let mut command = Command::new(exe);
            command
                .arg("--server")
                .current_dir(&asr_dir)
                .stdout(stdout)
                .stderr(stderr);
            #[cfg(windows)]
            {
                command.creation_flags(0x08000000);
            }

            let child = command
                .spawn()
                .map_err(|e| format!("启动 SenseVoice 服务失败：{e}"))?;
            write_sidecar_pid(&app, child.id());
            *child_guard = Some(child);
        }
    }

    if !wait_for_health(Duration::from_secs(60)).await {
        return Err("SenseVoice 服务启动超时，请查看日志或确认端口 7999 未被占用".to_string());
    }

    build_asr_status(&app, &state, true, "识别服务已启动".to_string())
}

fn stop_asr_sidecar(app: &AppHandle, state: &AsrServiceState) {
    if let Ok(mut child_guard) = state.child.lock() {
        if let Some(mut child) = child_guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if let Some(path) = sidecar_pid_file(app) {
        let _ = fs::remove_file(path);
    }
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

fn acquire_single_instance_guard(app: &AppHandle) -> Result<SingleInstanceGuard, String> {
    let dir = app
        .path_resolver()
        .app_local_data_dir()
        .ok_or_else(|| "无法获取应用数据目录".to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录 {}: {e}", dir.display()))?;

    let lock_path = dir.join("app.lock");
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("无法打开应用锁文件 {}: {e}", lock_path.display()))?;

    file.try_lock_exclusive()
        .map_err(|_| "胶囊语音助手已在运行".to_string())?;

    Ok(SingleInstanceGuard { _file: file })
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
                        let state = app.state::<AsrServiceState>();
                        stop_asr_sidecar(app, state.inner());
                        app.exit(0);
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn hex_lower_formats_bytes() {
        assert_eq!(hex_lower(&[0xab, 0xcd]), "abcd");
        assert_eq!(hex_lower(&[]), "");
    }

    #[test]
    fn point_in_rect_detects_hits() {
        let rect = InteractiveRect {
            left: 0.0,
            top: 0.0,
            right: 10.0,
            bottom: 10.0,
        };
        assert!(point_in_rect(5.0, 5.0, &rect));
        assert!(point_in_rect(0.0, 10.0, &rect));
        assert!(!point_in_rect(10.1, 5.0, &rect));
        assert!(!point_in_rect(5.0, -0.1, &rect));
    }

    #[test]
    fn parse_content_range_total_reads_total_size() {
        assert_eq!(
            parse_content_range_total("bytes 0-999/1000"),
            Some(1000)
        );
        assert_eq!(parse_content_range_total("invalid"), None);
    }

    #[test]
    fn model_file_path_uses_platform_separator() {
        let asr_dir = PathBuf::from(r"C:\asr\senseVoice");
        let model_file = &ASR_MODEL_FILES[1];
        assert_eq!(
            model_file_path(&asr_dir, model_file),
            PathBuf::from(r"C:\asr\senseVoice\model\tokens.txt")
        );
    }

    #[test]
    fn is_valid_asr_dir_checks_runtime_layout() {
        let base = std::env::temp_dir().join(format!("asr-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        fs::create_dir_all(&base).unwrap();
        assert!(!is_valid_asr_dir(&base));

        fs::write(base.join("senseVoice.exe"), b"").unwrap();
        fs::write(base.join("config.json"), b"{}").unwrap();
        fs::create_dir(base.join("_internal")).unwrap();
        assert!(is_valid_asr_dir(&base));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn missing_model_files_detects_absent_and_wrong_size() {
        let base = std::env::temp_dir().join(format!("asr-missing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("model")).unwrap();

        let missing = missing_model_files(&base);
        assert_eq!(missing.len(), ASR_MODEL_FILES.len());

        let tokens = &ASR_MODEL_FILES[1];
        let path = model_file_path(&base, tokens);
        fs::write(&path, vec![0u8; tokens.size as usize]).unwrap();

        let missing_after_tokens = missing_model_files(&base);
        assert!(!missing_after_tokens.iter().any(|file| file == tokens.relative_path));
        assert_eq!(missing_after_tokens.len(), ASR_MODEL_FILES.len() - 1);

        fs::write(&path, b"too-small").unwrap();
        assert!(missing_model_files(&base)
            .iter()
            .any(|file| file == tokens.relative_path));

        let _ = fs::remove_dir_all(&base);
    }
}

fn main() {
    let tray = create_tray();

    let app = tauri::Builder::default()
        .manage(HitTestState::default())
        .manage(AsrServiceState::default())
        .system_tray(tray)
        .on_system_tray_event(handle_tray_event)
        .setup(|app: &mut tauri::App| {
            match acquire_single_instance_guard(&app.handle()) {
                Ok(guard) => {
                    app.manage(guard);
                }
                Err(_) => {
                    std::process::exit(0);
                }
            }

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
            get_asr_service_status,
            download_asr_model,
            ensure_asr_service,
            update_interactive_regions,
            set_interaction_lock,
            quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            let state = app_handle.state::<AsrServiceState>();
            stop_asr_sidecar(app_handle, state.inner());
        }
        _ => {}
    });
}
