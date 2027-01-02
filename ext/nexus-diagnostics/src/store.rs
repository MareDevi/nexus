use super::*;
use rusqlite::{Connection, Result, params};
use std::collections::VecDeque;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const DAY: i64 = 86_400_000;
const BUDGET: i64 = 30_000_000;
const SCHEMA_VERSION: i32 = 2;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS runs(
  run TEXT PRIMARY KEY,
  started INTEGER,
  closed INTEGER
);
CREATE TABLE IF NOT EXISTS sessions(
  sid TEXT PRIMARY KEY,
  run TEXT,
  started INTEGER,
  last INTEGER,
  kind TEXT
);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT,
  seq INTEGER,
  at INTEGER,
  elapsed INTEGER,
  module TEXT,
  level TEXT,
  code TEXT,
  message TEXT,
  error TEXT,
  location TEXT,
  stack TEXT,
  context TEXT,
  data TEXT,
  UNIQUE(sid, seq)
);
CREATE INDEX IF NOT EXISTS session_events ON events(sid, id);
CREATE INDEX IF NOT EXISTS by_time ON events(at, id);
CREATE INDEX IF NOT EXISTS by_level ON events(level, id);
CREATE INDEX IF NOT EXISTS by_module ON events(module, id);
CREATE INDEX IF NOT EXISTS recent ON sessions(last);
PRAGMA user_version = 2;";

fn directory() -> Option<PathBuf> {
    let absolute = |k| {
        std::env::var_os(k)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    #[cfg(windows)]
    let root = absolute("XDG_STATE_HOME")
        .or_else(|| absolute("LOCALAPPDATA"))
        .or_else(|| absolute("USERPROFILE").map(|p| p.join("AppData").join("Local")))?;
    #[cfg(not(windows))]
    let root =
        absolute("XDG_STATE_HOME").or_else(|| absolute("HOME").map(|p| p.join(".local/state")))?;
    Some(root.join("nexus").join("logs"))
}

fn remove_db_files(file: &Path) -> std::io::Result<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let target = if suffix.is_empty() {
            file.to_path_buf()
        } else {
            let mut s = file.as_os_str().to_os_string();
            s.push(suffix);
            PathBuf::from(s)
        };
        if let Err(err) = fs::remove_file(&target)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            return Err(err);
        }
    }
    Ok(())
}

fn has_required_columns(db: &Connection) -> bool {
    let Ok(mut stmt) = db.prepare("PRAGMA table_info(events)") else {
        return false;
    };
    let Ok(cols) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    let names: Vec<String> = cols.filter_map(|c| c.ok()).collect();
    ["message", "error", "location", "stack", "context"]
        .iter()
        .all(|req| names.iter().any(|n| n == req))
}

fn open_at_path(file: &Path) -> Result<Connection> {
    let open = || -> Result<Connection> {
        let db = Connection::open_with_flags(
            file,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
                | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        #[cfg(unix)]
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
        db.busy_timeout(Duration::from_millis(60))?;
        Ok(db)
    };

    let needs_rebuild = match open() {
        Ok(db) => {
            let version = db.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0));
            let has_events = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='events')",
                [],
                |r| r.get::<_, bool>(0),
            );
            match (version, has_events) {
                (Ok(0), Ok(false)) => {
                    init(&db)?;
                    return Ok(db);
                }
                (Ok(v), Ok(true)) if v == SCHEMA_VERSION && has_required_columns(&db) => {
                    init(&db)?;
                    return Ok(db);
                }
                _ => {
                    drop(db);
                    true
                }
            }
        }
        Err(_) => true,
    };

    if needs_rebuild {
        remove_db_files(file).map_err(|_| rusqlite::Error::InvalidPath(file.to_path_buf()))?;
        let fresh = open()?;
        init(&fresh)?;
        return Ok(fresh);
    }

    unreachable!()
}

fn open_database() -> Result<Connection> {
    let dir = directory().ok_or(rusqlite::Error::InvalidPath(PathBuf::new()))?;
    let invalid = || rusqlite::Error::InvalidPath(dir.clone());
    fs::create_dir_all(&dir).map_err(|_| invalid())?;
    if !dir.symlink_metadata().map_err(|_| invalid())?.is_dir() {
        return Err(invalid());
    }
    #[cfg(unix)]
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| invalid())?;
    open_at_path(&dir.join("history.sqlite3"))
}

fn init(db: &Connection) -> Result<()> {
    db.execute_batch(SCHEMA)?;
    prune(db, now())
}

fn prune(db: &Connection, at: i64) -> Result<()> {
    db.execute("DELETE FROM events WHERE at < ?1", [at - 7 * DAY])?;
    let pages: i64 = db.query_row(
        "SELECT (page_count-freelist_count)*page_size FROM pragma_page_count,pragma_freelist_count,pragma_page_size",
        [],
        |r| r.get(0),
    )?;
    if pages > BUDGET {
        db.execute(
            "DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT (SELECT count(*)/10+1 FROM events))",
            [],
        )?;
    }
    db.execute(
        "DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.sid=sessions.sid)",
        [],
    )?;
    db.execute(
        "DELETE FROM runs WHERE started < ?1 AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.run=runs.run)",
        [at - 7 * DAY],
    )?;
    Ok(())
}

fn insert(db: &Connection, r: &Record) -> Result<()> {
    let e = &r.event;
    let sid = format!("{}-{}", r.run, e.sid);
    let module = e.module.as_str();
    let level = e.level.as_str();
    let kind = if e.sid == 0 {
        "app"
    } else if matches!(module, "progress" | "mpv" | "playback") {
        "playback"
    } else {
        module
    };
    let mut stmt = db.prepare_cached(
        "INSERT INTO sessions VALUES(?1,?2,?3,?3,?4)
         ON CONFLICT(sid) DO UPDATE SET last=max(last,excluded.last),started=min(started,excluded.started)",
    )?;
    stmt.execute(params![sid, r.run, r.at, kind])?;

    if matches!(e.code.as_str(), "progress.saved" | "progress.failed") && e.count > 1 {
        db.prepare_cached(
            "DELETE FROM events WHERE id=(SELECT id FROM events WHERE sid=?1 ORDER BY id DESC LIMIT 1)
             AND code=?2 AND seq<?3 AND json_extract(data,'$.http') IS ?4
             AND json_extract(data,'$.count')=?5",
        )?
        .execute(params![sid, e.code, r.seq as i64, e.http, e.count - 1])?;
    }

    let message = e.summary();
    let context_str = e
        .context
        .as_ref()
        .map(|v| v.to_string())
        .unwrap_or_default();

    db.prepare_cached(
        "INSERT OR IGNORE INTO events(sid,seq,at,elapsed,module,level,code,message,error,location,stack,context,data)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
    )?
    .execute(params![
        sid,
        r.seq as i64,
        r.at,
        r.elapsed as i64,
        module,
        level,
        e.code,
        message,
        e.error.as_deref().unwrap_or(""),
        e.location.as_deref().unwrap_or(""),
        e.stack.as_deref().unwrap_or(""),
        context_str,
        json!(e).to_string()
    ])?;

    if e.code == "app.quit" {
        db.execute(
            "UPDATE runs SET closed=?2 WHERE run=?1",
            params![r.run, r.at],
        )?;
    }
    Ok(())
}

pub(super) struct Storage {
    db: Option<Connection>,
    backlog: VecDeque<Record>,
    retry: Instant,
    maintenance: Instant,
    registered: bool,
    lost: u64,
}

impl Storage {
    pub fn open() -> Self {
        Self {
            db: open_database().ok(),
            backlog: VecDeque::new(),
            retry: Instant::now() + Duration::from_secs(30),
            maintenance: Instant::now(),
            registered: false,
            lost: 0,
        }
    }

    fn persist(&mut self, rows: &[Record]) -> Result<()> {
        let svc = service();
        let db = self.db.as_mut().ok_or(rusqlite::Error::InvalidQuery)?;
        let tx = db.transaction()?;
        if !self.registered {
            let previous: bool = tx.query_row(
                "SELECT coalesce((SELECT closed IS NULL FROM runs WHERE run<>?1 ORDER BY started DESC LIMIT 1),0)",
                [&svc.run],
                |r| r.get(0),
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO runs(run,started) VALUES(?1,?2)",
                params![svc.run, now()],
            )?;
            if previous {
                insert(&tx, &svc.capture(Event::new("app.unfinished", 0)))?;
            }
        }
        for r in self.backlog.iter().chain(rows) {
            insert(&tx, r)?;
        }
        if self.lost > 0 {
            let mut gap = Event::new("app.gap", 0);
            gap.count = self.lost.min(u32::MAX as u64) as u32;
            insert(&tx, &svc.capture(gap))?;
        }
        if self.maintenance.elapsed() >= Duration::from_secs(60) {
            prune(&tx, now())?;
            self.maintenance = Instant::now();
        }
        tx.commit()?;
        self.registered = true;
        self.backlog.clear();
        self.lost = 0;
        Ok(())
    }

    pub fn write(&mut self, rows: &[Record]) {
        if self.db.is_none() && Instant::now() >= self.retry {
            self.db = open_database().ok();
            self.retry = Instant::now() + Duration::from_secs(30);
        }
        if self.db.is_some() {
            if self.persist(rows).is_ok() {
                return;
            }
            self.db = None;
            self.retry = Instant::now() + Duration::from_secs(30);
        }
        for r in rows {
            if self.backlog.len() >= 512 {
                self.backlog.pop_front();
                self.lost += 1;
            }
            self.backlog.push_back(r.clone());
        }
    }

    pub fn clear(&mut self) -> Result<String> {
        self.backlog.clear();
        self.lost = 0;
        if let Some(db) = &self.db {
            db.execute("DELETE FROM events", [])?;
            db.execute("DELETE FROM sessions", [])?;
        }
        Ok(json!({"ok": true}).to_string())
    }

    pub fn query(&mut self, f: &Filter) -> Result<String> {
        if self.db.is_none() && Instant::now() >= self.retry {
            self.write(&[]);
        }
        let memory;
        let db = if let Some(db) = &self.db {
            db
        } else {
            memory = Connection::open_in_memory()?;
            memory.execute_batch(SCHEMA)?;
            for row in &self.backlog {
                insert(&memory, row)?;
            }
            &memory
        };

        let mut result =
            if self.db.is_some() && !f.sessions && !f.export && f.before == 0 && f.since == 0 {
                let newest: i64 =
                    db.query_row("SELECT coalesce(max(id),0) FROM events", [], |r| r.get(0))?;
                let total: i64 = db.query_row("SELECT count(*) FROM events", [], |r| r.get(0))?;
                let revision = format!("{}-{newest}-{total}", db.total_changes());
                if f.revision == revision {
                    json!({"unchanged":true})
                } else {
                    let mut page = read(db, f)?;
                    page["revision"] = json!(revision);
                    page
                }
            } else {
                read(db, f)?
            };
        result["memory"] = json!(self.db.is_none());
        result["lost"] = json!(self.lost);
        result["verbose"] = json!(service().remaining());
        result["dev"] = json!(cfg!(debug_assertions));
        Ok(result.to_string())
    }
}

fn level_counts(db: &Connection, sid: &str) -> Result<Value> {
    let mut stmt = db.prepare_cached(
        "SELECT level, count(*) FROM events WHERE (?1='' OR sid=?1) GROUP BY level",
    )?;
    let mut total = 0i64;
    let mut error = 0i64;
    let mut warn = 0i64;
    let mut info = 0i64;
    let mut debug = 0i64;
    let mut recovered = 0i64;
    let rows = stmt.query_map([sid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    for row in rows {
        let (lvl, cnt) = row?;
        total += cnt;
        match lvl.as_str() {
            "error" => error = cnt,
            "warn" => warn = cnt,
            "info" => info = cnt,
            "debug" => debug = cnt,
            "recovered" => recovered = cnt,
            _ => {}
        }
    }
    Ok(json!({
        "total": total,
        "error": error,
        "warn": warn,
        "info": info,
        "debug": debug,
        "recovered": recovered
    }))
}

fn read(db: &Connection, f: &Filter) -> Result<Value> {
    if f.counts_only {
        let counts = level_counts(db, &f.sid)?;
        return Ok(json!({"counts": counts}));
    }
    if f.sessions {
        let mut s = db.prepare_cached(
            "SELECT sid,kind,started,last,rowid FROM sessions
             WHERE last>=?1 AND (?2='' OR kind=?2) AND (?3=0 OR rowid<?3)
             AND (?4='' OR sid=?4) ORDER BY rowid DESC LIMIT 101",
        )?;
        let items = s
            .query_map(params![f.since, f.module, f.before, f.sid], |r| {
                Ok(json!({
                    "sid": r.get::<_, String>(0)?,
                    "kind": r.get::<_, String>(1)?,
                    "at": r.get::<_, i64>(2)?,
                    "last": r.get::<_, i64>(3)?,
                    "id": r.get::<_, i64>(4)?
                }))
            })?
            .collect::<Result<Vec<_>>>()?;
        return Ok(json!({"rows": items}));
    }

    let limit: i64 = if f.export { 1001 } else { 101 };
    let mut s = db.prepare_cached(
        "SELECT id,sid,at,module,level,code,message,error,location,stack,context,data,elapsed,seq
         FROM events
         WHERE (?1='' OR sid=?1)
           AND (?2='' OR module=?2)
           AND (?3='' OR level=?3 OR (?3='issues' AND level IN ('warn','error','recovered')))
           AND (?4='' OR instr(lower(message||' '||error||' '||location||' '||code||' '||module||' '||context||' '||sid), lower(?4))>0
                OR (?8<>'' AND instr(?8, ','||code||',')>0))
           AND (?5=0 OR id<?5)
           AND at>=?6
         ORDER BY id DESC LIMIT ?7",
    )?;
    let mut rows = s
        .query_map(
            params![
                f.sid,
                f.module,
                f.level,
                f.search,
                f.before,
                f.since,
                limit,
                f.codes
            ],
            |r| {
                let raw: String = r.get(11)?;
                let event: Event =
                    serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
                let err_str: String = r.get(7)?;
                let loc_str: String = r.get(8)?;
                let stack_str: String = r.get(9)?;
                let ctx_str: String = r.get(10)?;
                let context_val: Option<Value> = if ctx_str.is_empty() {
                    None
                } else {
                    serde_json::from_str(&ctx_str).ok()
                };
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "sid": r.get::<_, String>(1)?,
                    "at": r.get::<_, i64>(2)?,
                    "module": r.get::<_, String>(3)?,
                    "level": r.get::<_, String>(4)?,
                    "code": r.get::<_, String>(5)?,
                    "label": r.get::<_, String>(6)?,
                    "message": r.get::<_, String>(6)?,
                    "error": if err_str.is_empty() { Value::Null } else { Value::String(err_str) },
                    "location": if loc_str.is_empty() { Value::Null } else { Value::String(loc_str) },
                    "stack": if stack_str.is_empty() { Value::Null } else { Value::String(stack_str) },
                    "context": context_val.unwrap_or(Value::Null),
                    "event": event,
                    "elapsed": r.get::<_, i64>(12)?,
                    "seq": r.get::<_, i64>(13)?
                }))
            },
        )?
        .collect::<Result<Vec<_>>>()?;

    let more = rows.len() == limit as usize;
    rows.truncate((limit - 1) as usize);
    let counts = level_counts(db, &f.sid)?;
    Ok(json!({"rows": rows, "more": more, "counts": counts}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(mut event: Event, seq: u64) -> Record {
        event.sanitize();
        Record {
            event,
            run: "AB-1".into(),
            at: now(),
            seq,
            elapsed: seq * 10,
        }
    }

    #[test]
    fn rebuilds_incompatible_legacy_database_automatically() -> Result<()> {
        let path = std::env::temp_dir().join(format!(
            "nexus-rebuild-{}-{}.sqlite3",
            std::process::id(),
            now()
        ));
        // Create legacy v1 schema without message/error/location/stack/context columns
        {
            let legacy = Connection::open(&path)?;
            legacy.execute_batch(
                "CREATE TABLE events(id INTEGER PRIMARY KEY, sid TEXT, summary TEXT);
                 INSERT INTO events(sid, summary) VALUES ('old', 'legacy');
                 PRAGMA user_version = 1;",
            )?;
        }
        let fresh = open_at_path(&path)?;
        let version: i32 = fresh.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        assert_eq!(version, SCHEMA_VERSION);
        let count: i64 = fresh.query_row("SELECT count(*) FROM events", [], |r| r.get(0))?;
        assert_eq!(count, 0);

        let e = Event::log("mpv", "error", "GLSL compile failed")
            .with_code("mpv.shader_error")
            .with_error("undeclared identifier 'HOOKED_tex'")
            .with_location("ext/nexus-mpv/src/playback.rs:390")
            .with_context(json!({ "shader": "Anime4K.glsl", "api_key": "secret123" }));
        insert(&fresh, &row(e, 1))?;

        let result = read(&fresh, &Filter::default())?;
        assert_eq!(result["counts"]["error"], 1);
        assert_eq!(
            result["rows"][0]["location"],
            "ext/nexus-mpv/src/playback.rs:390"
        );
        assert_eq!(result["rows"][0]["context"]["api_key"], "<redacted>");
        assert_eq!(result["rows"][0]["context"]["shader"], "Anime4K.glsl");

        drop(fresh);
        let _ = remove_db_files(&path);
        Ok(())
    }

    #[test]
    fn rebuilds_corrupt_database_file_automatically() -> Result<()> {
        let path = std::env::temp_dir().join(format!(
            "nexus-corrupt-{}-{}.sqlite3",
            std::process::id(),
            now()
        ));
        fs::write(&path, b"not a valid sqlite database file at all").unwrap();
        let fresh = open_at_path(&path)?;
        let counts = read(
            &fresh,
            &Filter {
                counts_only: true,
                ..Filter::default()
            },
        )?;
        assert_eq!(counts["counts"]["total"], 0);
        drop(fresh);
        let _ = remove_db_files(&path);
        Ok(())
    }

    #[test]
    fn search_filters_by_message_error_location_and_clear_empties_store() -> Result<()> {
        let db = Connection::open_in_memory()?;
        init(&db)?;
        insert(
            &db,
            &row(
                Event::log("http", "error", "POST /Sessions/Playing/Stopped failed")
                    .with_error("503 Service Unavailable")
                    .with_location("src/lib/http.ts:84"),
                1,
            ),
        )?;
        insert(
            &db,
            &row(Event::log("library", "info", "Home shelf loaded"), 2),
        )?;

        let found = read(
            &db,
            &Filter {
                search: "http.ts:84".into(),
                ..Filter::default()
            },
        )?;
        assert_eq!(found["rows"].as_array().unwrap().len(), 1);
        assert_eq!(found["rows"][0]["module"], "http");
        assert_eq!(found["counts"]["total"], 2);
        assert_eq!(found["counts"]["error"], 1);
        assert_eq!(found["counts"]["info"], 1);

        let mut storage = Storage {
            db: Some(db),
            backlog: VecDeque::new(),
            retry: Instant::now() + Duration::from_secs(30),
            maintenance: Instant::now(),
            registered: true,
            lost: 0,
        };
        storage.clear()?;
        let after: Value = serde_json::from_str(&storage.query(&Filter::default())?).unwrap();
        assert_eq!(after["rows"].as_array().unwrap().len(), 0);
        assert_eq!(after["counts"]["total"], 0);
        Ok(())
    }
}
