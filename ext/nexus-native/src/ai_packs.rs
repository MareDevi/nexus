//! Managed AI frame-interpolation pack downloader, verifier, and lifecycle manager.
//!
//! Fetches version-pinned `manifest.json` from GitHub Releases (with optional mirror/proxy
//! prefix), downloads runtime/backend/model `.tar.gz` archives with HTTP Range resume,
//! verifies SHA256 checksums, and atomically extracts them into `<data_dir>/ai-packs/`.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use flate2::read::GzDecoder;
use nexus_diagnostics::{Event, record};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use sha2::{Digest, Sha256};
use tar::Archive;

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/MareDevi/nexus/releases/download/ai-packs-latest/manifest.json";

const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackArtifact {
    pub filename: String,
    pub url: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformPacks {
    pub runtime: PackArtifact,
    pub backends: HashMap<String, PackArtifact>,
    pub models: HashMap<String, PackArtifact>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackManifest {
    pub version: String,
    pub platforms: HashMap<String, PlatformPacks>,
}

#[derive(Debug, Clone)]
struct InstallStatus {
    state: String,
    progress: f64,
    downloaded_bytes: u64,
    total_bytes: u64,
    current_pack: String,
    error: String,
}

impl Default for InstallStatus {
    fn default() -> Self {
        Self {
            state: "idle".to_owned(),
            progress: 0.0,
            downloaded_bytes: 0,
            total_bytes: 0,
            current_pack: String::new(),
            error: String::new(),
        }
    }
}

static STATUS: LazyLock<Mutex<InstallStatus>> = LazyLock::new(|| Mutex::new(InstallStatus::default()));
static ACTIVE: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);

pub fn current_platform_key() -> &'static str {
    if cfg!(windows) {
        "windows-x64"
    } else {
        "linux-x86_64"
    }
}

pub fn resolve_ai_packs_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg).join("nexus").join("ai-packs");
        }
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home).join(".local/share/nexus/ai-packs");
        }
    }
    #[cfg(windows)]
    {
        if let Ok(app_data) = std::env::var("LOCALAPPDATA")
            && !app_data.trim().is_empty()
        {
            return PathBuf::from(app_data).join("Nexus").join("ai-packs");
        }
    }
    std::env::temp_dir().join("nexus-ai-packs")
}

/// Applies an optional mirror/proxy prefix (e.g. `https://ghproxy.net/`) to a URL.
pub fn apply_mirror_prefix(url: &str, mirror_prefix: &str) -> String {
    let trimmed = mirror_prefix.trim();
    if trimmed.is_empty() {
        return url.to_owned();
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return url.to_owned();
    }
    let normalized = trimmed.trim_end_matches('/');
    format!("{normalized}/{url}")
}

pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("open file for sha256 failed: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read file for sha256 failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        total = total.saturating_add(dir_size_bytes(&entry.path()));
    }
    total
}

fn extract_tar_gz_atomic(archive_path: &Path, target_dir: &Path, staging_root: &Path) -> Result<(), String> {
    let stage_dir = staging_root.join(format!(
        "extract-{}",
        target_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("pack")
    ));
    let _ = fs::remove_dir_all(&stage_dir);
    fs::create_dir_all(&stage_dir).map_err(|e| format!("create extract staging failed: {e}"))?;

    let file = File::open(archive_path).map_err(|e| format!("open archive failed: {e}"))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);
    let entries = archive
        .entries()
        .map_err(|e| format!("read tar entries failed: {e}"))?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("tar entry error: {e}"))?;
        let rel_path = entry
            .path()
            .map_err(|e| format!("tar entry path error: {e}"))?
            .into_owned();
        if rel_path.is_absolute()
            || rel_path
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
        {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(format!("unsafe archive entry path: {}", rel_path.display()));
        }
        let dest = stage_dir.join(&rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create parent dir failed: {e}"))?;
        }
        entry
            .unpack(&dest)
            .map_err(|e| format!("unpack {} failed: {e}", rel_path.display()))?;
    }

    // A legacy script-only archive must never replace a working private runtime.
    if target_dir.ends_with("runtime")
        && !stage_dir.join("python.exe").is_file()
        && !stage_dir.join("bin/python3").is_file()
    {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err("此扩展包缺少独立运行环境，请更新扩展包下载源或稍后重试".to_owned());
    }

    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create target parent failed: {e}"))?;
    }
    let backup_dir = staging_root.join("backup-old");
    let _ = fs::remove_dir_all(&backup_dir);
    let had_existing = target_dir.exists();
    if had_existing {
        fs::rename(target_dir, &backup_dir)
            .map_err(|e| format!("move existing target to backup failed: {e}"))?;
    }
    if let Err(err) = fs::rename(&stage_dir, target_dir) {
        if had_existing {
            let _ = fs::rename(&backup_dir, target_dir);
        }
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(format!("swap extracted pack into place failed: {err}"));
    }
    let _ = fs::remove_dir_all(&backup_dir);
    Ok(())
}

fn download_with_resume(
    agent: &ureq::Agent,
    url: &str,
    part_path: &Path,
    base_downloaded: u64,
    total_bytes: u64,
    pack_label: &str,
) -> Result<u64, String> {
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create part dir failed: {e}"))?;
    }
    let existing_len = fs::metadata(part_path).map(|m| m.len()).unwrap_or(0);

    let mut req = agent.get(url);
    if existing_len > 0 {
        req = req.header("Range", &format!("bytes={existing_len}-"));
    }
    let resp = req
        .call()
        .map_err(|e| format!("download {pack_label} failed: {e}"))?;

    let status = resp.status().as_u16();
    let (mut file, mut written) = if status == 206 && existing_len > 0 {
        let f = OpenOptions::new()
            .append(true)
            .open(part_path)
            .map_err(|e| format!("open part file for resume failed: {e}"))?;
        (f, existing_len)
    } else {
        let f = File::create(part_path)
            .map_err(|e| format!("create part file failed: {e}"))?;
        (f, 0u64)
    };

    let mut reader = resp.into_body().into_reader();
    let mut buf = [0u8; DOWNLOAD_CHUNK_BYTES];
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            return Err("cancelled".to_owned());
        }
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("read stream for {pack_label} failed: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("write part file for {pack_label} failed: {e}"))?;
        written = written.saturating_add(n as u64);

        if let Ok(mut st) = STATUS.lock() {
            let overall = base_downloaded.saturating_add(written);
            st.downloaded_bytes = overall;
            st.progress = if total_bytes > 0 {
                (overall as f64 / total_bytes as f64).clamp(0.0, 1.0)
            } else {
                0.0
            };
        }
    }
    file.flush()
        .map_err(|e| format!("flush part file failed: {e}"))?;
    Ok(written)
}

fn update_status(f: impl FnOnce(&mut InstallStatus)) {
    if let Ok(mut st) = STATUS.lock() {
        f(&mut st);
    }
}

fn run_install_pipeline(
    packs_dir: &Path,
    platform_key: &str,
    backend: &str,
    include_high_model: bool,
    manifest_url: &str,
    mirror_prefix: &str,
) -> Result<(), String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(300)))
        .build()
        .new_agent();

    record(
        Event::log(
            "rife",
            "info",
            format!("开始安装 AI 扩展包 (platform={platform_key}, backend={backend})"),
        )
        .with_code("rife.pack_install_start"),
    );

    let resolved_manifest_url = apply_mirror_prefix(manifest_url, mirror_prefix);
    let manifest_body = agent
        .get(&resolved_manifest_url)
        .call()
        .map_err(|e| format!("fetch manifest failed: {e}"))?
        .into_body()
        .read_to_string()
        .map_err(|e| format!("read manifest body failed: {e}"))?;

    let manifest: PackManifest = serde_json::from_str(&manifest_body)
        .map_err(|e| format!("parse manifest.json failed: {e}"))?;

    let platform = manifest
        .platforms
        .get(platform_key)
        .ok_or_else(|| format!("manifest has no packs for platform {platform_key}"))?;

    let backend_pack = platform
        .backends
        .get(backend)
        .ok_or_else(|| format!("manifest has no backend pack for {backend}"))?;

    let lite_model = platform
        .models
        .get("rife-v4.22-lite")
        .ok_or_else(|| "manifest missing rife-v4.22-lite model pack".to_owned())?;

    let mut plan: Vec<(String, PackArtifact, PathBuf)> = vec![
        (
            "runtime".to_owned(),
            platform.runtime.clone(),
            packs_dir.join("runtime"),
        ),
        (
            format!("backend-{backend}"),
            backend_pack.clone(),
            packs_dir.join("backends").join(backend),
        ),
        (
            "models-rife-lite".to_owned(),
            lite_model.clone(),
            packs_dir.join("models/rife-v4.22-lite"),
        ),
    ];

    if include_high_model
        && let Some(high_model) = platform.models.get("rife-v4.26")
    {
        plan.push((
            "models-rife-hq".to_owned(),
            high_model.clone(),
            packs_dir.join("models/rife-v4.26"),
        ));
    }

    let total_bytes: u64 = plan.iter().map(|(_, a, _)| a.size_bytes).sum();
    update_status(|st| {
        st.total_bytes = total_bytes;
    });

    let staging_root = packs_dir.join(".staging");
    fs::create_dir_all(&staging_root).map_err(|e| format!("create staging dir failed: {e}"))?;

    let mut completed_bytes = 0u64;
    for (label, artifact, target_dir) in plan {
        if CANCEL.load(Ordering::Relaxed) {
            return Err("cancelled".to_owned());
        }
        update_status(|st| {
            st.state = "downloading".to_owned();
            st.current_pack = label.clone();
        });

        let part_path = staging_root.join(format!("{}.part", artifact.filename));
        let download_url = apply_mirror_prefix(&artifact.url, mirror_prefix);
        let written = download_with_resume(
            &agent,
            &download_url,
            &part_path,
            completed_bytes,
            total_bytes,
            &label,
        )?;
        completed_bytes = completed_bytes.saturating_add(written);

        update_status(|st| {
            st.state = "verifying".to_owned();
            st.current_pack = label.clone();
        });
        let actual_sha = compute_file_sha256(&part_path)?;
        if !actual_sha.eq_ignore_ascii_case(artifact.sha256.trim()) {
            let _ = fs::remove_file(&part_path);
            return Err(format!(
                "SHA256 mismatch for {label}: expected {}, got {actual_sha}",
                artifact.sha256
            ));
        }

        update_status(|st| {
            st.state = "extracting".to_owned();
            st.current_pack = label.clone();
        });
        extract_tar_gz_atomic(&part_path, &target_dir, &staging_root)?;
        let _ = fs::remove_file(&part_path);
        record(
            Event::log("rife", "info", format!("AI 扩展包组件已校验并安装: {label}"))
                .with_code("rife.pack_extracted"),
        );
    }

    let _ = fs::remove_dir_all(&staging_root);
    record(
        Event::log(
            "rife",
            "info",
            format!("AI 扩展包安装完成 (backend={backend}, bytes={total_bytes})"),
        )
        .with_code("rife.pack_install_done"),
    );
    update_status(|st| {
        st.state = "ready".to_owned();
        st.progress = 1.0;
        st.downloaded_bytes = total_bytes;
        st.current_pack.clear();
        st.error.clear();
    });
    Ok(())
}

/// Managed AI frame-interpolation pack downloader, verifier, and cache lifecycle manager.
#[module]
pub struct AiPackManager;

#[module]
impl AiPackManager {
    /// Returns live download/install status and disk usage under `<data_dir>/ai-packs/`.
    pub fn get_status() -> String {
        let packs_dir = resolve_ai_packs_dir();
        let disk_usage = dir_size_bytes(&packs_dir);
        let cache_usage = dir_size_bytes(&packs_dir.join("cache"));
        let st = STATUS
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|e| e.into_inner().clone());
        json!({
            "state": st.state,
            "progress": st.progress,
            "downloadedBytes": st.downloaded_bytes,
            "totalBytes": st.total_bytes,
            "currentPack": st.current_pack,
            "error": st.error,
            "diskUsageBytes": disk_usage,
            "cacheUsageBytes": cache_usage,
        })
        .to_string()
    }

    /// Starts background download, SHA256 verification, and atomic extraction of AI packs.
    pub fn install_packs(args_json: String) -> String {
        if ACTIVE.swap(true, Ordering::SeqCst) {
            return json!({ "ok": false, "started": false, "detail": "install already in progress" })
                .to_string();
        }
        CANCEL.store(false, Ordering::SeqCst);

        let parsed: JsonValue = serde_json::from_str(&args_json).unwrap_or(JsonValue::Null);
        let backend = parsed
            .get("backend")
            .and_then(JsonValue::as_str)
            .unwrap_or("vsncnn")
            .trim()
            .to_owned();
        let include_high_model = parsed
            .get("includeHighModel")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false);
        let manifest_url = parsed
            .get("manifestUrl")
            .and_then(JsonValue::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(DEFAULT_MANIFEST_URL)
            .to_owned();
        let mirror_prefix = parsed
            .get("mirrorPrefix")
            .and_then(JsonValue::as_str)
            .unwrap_or("")
            .to_owned();

        update_status(|st| {
            st.state = "downloading".to_owned();
            st.current_pack = "manifest".to_owned();
            st.progress = 0.0;
            st.downloaded_bytes = 0;
            st.total_bytes = 0;
            st.error.clear();
        });

        thread::spawn(move || {
            let packs_dir = resolve_ai_packs_dir();
            let res = run_install_pipeline(
                &packs_dir,
                current_platform_key(),
                &backend,
                include_high_model,
                &manifest_url,
                &mirror_prefix,
            );
            if let Err(err) = res {
                if err != "cancelled" {
                    record(
                        Event::log("rife", "error", format!("AI 扩展包安装失败 (backend={backend})"))
                            .with_code("rife.pack_install_failed")
                            .with_error(&err),
                    );
                }
                update_status(|st| {
                    st.state = if err == "cancelled" {
                        "idle".to_owned()
                    } else {
                        "error".to_owned()
                    };
                    st.error = if err == "cancelled" { String::new() } else { err };
                });
            }
            ACTIVE.store(false, Ordering::SeqCst);
        });

        json!({ "ok": true, "started": true, "detail": "" }).to_string()
    }

    /// Signals any active pack download to cancel cleanly.
    pub fn cancel_install() -> bool {
        CANCEL.store(true, Ordering::SeqCst);
        true
    }

    /// Clears persisted engine/graph cache for a specific backend or all backends.
    pub fn clear_engine_cache(backend: String) -> String {
        let packs_dir = resolve_ai_packs_dir();
        let target = if backend.trim().is_empty() || backend.trim() == "all" {
            packs_dir.join("cache")
        } else {
            let clean: String = backend
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            packs_dir.join("cache").join(clean)
        };
        let freed = dir_size_bytes(&target);
        if target.exists()
            && let Err(err) = fs::remove_dir_all(&target)
        {
            return json!({ "ok": false, "freedBytes": 0, "detail": err.to_string() }).to_string();
        }
        record(
            Event::log("rife", "info", format!("已清理 AI 引擎缓存 (freed={freed}B)"))
                .with_code("rife.cache_cleared"),
        );
        json!({ "ok": true, "freedBytes": freed, "detail": "" }).to_string()
    }

    /// Removes all installed AI packs, models, and caches from `<data_dir>/ai-packs/`.
    pub fn uninstall_packs() -> String {
        CANCEL.store(true, Ordering::SeqCst);
        let packs_dir = resolve_ai_packs_dir();
        let freed = dir_size_bytes(&packs_dir);
        if packs_dir.exists()
            && let Err(err) = fs::remove_dir_all(&packs_dir)
        {
            return json!({ "ok": false, "freedBytes": 0, "detail": err.to_string() }).to_string();
        }
        update_status(|st| {
            *st = InstallStatus::default();
        });
        record(
            Event::log("rife", "info", format!("已卸载 AI 扩展包 (freed={freed}B)"))
                .with_code("rife.packs_uninstalled"),
        );
        json!({ "ok": true, "freedBytes": freed, "detail": "" }).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::BufRead;
    use std::net::TcpListener;
    use tar::Builder;

    fn make_tar_gz_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut tar = Builder::new(&mut gz);
            for (name, data) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                tar.append_data(&mut header, *name, *data).unwrap();
            }
            tar.finish().unwrap();
        }
        gz.finish().unwrap()
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut hex = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        hex
    }

    #[test]
    fn mirror_prefix_rewrites_only_valid_http_prefixes() {
        assert_eq!(
            apply_mirror_prefix("https://github.com/a/b", ""),
            "https://github.com/a/b"
        );
        assert_eq!(
            apply_mirror_prefix("https://github.com/a/b", "https://mirror.example.com/"),
            "https://mirror.example.com/https://github.com/a/b"
        );
        assert_eq!(
            apply_mirror_prefix("https://github.com/a/b", "not-a-url"),
            "https://github.com/a/b"
        );
    }

    #[test]
    fn install_pipeline_downloads_verifies_sha256_and_extracts_atomically() {
        let runtime_tgz = make_tar_gz_bytes(&[
            ("vsmlrt.py", b"# vsmlrt mock\n"),
            ("bin/python3", b"mock"),
        ]);
        let backend_tgz = make_tar_gz_bytes(&[("libvstrt.so", b"ELF-mock")]);
        let model_tgz = make_tar_gz_bytes(&[("rife_v4.22_lite.onnx", b"ONNX-mock")]);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");

        let manifest = PackManifest {
            version: "2026.12.28".to_owned(),
            platforms: HashMap::from([(
                "linux-x86_64".to_owned(),
                PlatformPacks {
                    runtime: PackArtifact {
                        filename: "vs-runtime.tar.gz".to_owned(),
                        url: format!("{base_url}/runtime.tar.gz"),
                        sha256: sha256_hex(&runtime_tgz),
                        size_bytes: runtime_tgz.len() as u64,
                    },
                    backends: HashMap::from([(
                        "vstrt".to_owned(),
                        PackArtifact {
                            filename: "backend-vstrt.tar.gz".to_owned(),
                            url: format!("{base_url}/backend.tar.gz"),
                            sha256: sha256_hex(&backend_tgz),
                            size_bytes: backend_tgz.len() as u64,
                        },
                    )]),
                    models: HashMap::from([(
                        "rife-v4.22-lite".to_owned(),
                        PackArtifact {
                            filename: "model-lite.tar.gz".to_owned(),
                            url: format!("{base_url}/model.tar.gz"),
                            sha256: sha256_hex(&model_tgz),
                            size_bytes: model_tgz.len() as u64,
                        },
                    )]),
                },
            )]),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();

        let server = thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                // Drain headers
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap() > 0 {
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    line.clear();
                }
                let body: &[u8] = if request_line.contains("/manifest.json") {
                    &manifest_bytes
                } else if request_line.contains("/runtime.tar.gz") {
                    &runtime_tgz
                } else if request_line.contains("/backend.tar.gz") {
                    &backend_tgz
                } else {
                    &model_tgz
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).unwrap();
                stream.write_all(body).unwrap();
            }
        });

        let tmp = std::env::temp_dir().join(format!("nexus-ai-packs-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);

        let res = run_install_pipeline(
            &tmp,
            "linux-x86_64",
            "vstrt",
            false,
            &format!("{base_url}/manifest.json"),
            "",
        );
        server.join().unwrap();
        assert!(res.is_ok(), "install failed: {res:?}");
        assert!(tmp.join("runtime/vsmlrt.py").is_file());
        let legacy = tmp.join("legacy.tar.gz");
        fs::write(&legacy, make_tar_gz_bytes(&[("vsmlrt.py", b"legacy")])).unwrap();
        assert!(extract_tar_gz_atomic(&legacy, &tmp.join("runtime"), &tmp.join(".staging")).is_err());
        assert!(tmp.join("runtime/bin/python3").is_file());
        assert!(tmp.join("backends/vstrt/libvstrt.so").is_file());
        assert!(tmp.join("models/rife-v4.22-lite/rife_v4.22_lite.onnx").is_file());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn install_pipeline_rejects_sha256_mismatch() {
        let runtime_tgz = make_tar_gz_bytes(&[("vsmlrt.py", b"tampered")]);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");

        let manifest = PackManifest {
            version: "2026.12.28".to_owned(),
            platforms: HashMap::from([(
                "linux-x86_64".to_owned(),
                PlatformPacks {
                    runtime: PackArtifact {
                        filename: "vs-runtime.tar.gz".to_owned(),
                        url: format!("{base_url}/runtime.tar.gz"),
                        sha256: "0".repeat(64),
                        size_bytes: runtime_tgz.len() as u64,
                    },
                    backends: HashMap::from([(
                        "vsncnn".to_owned(),
                        PackArtifact {
                            filename: "backend.tar.gz".to_owned(),
                            url: format!("{base_url}/backend.tar.gz"),
                            sha256: "0".repeat(64),
                            size_bytes: 0,
                        },
                    )]),
                    models: HashMap::from([(
                        "rife-v4.22-lite".to_owned(),
                        PackArtifact {
                            filename: "model.tar.gz".to_owned(),
                            url: format!("{base_url}/model.tar.gz"),
                            sha256: "0".repeat(64),
                            size_bytes: 0,
                        },
                    )]),
                },
            )]),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();

        let server = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                reader.read_line(&mut request_line).unwrap();
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap() > 0 {
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    line.clear();
                }
                let body: &[u8] = if request_line.contains("/manifest.json") {
                    &manifest_bytes
                } else {
                    &runtime_tgz
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).unwrap();
                stream.write_all(body).unwrap();
            }
        });

        let tmp = std::env::temp_dir().join(format!(
            "nexus-ai-packs-badsha-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);

        let res = run_install_pipeline(
            &tmp,
            "linux-x86_64",
            "vsncnn",
            false,
            &format!("{base_url}/manifest.json"),
            "",
        );
        server.join().unwrap();
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("SHA256 mismatch"));
        assert!(!tmp.join("runtime/vsmlrt.py").exists());

        let _ = fs::remove_dir_all(&tmp);
    }
}
