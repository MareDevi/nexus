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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use nexus_diagnostics::{Event, record};
use nsh_core::prelude::*;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use sha2::{Digest, Sha256};
use tar::Archive;

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/MareDevi/nexus/releases/download/ai-packs-latest/manifest.json";

/// Optional built-in Ed25519 public key (64-char hex, 32 raw bytes) for verifying
/// `manifest.json.sig`. Populate this with the public key matching the CI secret
/// `AI_PACKS_ED25519_PRIVATE_KEY` to enforce signature verification for all installs.
pub const DEFAULT_MANIFEST_PUBKEY_HEX: &str = "";

const INSTALLED_SCHEMA_VERSION: u32 = 1;
const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledEntry {
    pub active: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledState {
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<InstalledEntry>,
    #[serde(default)]
    pub backends: HashMap<String, InstalledEntry>,
    #[serde(default)]
    pub models: HashMap<String, InstalledEntry>,
}

impl Default for InstalledState {
    fn default() -> Self {
        Self {
            schema_version: INSTALLED_SCHEMA_VERSION,
            runtime: None,
            backends: HashMap::new(),
            models: HashMap::new(),
        }
    }
}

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

static STATUS: LazyLock<Mutex<InstallStatus>> =
    LazyLock::new(|| Mutex::new(InstallStatus::default()));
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

pub fn decode_hex(input: &str) -> Result<Vec<u8>, String> {
    let (pairs, remainder) = input.trim().as_bytes().as_chunks::<2>();
    if pairs.is_empty() || !remainder.is_empty() {
        return Err("invalid hex length".to_owned());
    }
    let mut out = Vec::with_capacity(pairs.len());
    for &[high, low] in pairs {
        let hi = (high as char)
            .to_digit(16)
            .ok_or_else(|| "invalid hex character".to_owned())?;
        let lo = (low as char)
            .to_digit(16)
            .ok_or_else(|| "invalid hex character".to_owned())?;
        out.push(((hi << 4) | lo) as u8);
    }
    Ok(out)
}

/// Verifies an Ed25519 detached signature (`sig_hex`, 64 bytes hex-encoded) over raw
/// `manifest_bytes` using a 32-byte hex-encoded public key (`pubkey_hex`).
pub fn verify_manifest_signature(
    manifest_bytes: &[u8],
    sig_hex: &str,
    pubkey_hex: &str,
) -> Result<(), String> {
    let pubkey = decode_hex(pubkey_hex).map_err(|e| format!("invalid Ed25519 public key: {e}"))?;
    if pubkey.len() != 32 {
        return Err(format!(
            "invalid Ed25519 public key length: expected 32 bytes, got {}",
            pubkey.len()
        ));
    }
    let sig = decode_hex(sig_hex).map_err(|e| format!("invalid Ed25519 signature: {e}"))?;
    if sig.len() != 64 {
        return Err(format!(
            "invalid Ed25519 signature length: expected 64 bytes, got {}",
            sig.len()
        ));
    }
    UnparsedPublicKey::new(&ED25519, &pubkey)
        .verify(manifest_bytes, &sig)
        .map_err(|_| "manifest Ed25519 signature verification failed".to_owned())
}

fn resolve_effective_pubkey(override_pubkey: &str) -> String {
    let trimmed = override_pubkey.trim();
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    if let Ok(env_key) = std::env::var("NEXUS_AI_PACKS_PUBKEY")
        && !env_key.trim().is_empty()
    {
        return env_key.trim().to_owned();
    }
    DEFAULT_MANIFEST_PUBKEY_HEX.trim().to_owned()
}

pub fn sanitize_version_dir_name(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if clean.is_empty() || clean == "." || clean == ".." {
        "default".to_owned()
    } else {
        clean
    }
}

pub fn load_installed_state(packs_dir: &Path) -> InstalledState {
    let path = packs_dir.join("installed.json");
    let Ok(raw) = fs::read_to_string(path) else {
        return InstalledState::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_installed_state_atomic(packs_dir: &Path, state: &InstalledState) -> Result<(), String> {
    fs::create_dir_all(packs_dir).map_err(|e| format!("create ai-packs dir failed: {e}"))?;
    let body = serde_json::to_string_pretty(state)
        .map_err(|e| format!("serialize installed.json failed: {e}"))?;
    let tmp_path = packs_dir.join("installed.json.tmp");
    let final_path = packs_dir.join("installed.json");
    {
        let mut f = File::create(&tmp_path)
            .map_err(|e| format!("create installed.json.tmp failed: {e}"))?;
        f.write_all(body.as_bytes())
            .map_err(|e| format!("write installed.json.tmp failed: {e}"))?;
        f.write_all(b"\n")
            .map_err(|e| format!("write installed.json.tmp newline failed: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("sync installed.json.tmp failed: {e}"))?;
    }
    fs::rename(&tmp_path, &final_path).map_err(|e| format!("commit installed.json failed: {e}"))?;
    Ok(())
}

fn next_version_slot(parent_dir: &Path, version_label: &str) -> (String, PathBuf) {
    let base = sanitize_version_dir_name(version_label);
    let candidate = parent_dir.join(&base);
    if !candidate.exists() {
        return (base, candidate);
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let unique = format!("{base}-r{ts}");
    (unique.clone(), parent_dir.join(unique))
}

fn prune_old_version_dirs(parent_dir: &Path, keep_active: &str, keep_previous: Option<&str>) {
    let Ok(entries) = fs::read_dir(parent_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name == keep_active || keep_previous.is_some_and(|prev| prev == name) {
            continue;
        }
        // Best-effort cleanup: on Windows a DLL loaded in the current process may lock old dirs.
        let _ = fs::remove_dir_all(&path);
    }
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

fn clear_cache_dirs(root: &Path, backend: &str) -> Result<u64, String> {
    let mut targets = Vec::new();
    match backend {
        "" | "all" => targets.push(root.to_owned()),
        "vstrt" | "vsov" | "vsncnn" | "vsort-dml" => {
            let prefix = format!("{backend}-");
            if !root.exists() {
                return Ok(0);
            }
            for gpu in fs::read_dir(root).map_err(|e| e.to_string())? {
                let gpu = gpu.map_err(|e| e.to_string())?;
                if !gpu.file_type().map_err(|e| e.to_string())?.is_dir() {
                    continue;
                }
                for entry in fs::read_dir(gpu.path()).map_err(|e| e.to_string())? {
                    let entry = entry.map_err(|e| e.to_string())?;
                    if entry.file_name().to_string_lossy().starts_with(&prefix)
                        && entry.file_type().map_err(|e| e.to_string())?.is_dir()
                    {
                        targets.push(entry.path());
                    }
                }
            }
        }
        _ => return Err("unknown AI backend".to_owned()),
    }
    let mut freed = 0;
    for target in targets {
        if target.exists() {
            freed += dir_size_bytes(&target);
            fs::remove_dir_all(target).map_err(|e| e.to_string())?;
        }
    }
    Ok(freed)
}

fn extract_tar_gz_atomic(
    archive_path: &Path,
    target_dir: &Path,
    staging_root: &Path,
    require_managed_python: bool,
) -> Result<(), String> {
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
            || rel_path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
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
    if require_managed_python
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
        let f = File::create(part_path).map_err(|e| format!("create part file failed: {e}"))?;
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

#[derive(Debug, Clone)]
enum ComponentKind {
    Runtime,
    Backend(String),
    Model(String),
}

fn run_install_pipeline(
    packs_dir: &Path,
    platform_key: &str,
    backend: &str,
    include_high_model: bool,
    manifest_url: &str,
    mirror_prefix: &str,
    pubkey_override: &str,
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
    let manifest_bytes = agent
        .get(&resolved_manifest_url)
        .call()
        .map_err(|e| format!("fetch manifest failed: {e}"))?
        .into_body()
        .read_to_vec()
        .map_err(|e| format!("read manifest body failed: {e}"))?;

    let effective_pubkey = resolve_effective_pubkey(pubkey_override);
    if !effective_pubkey.is_empty() {
        let sig_url = apply_mirror_prefix(&format!("{manifest_url}.sig"), mirror_prefix);
        let sig_hex = agent
            .get(&sig_url)
            .call()
            .map_err(|e| format!("fetch manifest signature failed: {e}"))?
            .into_body()
            .read_to_string()
            .map_err(|e| format!("read manifest signature failed: {e}"))?;
        verify_manifest_signature(&manifest_bytes, &sig_hex, &effective_pubkey)?;
        record(
            Event::log("rife", "info", "manifest.json Ed25519 签名校验通过")
                .with_code("rife.manifest_sig_ok"),
        );
    } else if !mirror_prefix.trim().is_empty() {
        record(
            Event::log(
                "rife",
                "warn",
                "已启用镜像源但未配置 manifest Ed25519 公钥，跳过清单签名校验",
            )
            .with_code("rife.manifest_unsigned_mirror"),
        );
    }

    let manifest: PackManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("parse manifest.json failed: {e}"))?;

    let platform = manifest
        .platforms
        .get(platform_key)
        .ok_or_else(|| format!("manifest has no packs for platform {platform_key}"))?;

    let backend_pack = platform
        .backends
        .get(backend)
        .ok_or_else(|| format!("manifest has no backend pack for {backend}"))?;

    let native_ncnn = backend == "vsncnn";
    let ver_label = manifest.version.as_str();
    let (rt_slot, rt_dir) = next_version_slot(&packs_dir.join("runtime"), ver_label);
    let (be_slot, be_dir) = next_version_slot(&packs_dir.join("backends").join(backend), ver_label);
    let mut plan: Vec<(String, ComponentKind, String, PackArtifact, PathBuf)> = vec![
        (
            "runtime".to_owned(),
            ComponentKind::Runtime,
            rt_slot,
            platform.runtime.clone(),
            rt_dir,
        ),
        (
            format!("backend-{backend}"),
            ComponentKind::Backend(backend.to_owned()),
            be_slot,
            backend_pack.clone(),
            be_dir,
        ),
    ];

    // Both native graphs ship in the Vulkan backend. ONNX is for vs-mlrt only.
    if !native_ncnn {
        let lite_model = platform
            .models
            .get("rife-v4.22-lite")
            .ok_or_else(|| "manifest missing rife-v4.22-lite model pack".to_owned())?;

        let (lite_slot, lite_dir) =
            next_version_slot(&packs_dir.join("models/rife-v4.22-lite"), ver_label);

        plan.push((
            "models-rife-lite".to_owned(),
            ComponentKind::Model("rife-v4.22-lite".to_owned()),
            lite_slot,
            lite_model.clone(),
            lite_dir,
        ));
    }

    if !native_ncnn && include_high_model {
        let high_model = platform
            .models
            .get("rife-v4.26")
            .ok_or_else(|| "manifest missing rife-v4.26 model pack".to_owned())?;
        let (hq_slot, hq_dir) = next_version_slot(&packs_dir.join("models/rife-v4.26"), ver_label);
        plan.push((
            "models-rife-hq".to_owned(),
            ComponentKind::Model("rife-v4.26".to_owned()),
            hq_slot,
            high_model.clone(),
            hq_dir,
        ));
    }

    let total_bytes: u64 = plan.iter().map(|(_, _, _, a, _)| a.size_bytes).sum();
    update_status(|st| {
        st.total_bytes = total_bytes;
    });

    let staging_root = packs_dir.join(".staging");
    fs::create_dir_all(&staging_root).map_err(|e| format!("create staging dir failed: {e}"))?;

    let mut completed_bytes = 0u64;
    let mut staged_updates: Vec<(ComponentKind, String)> = Vec::new();
    for (label, kind, slot, artifact, target_dir) in plan {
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
        let require_py = matches!(kind, ComponentKind::Runtime);
        extract_tar_gz_atomic(&part_path, &target_dir, &staging_root, require_py)?;
        let _ = fs::remove_file(&part_path);
        if native_ncnn && matches!(kind, ComponentKind::Backend(_)) {
            let libraries: &[&str] = match platform_key {
                "windows-x64" => &[
                    "librife.dll",
                    "msvcp140.dll",
                    "msvcp140_atomic_wait.dll",
                    "vcomp140.dll",
                    "vcruntime140.dll",
                    "vcruntime140_1.dll",
                ],
                _ => &["librife.so", "libgomp.so.1"],
            };
            for file in libraries.iter().copied().chain([
                "models/rife-v4.22_lite_ensembleFalse/flownet.param",
                "models/rife-v4.22_lite_ensembleFalse/flownet.bin",
                "models/rife-v4.26_ensembleFalse/flownet.param",
                "models/rife-v4.26_ensembleFalse/flownet.bin",
            ]) {
                if !target_dir
                    .join(file)
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.len() > 0)
                {
                    let _ = fs::remove_dir_all(&target_dir);
                    return Err(format!(
                        "AI 补帧包缺少原生 Vulkan 组件 {file}，请更新下载源或稍后重试"
                    ));
                }
            }
        }
        staged_updates.push((kind, slot));
        record(
            Event::log(
                "rife",
                "info",
                format!("AI 扩展包组件已校验并安装: {label}"),
            )
            .with_code("rife.pack_extracted"),
        );
    }

    // Atomically flip active version pointers in installed.json and keep one previous version for rollback.
    let mut installed = load_installed_state(packs_dir);
    for (kind, slot) in staged_updates {
        match kind {
            ComponentKind::Runtime => {
                let prev = installed
                    .runtime
                    .as_ref()
                    .map(|e| e.active.clone())
                    .filter(|p| p != &slot);
                installed.runtime = Some(InstalledEntry {
                    active: slot.clone(),
                    previous: prev.clone(),
                });
                prune_old_version_dirs(&packs_dir.join("runtime"), &slot, prev.as_deref());
            }
            ComponentKind::Backend(name) => {
                let prev = installed
                    .backends
                    .get(&name)
                    .map(|e| e.active.clone())
                    .filter(|p| p != &slot);
                installed.backends.insert(
                    name.clone(),
                    InstalledEntry {
                        active: slot.clone(),
                        previous: prev.clone(),
                    },
                );
                prune_old_version_dirs(
                    &packs_dir.join("backends").join(&name),
                    &slot,
                    prev.as_deref(),
                );
            }
            ComponentKind::Model(model_id) => {
                let prev = installed
                    .models
                    .get(&model_id)
                    .map(|e| e.active.clone())
                    .filter(|p| p != &slot);
                installed.models.insert(
                    model_id.clone(),
                    InstalledEntry {
                        active: slot.clone(),
                        previous: prev.clone(),
                    },
                );
                prune_old_version_dirs(
                    &packs_dir.join("models").join(&model_id),
                    &slot,
                    prev.as_deref(),
                );
            }
        }
    }
    save_installed_state_atomic(packs_dir, &installed)?;

    let _ = fs::remove_dir_all(&staging_root);
    record(
        Event::log(
            "rife",
            "info",
            format!(
                "AI 扩展包安装完成 (version={}, backend={backend}, bytes={total_bytes})",
                manifest.version
            ),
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

pub fn rollback_installed_component(
    packs_dir: &Path,
    kind: &str,
    name: &str,
) -> Result<String, String> {
    let mut installed = load_installed_state(packs_dir);
    let (entry_opt, parent_dir) = match kind.trim() {
        "runtime" => (installed.runtime.as_mut(), packs_dir.join("runtime")),
        "backend" => (
            installed.backends.get_mut(name.trim()),
            packs_dir.join("backends").join(name.trim()),
        ),
        "model" => (
            installed.models.get_mut(name.trim()),
            packs_dir.join("models").join(name.trim()),
        ),
        other => return Err(format!("unknown component kind: {other}")),
    };
    let entry = entry_opt.ok_or_else(|| format!("component {kind}/{name} is not installed"))?;
    let prev = entry
        .previous
        .clone()
        .ok_or_else(|| format!("no previous version available for {kind}/{name}"))?;
    if !parent_dir.join(&prev).is_dir() {
        return Err(format!(
            "previous version directory missing for {kind}/{name}: {prev}"
        ));
    }
    let old_active = std::mem::replace(&mut entry.active, prev.clone());
    entry.previous = Some(old_active);
    save_installed_state_atomic(packs_dir, &installed)?;
    Ok(prev)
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
        let manifest_pubkey = parsed
            .get("manifestPublicKey")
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
                &manifest_pubkey,
            );
            if let Err(err) = res {
                if err != "cancelled" {
                    record(
                        Event::log(
                            "rife",
                            "error",
                            format!("AI 扩展包安装失败 (backend={backend})"),
                        )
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
                    st.error = if err == "cancelled" {
                        String::new()
                    } else {
                        err
                    };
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
        let freed = match clear_cache_dirs(&packs_dir.join("cache"), backend.trim()) {
            Ok(bytes) => bytes,
            Err(err) => return json!({ "ok": false, "detail": err, "freedBytes": 0 }).to_string(),
        };
        record(
            Event::log(
                "rife",
                "info",
                format!("已清理 AI 引擎缓存 (freed={freed}B)"),
            )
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

    /// Returns the active and previous version slots recorded in `installed.json`.
    pub fn get_installed_state() -> String {
        let packs_dir = resolve_ai_packs_dir();
        let state = load_installed_state(&packs_dir);
        serde_json::to_string(&state).unwrap_or_else(|_| "{}".to_owned())
    }

    /// Rolls back a component (`runtime`, `backend`, or `model`) to its previous installed slot.
    pub fn rollback_component(kind: String, name: String) -> String {
        let packs_dir = resolve_ai_packs_dir();
        match rollback_installed_component(&packs_dir, &kind, &name) {
            Ok(restored) => {
                record(
                    Event::log(
                        "rife",
                        "info",
                        format!("已回滚 AI 组件 {kind}/{name} -> {restored}"),
                    )
                    .with_code("rife.pack_rollback"),
                );
                json!({ "ok": true, "activeVersion": restored, "detail": "" }).to_string()
            }
            Err(err) => json!({ "ok": false, "activeVersion": "", "detail": err }).to_string(),
        }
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

    #[test]
    fn clears_only_requested_backend_across_gpu_slots() {
        let root = std::env::temp_dir().join(format!(
            "nexus-ai-backend-cache-test-{}",
            std::process::id()
        ));
        for gpu in ["gpu0", "gpu1"] {
            for backend in ["vstrt-1", "vstrt-2", "vsov-1"] {
                let dir = root.join(gpu).join(backend).join("rife-v4.26");
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("cache"), b"x").unwrap();
            }
        }
        assert_eq!(clear_cache_dirs(&root, "vstrt").unwrap(), 4);
        assert_eq!(dir_size_bytes(&root), 2);
        assert_eq!(clear_cache_dirs(&root, "all").unwrap(), 2);
    }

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
        let runtime_tgz =
            make_tar_gz_bytes(&[("vsmlrt.py", b"# vsmlrt mock\n"), ("bin/python3", b"mock")]);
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
            "",
        );
        server.join().unwrap();
        assert!(res.is_ok(), "install failed: {res:?}");
        let state = load_installed_state(&tmp);
        assert_eq!(state.runtime.as_ref().unwrap().active, "2026.12.28");
        assert!(tmp.join("runtime/2026.12.28/vsmlrt.py").is_file());
        let legacy = tmp.join("legacy.tar.gz");
        fs::write(&legacy, make_tar_gz_bytes(&[("vsmlrt.py", b"legacy")])).unwrap();
        assert!(
            extract_tar_gz_atomic(
                &legacy,
                &tmp.join("runtime/legacy"),
                &tmp.join(".staging"),
                true
            )
            .is_err()
        );
        assert!(tmp.join("runtime/2026.12.28/bin/python3").is_file());
        assert!(tmp.join("backends/vstrt/2026.12.28/libvstrt.so").is_file());
        assert!(
            tmp.join("models/rife-v4.22-lite/2026.12.28/rife_v4.22_lite.onnx")
                .is_file()
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn ed25519_signature_verification_and_version_rollback_work() {
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let seed = [7u8; 32];
        let kp = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let pub_hex: String = kp
            .public_key()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        let runtime_tgz =
            make_tar_gz_bytes(&[("vsmlrt.py", b"# vsmlrt v2\n"), ("bin/python3", b"mock-v2")]);
        let backend_tgz = make_tar_gz_bytes(&[("libvstrt.so", b"ELF-v2")]);
        let model_tgz = make_tar_gz_bytes(&[("rife_v4.22_lite.onnx", b"ONNX-v2")]);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");

        let manifest = PackManifest {
            version: "2026.12.29".to_owned(),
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
        let sig_hex: String = kp
            .sign(&manifest_bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        // Direct signature checks
        assert!(verify_manifest_signature(&manifest_bytes, &sig_hex, &pub_hex).is_ok());
        let mut tampered = manifest_bytes.clone();
        tampered[0] ^= 0xFF;
        assert!(verify_manifest_signature(&tampered, &sig_hex, &pub_hex).is_err());

        let sig_bytes = sig_hex.into_bytes();
        let server = thread::spawn(move || {
            for _ in 0..5 {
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
                let body: &[u8] = if request_line.contains("/manifest.json.sig") {
                    &sig_bytes
                } else if request_line.contains("/manifest.json") {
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

        let tmp = std::env::temp_dir().join(format!("nexus-ai-packs-sig-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        // Seed an older v1 runtime to verify upgrade + rollback
        fs::create_dir_all(tmp.join("runtime/2026.12.28/bin")).unwrap();
        fs::write(tmp.join("runtime/2026.12.28/vsmlrt.py"), b"# v1").unwrap();
        fs::write(tmp.join("runtime/2026.12.28/bin/python3"), b"v1").unwrap();
        save_installed_state_atomic(
            &tmp,
            &InstalledState {
                schema_version: 1,
                runtime: Some(InstalledEntry {
                    active: "2026.12.28".to_owned(),
                    previous: None,
                }),
                backends: HashMap::new(),
                models: HashMap::new(),
            },
        )
        .unwrap();

        let res = run_install_pipeline(
            &tmp,
            "linux-x86_64",
            "vstrt",
            false,
            &format!("{base_url}/manifest.json"),
            "",
            &pub_hex,
        );
        server.join().unwrap();
        assert!(res.is_ok(), "signed install failed: {res:?}");

        let st = load_installed_state(&tmp);
        assert_eq!(st.runtime.as_ref().unwrap().active, "2026.12.29");
        assert_eq!(
            st.runtime.as_ref().unwrap().previous.as_deref(),
            Some("2026.12.28")
        );

        let rolled = rollback_installed_component(&tmp, "runtime", "").unwrap();
        assert_eq!(rolled, "2026.12.28");
        let st2 = load_installed_state(&tmp);
        assert_eq!(st2.runtime.as_ref().unwrap().active, "2026.12.28");
        assert_eq!(
            st2.runtime.as_ref().unwrap().previous.as_deref(),
            Some("2026.12.29")
        );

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

        let tmp =
            std::env::temp_dir().join(format!("nexus-ai-packs-badsha-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);

        let res = run_install_pipeline(
            &tmp,
            "linux-x86_64",
            "vsncnn",
            false,
            &format!("{base_url}/manifest.json"),
            "",
            "",
        );
        server.join().unwrap();
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("SHA256 mismatch"));
        assert!(!tmp.join("runtime/vsmlrt.py").exists());

        let _ = fs::remove_dir_all(&tmp);
    }
}
