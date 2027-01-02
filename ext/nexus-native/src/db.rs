#[cfg(any(unix, test))]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::storage::{ensure_private_dir, resolve_data_dir};

const SCHEMA_VERSION: i32 = 1;
const SNAPSHOT_FORMAT_VERSION: u32 = 1;

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS sources (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  name           TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  external_id    TEXT,
  account_id     TEXT,
  credential_id  TEXT,
  sync_scope     TEXT NOT NULL DEFAULT 'global' CHECK (sync_scope IN ('global', 'device')),
  platform_scope TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  config_json    TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sources_active ON sources(deleted_at, sort_order, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_dedup
  ON sources(kind, external_id, account_id)
  WHERE external_id IS NOT NULL AND account_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS source_settings (
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  namespace   TEXT NOT NULL,
  sync_scope  TEXT NOT NULL DEFAULT 'global' CHECK (sync_scope IN ('global', 'device')),
  value_json  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  PRIMARY KEY (source_id, namespace)
);

CREATE TABLE IF NOT EXISTS settings (
  scope       TEXT NOT NULL CHECK (scope IN ('global', 'device')),
  namespace   TEXT NOT NULL,
  value_json  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  PRIMARY KEY (scope, namespace)
);

CREATE TABLE IF NOT EXISTS tracker_bindings (
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  item_id     TEXT NOT NULL,
  tracker_id  TEXT NOT NULL,
  remote_id   TEXT NOT NULL,
  owner_hash  TEXT,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,
  PRIMARY KEY (source_id, item_id, tracker_id)
);

CREATE TABLE IF NOT EXISTS tracker_retry_queue (
  id           TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  item_id      TEXT NOT NULL,
  tracker_id   TEXT NOT NULL,
  remote_id    TEXT NOT NULL,
  title        TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tracker_retry_source ON tracker_retry_queue(source_id, created_at);

CREATE TABLE IF NOT EXISTS sync_meta (
  key         TEXT PRIMARY KEY,
  value_json  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub credential_id: Option<String>,
    #[serde(default = "default_global_scope")]
    pub sync_scope: String,
    #[serde(default)]
    pub platform_scope: Option<String>,
    #[serde(default = "default_config_version")]
    pub config_version: i64,
    pub config: Value,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerBindingRecord {
    pub source_id: String,
    pub item_id: String,
    pub tracker_id: String,
    pub remote_id: String,
    #[serde(default)]
    pub owner_hash: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerRetryRecord {
    pub id: String,
    pub source_id: String,
    pub item_id: String,
    pub tracker_id: String,
    pub remote_id: String,
    pub title: String,
    pub update: Value,
    #[serde(default)]
    pub attempts: i64,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingSnapshotEntry {
    namespace: String,
    value: Value,
    updated_at: i64,
    #[serde(default)]
    deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceSettingSnapshotEntry {
    source_id: String,
    namespace: String,
    value: Value,
    updated_at: i64,
    #[serde(default)]
    deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingBatchWrite {
    scope: String,
    namespace: String,
    value_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncSnapshot {
    format_version: u32,
    exported_at: i64,
    sources: Vec<SourceRecord>,
    source_settings: Vec<SourceSettingSnapshotEntry>,
    settings: Vec<SettingSnapshotEntry>,
    tracker_bindings: Vec<TrackerBindingRecord>,
}

fn default_true() -> bool {
    true
}

fn default_global_scope() -> String {
    "global".to_owned()
}

fn default_config_version() -> i64 {
    1
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn valid_scope(scope: &str) -> bool {
    matches!(scope, "global" | "device")
}

fn open_connection(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        let _ = ensure_private_dir(parent);
    }
    let mut db = Connection::open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    db.busy_timeout(std::time::Duration::from_millis(3000))?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    db.pragma_update(None, "journal_mode", "WAL")?;

    let version: i32 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if version < SCHEMA_VERSION {
        let tx = db.transaction()?;
        tx.execute_batch(SCHEMA_SQL)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
    }
    Ok(db)
}

fn cached_db() -> &'static Mutex<Option<(PathBuf, Connection)>> {
    static DB: OnceLock<Mutex<Option<(PathBuf, Connection)>>> = OnceLock::new();
    DB.get_or_init(|| Mutex::new(None))
}

fn with_db<T>(f: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    let path = resolve_data_dir().join("nexus.db");
    let mut guard = cached_db()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let needs_open = match guard.as_ref() {
        Some((existing_path, _)) => existing_path != &path || !path.exists(),
        None => true,
    };
    if needs_open {
        *guard = None;
        let conn = open_connection(&path)?;
        *guard = Some((path, conn));
    }
    let (_, conn) = guard.as_mut().expect("connection initialized");
    f(conn)
}

/// Persistent SQLite state store for media sources, application preferences,
/// per-source settings, and tracker state.
#[module]
pub struct StateStore;

#[module]
impl StateStore {
    /// Returns the resolved path of the SQLite database file.
    pub fn db_path() -> String {
        resolve_data_dir()
            .join("nexus.db")
            .to_string_lossy()
            .into_owned()
    }

    /// Lists all saved media sources as a JSON array.
    pub fn list_sources(include_deleted: bool) -> String {
        with_db(|db| list_sources_db(db, include_deleted))
            .ok()
            .and_then(|rows| serde_json::to_string(&rows).ok())
            .unwrap_or_else(|| "[]".to_owned())
    }

    /// Inserts or updates a media source record (JSON object).
    pub fn upsert_source(source_json: String) -> bool {
        let Ok(record) = serde_json::from_str::<SourceRecord>(&source_json) else {
            return false;
        };
        with_db(|db| upsert_source_db(db, &record)).is_ok()
    }

    /// Soft-deletes a media source and clears its local retry queue.
    pub fn soft_delete_source(id: String) -> bool {
        if id.trim().is_empty() {
            return false;
        }
        with_db(|db| soft_delete_source_db(db, &id)).is_ok()
    }

    /// Permanently removes a media source and all cascading dependent records.
    pub fn purge_source(id: String) -> bool {
        if id.trim().is_empty() {
            return false;
        }
        with_db(|db| {
            db.execute("DELETE FROM sources WHERE id = ?1", params![id])?;
            Ok(())
        })
        .is_ok()
    }

    /// Updates `sort_order` for the given ordered list of source IDs (JSON string array).
    pub fn reorder_sources(ids_json: String) -> bool {
        let Ok(ids) = serde_json::from_str::<Vec<String>>(&ids_json) else {
            return false;
        };
        with_db(|db| reorder_sources_db(db, &ids)).is_ok()
    }

    /// Reads a setting JSON value for `(scope, namespace)`, or `""` if absent.
    pub fn get_setting(scope: String, namespace: String) -> String {
        if !valid_scope(&scope) || namespace.trim().is_empty() {
            return String::new();
        }
        with_db(|db| get_setting_db(db, &scope, &namespace))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    /// Writes a setting JSON value for `(scope, namespace)`.
    pub fn set_setting(scope: String, namespace: String, value_json: String) -> bool {
        if !valid_scope(&scope) || namespace.trim().is_empty() {
            return false;
        }
        if serde_json::from_str::<Value>(&value_json).is_err() {
            return false;
        }
        with_db(|db| set_setting_db(db, &scope, &namespace, &value_json)).is_ok()
    }

    /// Soft-deletes a setting for `(scope, namespace)`.
    pub fn delete_setting(scope: String, namespace: String) -> bool {
        if !valid_scope(&scope) || namespace.trim().is_empty() {
            return false;
        }
        with_db(|db| {
            let ts = now_ms();
            db.execute(
                "UPDATE settings SET deleted_at = ?3, updated_at = ?3 WHERE scope = ?1 AND namespace = ?2",
                params![scope, namespace, ts],
            )?;
            Ok(())
        })
        .is_ok()
    }

    /// Writes multiple settings in a single SQLite transaction. Any failure rolls back
    /// the whole batch and returns `false`.
    pub fn set_settings_batch(entries_json: String) -> bool {
        let Ok(entries) = serde_json::from_str::<Vec<SettingBatchWrite>>(&entries_json) else {
            return false;
        };
        if entries.is_empty() {
            return true;
        }
        for entry in &entries {
            if !valid_scope(&entry.scope)
                || entry.namespace.trim().is_empty()
                || serde_json::from_str::<Value>(&entry.value_json).is_err()
            {
                return false;
            }
        }
        with_db(|db| set_settings_batch_db(db, &entries)).is_ok()
    }

    /// Lists all active settings in `scope` as a JSON object `{ [namespace]: value }`.
    pub fn list_settings(scope: String) -> String {
        if !valid_scope(&scope) {
            return "{}".to_owned();
        }
        with_db(|db| list_settings_db(db, &scope))
            .ok()
            .and_then(|map| serde_json::to_string(&Value::Object(map)).ok())
            .unwrap_or_else(|| "{}".to_owned())
    }

    /// Reads a per-source setting JSON value, or `""` if absent.
    pub fn get_source_setting(source_id: String, namespace: String) -> String {
        if source_id.trim().is_empty() || namespace.trim().is_empty() {
            return String::new();
        }
        with_db(|db| get_source_setting_db(db, &source_id, &namespace))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    /// Writes a per-source setting JSON value.
    pub fn set_source_setting(
        source_id: String,
        namespace: String,
        sync_scope: String,
        value_json: String,
    ) -> bool {
        if source_id.trim().is_empty()
            || namespace.trim().is_empty()
            || !valid_scope(&sync_scope)
            || serde_json::from_str::<Value>(&value_json).is_err()
        {
            return false;
        }
        with_db(|db| set_source_setting_db(db, &source_id, &namespace, &sync_scope, &value_json))
            .is_ok()
    }

    /// Soft-deletes a per-source setting.
    pub fn delete_source_setting(source_id: String, namespace: String) -> bool {
        if source_id.trim().is_empty() || namespace.trim().is_empty() {
            return false;
        }
        with_db(|db| {
            let ts = now_ms();
            db.execute(
                "UPDATE source_settings SET deleted_at = ?3, updated_at = ?3 WHERE source_id = ?1 AND namespace = ?2",
                params![source_id, namespace, ts],
            )?;
            Ok(())
        })
        .is_ok()
    }

    /// Lists all active tracker bindings for `source_id` as a JSON array.
    pub fn list_tracker_bindings(source_id: String) -> String {
        if source_id.trim().is_empty() {
            return "[]".to_owned();
        }
        with_db(|db| list_tracker_bindings_db(db, &source_id))
            .ok()
            .and_then(|rows| serde_json::to_string(&rows).ok())
            .unwrap_or_else(|| "[]".to_owned())
    }

    /// Upserts a tracker binding record (JSON object).
    pub fn upsert_tracker_binding(binding_json: String) -> bool {
        let Ok(record) = serde_json::from_str::<TrackerBindingRecord>(&binding_json) else {
            return false;
        };
        with_db(|db| upsert_tracker_binding_db(db, &record)).is_ok()
    }

    /// Soft-deletes a single tracker binding.
    pub fn delete_tracker_binding(source_id: String, item_id: String, tracker_id: String) -> bool {
        if source_id.trim().is_empty() || item_id.trim().is_empty() || tracker_id.trim().is_empty()
        {
            return false;
        }
        with_db(|db| {
            let ts = now_ms();
            db.execute(
                "UPDATE tracker_bindings SET deleted_at = ?4, updated_at = ?4
                 WHERE source_id = ?1 AND item_id = ?2 AND tracker_id = ?3",
                params![source_id, item_id, tracker_id, ts],
            )?;
            Ok(())
        })
        .is_ok()
    }

    /// Soft-deletes all tracker bindings for a given tracker platform on a source.
    pub fn clear_tracker_bindings_for_tracker(source_id: String, tracker_id: String) -> bool {
        if source_id.trim().is_empty() || tracker_id.trim().is_empty() {
            return false;
        }
        with_db(|db| {
            let ts = now_ms();
            db.execute(
                "UPDATE tracker_bindings SET deleted_at = ?3, updated_at = ?3
                 WHERE source_id = ?1 AND tracker_id = ?2 AND deleted_at IS NULL",
                params![source_id, tracker_id, ts],
            )?;
            Ok(())
        })
        .is_ok()
    }

    /// Lists all tracker retry jobs for `source_id` as a JSON array.
    pub fn list_tracker_retries(source_id: String) -> String {
        if source_id.trim().is_empty() {
            return "[]".to_owned();
        }
        with_db(|db| list_tracker_retries_db(db, &source_id))
            .ok()
            .and_then(|rows| serde_json::to_string(&rows).ok())
            .unwrap_or_else(|| "[]".to_owned())
    }

    /// Atomically replaces the tracker retry queue for `source_id`.
    pub fn replace_tracker_retries(source_id: String, jobs_json: String) -> bool {
        if source_id.trim().is_empty() {
            return false;
        }
        let Ok(jobs) = serde_json::from_str::<Vec<TrackerRetryRecord>>(&jobs_json) else {
            return false;
        };
        with_db(|db| replace_tracker_retries_db(db, &source_id, &jobs)).is_ok()
    }

    /// Exports all global (syncable) state without credentials as a JSON snapshot.
    pub fn export_snapshot() -> String {
        with_db(export_snapshot_db)
            .ok()
            .and_then(|snap| serde_json::to_string_pretty(&snap).ok())
            .unwrap_or_default()
    }

    /// Merges an exported global snapshot into the local database using `updatedAt` LWW rules.
    pub fn import_snapshot(snapshot_json: String) -> bool {
        let Ok(snapshot) = serde_json::from_str::<SyncSnapshot>(&snapshot_json) else {
            return false;
        };
        if snapshot.format_version != SNAPSHOT_FORMAT_VERSION {
            return false;
        }
        with_db(|db| import_snapshot_db(db, &snapshot)).is_ok()
    }
}

fn list_sources_db(db: &Connection, include_deleted: bool) -> rusqlite::Result<Vec<SourceRecord>> {
    let sql = if include_deleted {
        "SELECT id, kind, name, enabled, sort_order, external_id, account_id, credential_id,
                sync_scope, platform_scope, config_version, config_json, created_at, updated_at, deleted_at
         FROM sources ORDER BY sort_order ASC, created_at ASC"
    } else {
        "SELECT id, kind, name, enabled, sort_order, external_id, account_id, credential_id,
                sync_scope, platform_scope, config_version, config_json, created_at, updated_at, deleted_at
         FROM sources WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC"
    };
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map([], |row| {
        let raw_cfg: String = row.get(11)?;
        let config = serde_json::from_str::<Value>(&raw_cfg).unwrap_or(Value::Object(Map::new()));
        Ok(SourceRecord {
            id: row.get(0)?,
            kind: row.get(1)?,
            name: row.get(2)?,
            enabled: row.get::<_, i64>(3)? != 0,
            sort_order: row.get(4)?,
            external_id: row.get(5)?,
            account_id: row.get(6)?,
            credential_id: row.get(7)?,
            sync_scope: row.get(8)?,
            platform_scope: row.get(9)?,
            config_version: row.get(10)?,
            config,
            created_at: row.get(12)?,
            updated_at: row.get(13)?,
            deleted_at: row.get(14)?,
        })
    })?;
    let mut result = Vec::new();
    for item in rows {
        result.push(item?);
    }
    Ok(result)
}

fn upsert_source_db(db: &Connection, record: &SourceRecord) -> rusqlite::Result<()> {
    if record.id.trim().is_empty()
        || record.kind.trim().is_empty()
        || record.name.trim().is_empty()
        || !valid_scope(&record.sync_scope)
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let ts = now_ms();
    let created_at = if record.created_at > 0 {
        record.created_at
    } else {
        ts
    };
    let updated_at = if record.updated_at > 0 {
        record.updated_at
    } else {
        ts
    };
    let config_json =
        serde_json::to_string(&record.config).map_err(|_| rusqlite::Error::InvalidQuery)?;
    db.execute(
        "INSERT INTO sources (
           id, kind, name, enabled, sort_order, external_id, account_id, credential_id,
           sync_scope, platform_scope, config_version, config_json, created_at, updated_at, deleted_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order,
           external_id = excluded.external_id,
           account_id = excluded.account_id,
           credential_id = excluded.credential_id,
           sync_scope = excluded.sync_scope,
           platform_scope = excluded.platform_scope,
           config_version = excluded.config_version,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at",
        params![
            record.id,
            record.kind,
            record.name,
            i64::from(record.enabled),
            record.sort_order,
            record.external_id,
            record.account_id,
            record.credential_id,
            record.sync_scope,
            record.platform_scope,
            record.config_version.max(1),
            config_json,
            created_at,
            updated_at,
            record.deleted_at,
        ],
    )?;
    Ok(())
}

fn soft_delete_source_db(db: &mut Connection, id: &str) -> rusqlite::Result<()> {
    let ts = now_ms();
    let tx = db.transaction()?;
    tx.execute(
        "UPDATE sources SET deleted_at = ?2, updated_at = ?2 WHERE id = ?1",
        params![id, ts],
    )?;
    tx.execute(
        "DELETE FROM tracker_retry_queue WHERE source_id = ?1",
        params![id],
    )?;
    tx.commit()
}

fn reorder_sources_db(db: &mut Connection, ids: &[String]) -> rusqlite::Result<()> {
    let ts = now_ms();
    let tx = db.transaction()?;
    {
        let mut stmt = tx.prepare(
            "UPDATE sources SET sort_order = ?2, updated_at = ?3 WHERE id = ?1 AND deleted_at IS NULL",
        )?;
        for (index, id) in ids.iter().enumerate() {
            stmt.execute(params![id, index as i64, ts])?;
        }
    }
    tx.commit()
}

fn get_setting_db(
    db: &Connection,
    scope: &str,
    namespace: &str,
) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT value_json FROM settings WHERE scope = ?1 AND namespace = ?2 AND deleted_at IS NULL",
        params![scope, namespace],
        |row| row.get(0),
    )
    .optional()
}

fn set_setting_db(
    db: &Connection,
    scope: &str,
    namespace: &str,
    value_json: &str,
) -> rusqlite::Result<()> {
    let ts = now_ms();
    db.execute(
        "INSERT INTO settings (scope, namespace, value_json, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, NULL)
         ON CONFLICT(scope, namespace) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           deleted_at = NULL",
        params![scope, namespace, value_json, ts],
    )?;
    Ok(())
}

fn set_settings_batch_db(
    db: &mut Connection,
    entries: &[SettingBatchWrite],
) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    for entry in entries {
        set_setting_db(&tx, &entry.scope, &entry.namespace, &entry.value_json)?;
    }
    tx.commit()
}

fn list_settings_db(db: &Connection, scope: &str) -> rusqlite::Result<Map<String, Value>> {
    let mut stmt = db.prepare(
        "SELECT namespace, value_json FROM settings WHERE scope = ?1 AND deleted_at IS NULL",
    )?;
    let rows = stmt.query_map(params![scope], |row| {
        let ns: String = row.get(0)?;
        let raw: String = row.get(1)?;
        Ok((ns, raw))
    })?;
    let mut map = Map::new();
    for item in rows {
        let (ns, raw) = item?;
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            map.insert(ns, val);
        }
    }
    Ok(map)
}

fn get_source_setting_db(
    db: &Connection,
    source_id: &str,
    namespace: &str,
) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT value_json FROM source_settings WHERE source_id = ?1 AND namespace = ?2 AND deleted_at IS NULL",
        params![source_id, namespace],
        |row| row.get(0),
    )
    .optional()
}

fn set_source_setting_db(
    db: &Connection,
    source_id: &str,
    namespace: &str,
    sync_scope: &str,
    value_json: &str,
) -> rusqlite::Result<()> {
    let ts = now_ms();
    db.execute(
        "INSERT INTO source_settings (source_id, namespace, sync_scope, value_json, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL)
         ON CONFLICT(source_id, namespace) DO UPDATE SET
           sync_scope = excluded.sync_scope,
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           deleted_at = NULL",
        params![source_id, namespace, sync_scope, value_json, ts],
    )?;
    Ok(())
}

fn list_tracker_bindings_db(
    db: &Connection,
    source_id: &str,
) -> rusqlite::Result<Vec<TrackerBindingRecord>> {
    let mut stmt = db.prepare(
        "SELECT source_id, item_id, tracker_id, remote_id, owner_hash, updated_at, deleted_at
         FROM tracker_bindings WHERE source_id = ?1 AND deleted_at IS NULL",
    )?;
    let rows = stmt.query_map(params![source_id], |row| {
        Ok(TrackerBindingRecord {
            source_id: row.get(0)?,
            item_id: row.get(1)?,
            tracker_id: row.get(2)?,
            remote_id: row.get(3)?,
            owner_hash: row.get(4)?,
            updated_at: row.get(5)?,
            deleted_at: row.get(6)?,
        })
    })?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn upsert_tracker_binding_db(
    db: &Connection,
    record: &TrackerBindingRecord,
) -> rusqlite::Result<()> {
    if record.source_id.trim().is_empty()
        || record.item_id.trim().is_empty()
        || record.tracker_id.trim().is_empty()
        || record.remote_id.trim().is_empty()
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let ts = if record.updated_at > 0 {
        record.updated_at
    } else {
        now_ms()
    };
    db.execute(
        "INSERT INTO tracker_bindings (source_id, item_id, tracker_id, remote_id, owner_hash, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(source_id, item_id, tracker_id) DO UPDATE SET
           remote_id = excluded.remote_id,
           owner_hash = excluded.owner_hash,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at",
        params![
            record.source_id,
            record.item_id,
            record.tracker_id,
            record.remote_id,
            record.owner_hash,
            ts,
            record.deleted_at,
        ],
    )?;
    Ok(())
}

fn list_tracker_retries_db(
    db: &Connection,
    source_id: &str,
) -> rusqlite::Result<Vec<TrackerRetryRecord>> {
    let mut stmt = db.prepare(
        "SELECT id, source_id, item_id, tracker_id, remote_id, title, payload_json, attempts, last_error, created_at
         FROM tracker_retry_queue WHERE source_id = ?1 ORDER BY created_at ASC",
    )?;
    let rows = stmt.query_map(params![source_id], |row| {
        let payload_raw: String = row.get(6)?;
        let update =
            serde_json::from_str::<Value>(&payload_raw).unwrap_or(Value::Object(Map::new()));
        Ok(TrackerRetryRecord {
            id: row.get(0)?,
            source_id: row.get(1)?,
            item_id: row.get(2)?,
            tracker_id: row.get(3)?,
            remote_id: row.get(4)?,
            title: row.get(5)?,
            update,
            attempts: row.get(7)?,
            last_error: row.get(8)?,
            created_at: row.get(9)?,
        })
    })?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn replace_tracker_retries_db(
    db: &mut Connection,
    source_id: &str,
    jobs: &[TrackerRetryRecord],
) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    tx.execute(
        "DELETE FROM tracker_retry_queue WHERE source_id = ?1",
        params![source_id],
    )?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO tracker_retry_queue
               (id, source_id, item_id, tracker_id, remote_id, title, payload_json, attempts, last_error, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )?;
        for job in jobs {
            let payload_json =
                serde_json::to_string(&job.update).map_err(|_| rusqlite::Error::InvalidQuery)?;
            let created_at = if job.created_at > 0 {
                job.created_at
            } else {
                now_ms()
            };
            stmt.execute(params![
                job.id,
                source_id,
                job.item_id,
                job.tracker_id,
                job.remote_id,
                job.title,
                payload_json,
                job.attempts,
                job.last_error,
                created_at,
            ])?;
        }
    }
    tx.commit()
}

fn export_snapshot_db(db: &mut Connection) -> rusqlite::Result<SyncSnapshot> {
    let tx = db.transaction()?;
    let mut sources = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT id, kind, name, enabled, sort_order, external_id, account_id,
                    sync_scope, platform_scope, config_version, config_json, created_at, updated_at, deleted_at
             FROM sources WHERE sync_scope = 'global' ORDER BY sort_order ASC, created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw_cfg: String = row.get(10)?;
            let config =
                serde_json::from_str::<Value>(&raw_cfg).unwrap_or(Value::Object(Map::new()));
            Ok(SourceRecord {
                id: row.get(0)?,
                kind: row.get(1)?,
                name: row.get(2)?,
                enabled: row.get::<_, i64>(3)? != 0,
                sort_order: row.get(4)?,
                external_id: row.get(5)?,
                account_id: row.get(6)?,
                credential_id: None, // Never export local keyring references
                sync_scope: row.get(7)?,
                platform_scope: row.get(8)?,
                config_version: row.get(9)?,
                config,
                created_at: row.get(11)?,
                updated_at: row.get(12)?,
                deleted_at: row.get(13)?,
            })
        })?;
        for item in rows {
            sources.push(item?);
        }
    }

    let mut source_settings = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT ss.source_id, ss.namespace, ss.value_json, ss.updated_at, ss.deleted_at
             FROM source_settings ss
             INNER JOIN sources s ON s.id = ss.source_id
             WHERE ss.sync_scope = 'global' AND s.sync_scope = 'global'",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw: String = row.get(2)?;
            let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
            Ok(SourceSettingSnapshotEntry {
                source_id: row.get(0)?,
                namespace: row.get(1)?,
                value,
                updated_at: row.get(3)?,
                deleted_at: row.get(4)?,
            })
        })?;
        for item in rows {
            source_settings.push(item?);
        }
    }

    let mut settings = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT namespace, value_json, updated_at, deleted_at FROM settings WHERE scope = 'global'",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw: String = row.get(1)?;
            let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
            Ok(SettingSnapshotEntry {
                namespace: row.get(0)?,
                value,
                updated_at: row.get(2)?,
                deleted_at: row.get(3)?,
            })
        })?;
        for item in rows {
            settings.push(item?);
        }
    }

    let mut tracker_bindings = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT tb.source_id, tb.item_id, tb.tracker_id, tb.remote_id, tb.owner_hash, tb.updated_at, tb.deleted_at
             FROM tracker_bindings tb
             INNER JOIN sources s ON s.id = tb.source_id
             WHERE s.sync_scope = 'global'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(TrackerBindingRecord {
                source_id: row.get(0)?,
                item_id: row.get(1)?,
                tracker_id: row.get(2)?,
                remote_id: row.get(3)?,
                owner_hash: row.get(4)?,
                updated_at: row.get(5)?,
                deleted_at: row.get(6)?,
            })
        })?;
        for item in rows {
            tracker_bindings.push(item?);
        }
    }

    tx.commit()?;
    Ok(SyncSnapshot {
        format_version: SNAPSHOT_FORMAT_VERSION,
        exported_at: now_ms(),
        sources,
        source_settings,
        settings,
        tracker_bindings,
    })
}

fn import_snapshot_db(db: &mut Connection, snapshot: &SyncSnapshot) -> rusqlite::Result<()> {
    use std::collections::HashMap;

    let tx = db.transaction()?;
    let mut id_remap: HashMap<String, String> = HashMap::new();

    for src in &snapshot.sources {
        if src.sync_scope != "global"
            || src.id.trim().is_empty()
            || src.kind.trim().is_empty()
            || src.name.trim().is_empty()
        {
            continue;
        }
        let mut target_id = src.id.clone();
        let mut existing: Option<(i64, Option<String>)> = tx
            .query_row(
                "SELECT updated_at, credential_id FROM sources WHERE id = ?1",
                params![target_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        if existing.is_none()
            && src.deleted_at.is_none()
            && let (Some(ext_id), Some(acc_id)) = (&src.external_id, &src.account_id)
            && let Some((local_id, local_ts, local_cred)) = tx
                .query_row(
                    "SELECT id, updated_at, credential_id FROM sources
                     WHERE kind = ?1 AND external_id = ?2 AND account_id = ?3 AND deleted_at IS NULL",
                    params![src.kind, ext_id, acc_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, Option<String>>(2)?)),
                )
                .optional()?
        {
            id_remap.insert(src.id.clone(), local_id.clone());
            target_id = local_id;
            existing = Some((local_ts, local_cred));
        }

        if let Some((local_ts, _)) = &existing
            && *local_ts >= src.updated_at
        {
            continue;
        }
        let local_cred = existing.and_then(|(_, cred)| cred);
        let merged = SourceRecord {
            id: target_id,
            credential_id: local_cred,
            ..src.clone()
        };
        upsert_source_db(&tx, &merged)?;
    }

    for entry in &snapshot.source_settings {
        let source_id = id_remap
            .get(&entry.source_id)
            .map(String::as_str)
            .unwrap_or(entry.source_id.as_str());
        let source_exists: bool = tx
            .query_row(
                "SELECT 1 FROM sources WHERE id = ?1",
                params![source_id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if !source_exists {
            continue;
        }
        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT sync_scope, updated_at FROM source_settings WHERE source_id = ?1 AND namespace = ?2",
                params![source_id, entry.namespace],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((scope, local_ts)) = existing
            && (scope == "device" || local_ts >= entry.updated_at)
        {
            continue;
        }
        let value_json =
            serde_json::to_string(&entry.value).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO source_settings (source_id, namespace, sync_scope, value_json, updated_at, deleted_at)
             VALUES (?1, ?2, 'global', ?3, ?4, ?5)
             ON CONFLICT(source_id, namespace) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at,
               deleted_at = excluded.deleted_at
             WHERE source_settings.sync_scope != 'device'",
            params![
                source_id,
                entry.namespace,
                value_json,
                entry.updated_at,
                entry.deleted_at,
            ],
        )?;
    }

    for entry in &snapshot.settings {
        let existing_updated: Option<i64> = tx
            .query_row(
                "SELECT updated_at FROM settings WHERE scope = 'global' AND namespace = ?1",
                params![entry.namespace],
                |row| row.get(0),
            )
            .optional()?;
        if existing_updated.is_some_and(|local_ts| local_ts >= entry.updated_at) {
            continue;
        }
        let value_json =
            serde_json::to_string(&entry.value).map_err(|_| rusqlite::Error::InvalidQuery)?;
        tx.execute(
            "INSERT INTO settings (scope, namespace, value_json, updated_at, deleted_at)
             VALUES ('global', ?1, ?2, ?3, ?4)
             ON CONFLICT(scope, namespace) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at,
               deleted_at = excluded.deleted_at",
            params![
                entry.namespace,
                value_json,
                entry.updated_at,
                entry.deleted_at
            ],
        )?;
    }

    for binding in &snapshot.tracker_bindings {
        let source_id = id_remap
            .get(&binding.source_id)
            .map(String::as_str)
            .unwrap_or(binding.source_id.as_str());
        let source_exists: bool = tx
            .query_row(
                "SELECT 1 FROM sources WHERE id = ?1",
                params![source_id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if !source_exists {
            continue;
        }
        let existing_updated: Option<i64> = tx
            .query_row(
                "SELECT updated_at FROM tracker_bindings
                 WHERE source_id = ?1 AND item_id = ?2 AND tracker_id = ?3",
                params![source_id, binding.item_id, binding.tracker_id],
                |row| row.get(0),
            )
            .optional()?;
        if existing_updated.is_some_and(|local_ts| local_ts >= binding.updated_at) {
            continue;
        }
        let remapped = TrackerBindingRecord {
            source_id: source_id.to_owned(),
            ..binding.clone()
        };
        upsert_tracker_binding_db(&tx, &remapped)?;
    }

    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_db(name: &str) -> (PathBuf, Connection) {
        let dir = std::env::temp_dir().join(format!("nexus-db-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("nexus.db");
        let conn = open_connection(&path).expect("open test db");
        (dir, conn)
    }

    fn sample_source(id: &str, kind: &str, ext: Option<&str>, acct: Option<&str>) -> SourceRecord {
        SourceRecord {
            id: id.to_owned(),
            kind: kind.to_owned(),
            name: format!("Source {id}"),
            enabled: true,
            sort_order: 0,
            external_id: ext.map(str::to_owned),
            account_id: acct.map(str::to_owned),
            credential_id: Some(format!("cred-{id}")),
            sync_scope: "global".to_owned(),
            platform_scope: None,
            config_version: 1,
            config: json!({ "url": "http://192.168.1.10:8096", "username": acct.unwrap_or("user") }),
            created_at: 1000,
            updated_at: 1000,
            deleted_at: None,
        }
    }

    #[test]
    fn set_settings_batch_rolls_back_whole_batch_on_mid_failure() {
        let (dir, mut db) = temp_db("settings-batch");

        db.execute(
            "CREATE TRIGGER fail_mid_batch BEFORE INSERT ON settings
             WHEN NEW.namespace = 'theme'
             BEGIN SELECT RAISE(ABORT, 'boom'); END",
            [],
        )
        .unwrap();

        let entries = vec![
            SettingBatchWrite {
                scope: "global".to_owned(),
                namespace: "app.locale".to_owned(),
                value_json: r#""zh-CN""#.to_owned(),
            },
            SettingBatchWrite {
                scope: "global".to_owned(),
                namespace: "theme".to_owned(),
                value_json: r#"{"appearance":"dark"}"#.to_owned(),
            },
            SettingBatchWrite {
                scope: "device".to_owned(),
                namespace: "playback.local".to_owned(),
                value_json: r#"{"hwdec":"no"}"#.to_owned(),
            },
        ];

        assert!(set_settings_batch_db(&mut db, &entries).is_err());
        assert_eq!(get_setting_db(&db, "global", "app.locale").unwrap(), None);
        assert_eq!(get_setting_db(&db, "global", "theme").unwrap(), None);
        assert_eq!(
            get_setting_db(&db, "device", "playback.local").unwrap(),
            None
        );

        db.execute("DROP TRIGGER fail_mid_batch", []).unwrap();
        set_settings_batch_db(&mut db, &entries).unwrap();
        assert_eq!(
            get_setting_db(&db, "global", "app.locale")
                .unwrap()
                .as_deref(),
            Some(r#""zh-CN""#)
        );
        assert_eq!(
            get_setting_db(&db, "global", "theme").unwrap().as_deref(),
            Some(r#"{"appearance":"dark"}"#)
        );
        assert_eq!(
            get_setting_db(&db, "device", "playback.local")
                .unwrap()
                .as_deref(),
            Some(r#"{"hwdec":"no"}"#)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_account_same_server_and_dedup_index() {
        let (dir, db) = temp_db("multi-acct");

        let alice = sample_source("src-alice", "emby", Some("srv-1"), Some("u-alice"));
        let bob = sample_source("src-bob", "emby", Some("srv-1"), Some("u-bob"));
        let dup_alice = sample_source("src-alice-2", "emby", Some("srv-1"), Some("u-alice"));

        assert!(upsert_source_db(&db, &alice).is_ok());
        assert!(upsert_source_db(&db, &bob).is_ok());
        assert!(upsert_source_db(&db, &dup_alice).is_err());

        let listed = list_sources_db(&db, false).unwrap();
        assert_eq!(listed.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn polymorphic_sources_and_cascade_delete() {
        let (dir, mut db) = temp_db("poly-cascade");

        let local = SourceRecord {
            id: "src-local".to_owned(),
            kind: "local".to_owned(),
            name: "Local Anime".to_owned(),
            enabled: true,
            sort_order: 1,
            external_id: None,
            account_id: None,
            credential_id: None,
            sync_scope: "device".to_owned(),
            platform_scope: Some("linux".to_owned()),
            config_version: 1,
            config: json!({ "roots": ["/mnt/anime"], "watchFs": true }),
            created_at: 1000,
            updated_at: 1000,
            deleted_at: None,
        };
        let webdav = SourceRecord {
            id: "src-dav".to_owned(),
            kind: "webdav".to_owned(),
            name: "NAS WebDAV".to_owned(),
            enabled: true,
            sort_order: 0,
            external_id: None,
            account_id: Some("davuser".to_owned()),
            credential_id: Some("cred-dav".to_owned()),
            sync_scope: "global".to_owned(),
            platform_scope: None,
            config_version: 1,
            config: json!({ "url": "https://dav.example.com", "rootPath": "/media" }),
            created_at: 1001,
            updated_at: 1001,
            deleted_at: None,
        };

        upsert_source_db(&db, &local).unwrap();
        upsert_source_db(&db, &webdav).unwrap();
        set_source_setting_db(
            &db,
            "src-dav",
            "home.hidden_libraries",
            "global",
            r#"["lib-1"]"#,
        )
        .unwrap();
        upsert_tracker_binding_db(
            &db,
            &TrackerBindingRecord {
                source_id: "src-dav".to_owned(),
                item_id: "item-1".to_owned(),
                tracker_id: "bangumi".to_owned(),
                remote_id: "400602".to_owned(),
                owner_hash: None,
                updated_at: 2000,
                deleted_at: None,
            },
        )
        .unwrap();

        let listed = list_sources_db(&db, false).unwrap();
        assert_eq!(listed[0].id, "src-dav");
        assert_eq!(listed[1].id, "src-local");

        // Export excludes device-scoped local source and strips credentialId
        let snap = export_snapshot_db(&mut db).unwrap();
        assert_eq!(snap.sources.len(), 1);
        assert_eq!(snap.sources[0].id, "src-dav");
        assert_eq!(snap.sources[0].credential_id, None);
        assert_eq!(snap.source_settings.len(), 1);
        assert_eq!(snap.tracker_bindings.len(), 1);

        // Hard delete cascades
        db.execute("DELETE FROM sources WHERE id = 'src-dav'", [])
            .unwrap();
        assert_eq!(
            get_source_setting_db(&db, "src-dav", "home.hidden_libraries").unwrap(),
            None
        );
        assert!(list_tracker_bindings_db(&db, "src-dav").unwrap().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_import_merges_lww_and_preserves_local_credentials_and_device_settings() {
        let (dir, mut db) = temp_db("snapshot-merge");

        let local_src = sample_source("src-1", "emby", Some("srv-1"), Some("u-1"));
        upsert_source_db(&db, &local_src).unwrap();
        set_setting_db(&db, "device", "playback.local", r#"{"hwdec":"vaapi"}"#).unwrap();
        set_setting_db(&db, "global", "app.locale", r#""zh-CN""#).unwrap();

        let incoming = SyncSnapshot {
            format_version: SNAPSHOT_FORMAT_VERSION,
            exported_at: 9999,
            sources: vec![SourceRecord {
                name: "Renamed From Cloud".to_owned(),
                credential_id: None,
                updated_at: 5000,
                ..local_src.clone()
            }],
            source_settings: vec![],
            settings: vec![SettingSnapshotEntry {
                namespace: "app.locale".to_owned(),
                value: json!("en"),
                updated_at: now_ms() + 10_000,
                deleted_at: None,
            }],
            tracker_bindings: vec![],
        };

        import_snapshot_db(&mut db, &incoming).unwrap();

        let listed = list_sources_db(&db, false).unwrap();
        assert_eq!(listed[0].name, "Renamed From Cloud");
        // Local credentialId must survive cloud merge
        assert_eq!(listed[0].credential_id.as_deref(), Some("cred-src-1"));
        // Global setting updated
        assert_eq!(
            get_setting_db(&db, "global", "app.locale")
                .unwrap()
                .as_deref(),
            Some(r#""en""#)
        );
        // Device setting untouched
        assert_eq!(
            get_setting_db(&db, "device", "playback.local")
                .unwrap()
                .as_deref(),
            Some(r#"{"hwdec":"vaapi"}"#)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_import_reconciles_cross_device_duplicate_account_and_skips_orphan_fks() {
        let (dir, mut db) = temp_db("snapshot-dedup");

        let local_src = sample_source("local-uuid", "emby", Some("srv-1"), Some("u-1"));
        upsert_source_db(&db, &local_src).unwrap();
        set_source_setting_db(
            &db,
            "local-uuid",
            "device.only",
            "device",
            r#"{"local":true}"#,
        )
        .unwrap();

        let incoming = SyncSnapshot {
            format_version: SNAPSHOT_FORMAT_VERSION,
            exported_at: 9999,
            sources: vec![SourceRecord {
                id: "remote-uuid".to_owned(),
                name: "Renamed On Windows".to_owned(),
                credential_id: None,
                updated_at: 5000,
                ..local_src.clone()
            }],
            source_settings: vec![
                SourceSettingSnapshotEntry {
                    source_id: "remote-uuid".to_owned(),
                    namespace: "home.hidden_libraries".to_owned(),
                    value: json!(["lib-a"]),
                    updated_at: 6000,
                    deleted_at: None,
                },
                SourceSettingSnapshotEntry {
                    source_id: "remote-uuid".to_owned(),
                    namespace: "device.only".to_owned(),
                    value: json!({"local": false}),
                    updated_at: now_ms() + 10_000,
                    deleted_at: None,
                },
                SourceSettingSnapshotEntry {
                    source_id: "missing-source".to_owned(),
                    namespace: "home.hidden_libraries".to_owned(),
                    value: json!(["lib-orphan"]),
                    updated_at: 6000,
                    deleted_at: None,
                },
            ],
            settings: vec![],
            tracker_bindings: vec![
                TrackerBindingRecord {
                    source_id: "remote-uuid".to_owned(),
                    item_id: "item-1".to_owned(),
                    tracker_id: "anilist".to_owned(),
                    remote_id: "123".to_owned(),
                    owner_hash: None,
                    updated_at: 6000,
                    deleted_at: None,
                },
                TrackerBindingRecord {
                    source_id: "missing-source".to_owned(),
                    item_id: "item-2".to_owned(),
                    tracker_id: "anilist".to_owned(),
                    remote_id: "456".to_owned(),
                    owner_hash: None,
                    updated_at: 6000,
                    deleted_at: None,
                },
            ],
        };

        import_snapshot_db(&mut db, &incoming).unwrap();

        let listed = list_sources_db(&db, false).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "local-uuid");
        assert_eq!(listed[0].name, "Renamed On Windows");
        assert_eq!(listed[0].credential_id.as_deref(), Some("cred-local-uuid"));
        assert_eq!(
            get_source_setting_db(&db, "local-uuid", "home.hidden_libraries")
                .unwrap()
                .as_deref(),
            Some(r#"["lib-a"]"#)
        );
        // Device-scoped source_setting must not be overwritten by global import
        assert_eq!(
            get_source_setting_db(&db, "local-uuid", "device.only")
                .unwrap()
                .as_deref(),
            Some(r#"{"local":true}"#)
        );
        let bindings = list_tracker_bindings_db(&db, "local-uuid").unwrap();
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].remote_id, "123");

        let _ = fs::remove_dir_all(&dir);
    }
}
