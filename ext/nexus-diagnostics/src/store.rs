use super::*;
use rusqlite::{Connection, Result, params};
use std::collections::VecDeque;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

const DAY: i64 = 86_400_000;
const BUDGET: i64 = 30_000_000;
const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS runs(run TEXT PRIMARY KEY, started INTEGER, closed INTEGER);
CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, run TEXT, started INTEGER, last INTEGER, kind TEXT);
CREATE TABLE IF NOT EXISTS events(
 id INTEGER PRIMARY KEY AUTOINCREMENT,sid TEXT,seq INTEGER,at INTEGER,elapsed INTEGER,
 module TEXT, level TEXT,code TEXT,summary TEXT,data TEXT,
 UNIQUE(sid,seq));
CREATE INDEX IF NOT EXISTS session_events ON events(sid,id);
CREATE INDEX IF NOT EXISTS by_time ON events(at,id);
CREATE INDEX IF NOT EXISTS recent ON sessions(last);
PRAGMA user_version=1;";

fn directory() -> Option<PathBuf> {
    let absolute = |k| {
        std::env::var_os(k)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let root =
        absolute("XDG_STATE_HOME").or_else(|| absolute("HOME").map(|p| p.join(".local/state")))?;
    Some(root.join("nexus/logs"))
}

fn open_database() -> Result<Connection> {
    let dir = directory().ok_or(rusqlite::Error::InvalidPath(PathBuf::new()))?;
    let invalid = || rusqlite::Error::InvalidPath(dir.clone());
    fs::create_dir_all(&dir).map_err(|_| invalid())?;
    if !dir.symlink_metadata().map_err(|_| invalid())?.is_dir() {
        return Err(invalid());
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| invalid())?;
    let file = dir.join("history.sqlite3");
    let db = Connection::open_with_flags(
        &file,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
            | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    fs::set_permissions(file, fs::Permissions::from_mode(0o600)).map_err(|_| invalid())?;
    db.busy_timeout(Duration::from_millis(60))?;
    init(&db)?;
    Ok(db)
}

fn init(db: &Connection) -> Result<()> {
    let version: i32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version > 1 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    db.execute_batch(SCHEMA)?;
    prune(db, now())
}

fn prune(db: &Connection, at: i64) -> Result<()> {
    db.execute("DELETE FROM events WHERE at < ?1", [at - 7 * DAY])?;
    let pages:i64=db.query_row("SELECT (page_count-freelist_count)*page_size FROM pragma_page_count,pragma_freelist_count,pragma_page_size",[],|r|r.get(0))?;
    if pages > BUDGET {
        // Leave headroom so cleanup does not run for every incoming batch.
        db.execute("DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY id LIMIT (SELECT count(*)/10+1 FROM events))",[])?;
    }
    db.execute(
        "DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.sid=sessions.sid)",
        [],
    )?;
    db.execute("DELETE FROM runs WHERE started < ?1 AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.run=runs.run)",[at-7*DAY])?;
    Ok(())
}

fn insert(db: &Connection, r: &Record) -> Result<()> {
    let e = &r.event;
    let sid = format!("{}-{}", r.run, e.sid);
    let (module, level, _) = definition(&e.code).ok_or(rusqlite::Error::InvalidQuery)?;
    let kind = if e.sid == 0 {
        "app"
    } else if matches!(module, "progress" | "mpv" | "playback") {
        "playback"
    } else {
        module
    };
    let mut stmt=db.prepare_cached("INSERT INTO sessions VALUES(?1,?2,?3,?3,?4)
        ON CONFLICT(sid) DO UPDATE SET last=max(last,excluded.last),started=min(started,excluded.started)")?;
    stmt.execute(params![sid, r.run, r.at, kind])?;
    // Replace only the preceding heartbeat in this session. A recovery,
    // different response or a late reply ends the streak.
    if matches!(e.code.as_str(), "progress.saved" | "progress.failed") && e.count > 1 {
        db.prepare_cached("DELETE FROM events WHERE id=(SELECT id FROM events WHERE sid=?1 ORDER BY id DESC LIMIT 1)
            AND code=?2 AND seq<?3 AND json_extract(data,'$.http') IS ?4
            AND json_extract(data,'$.count')=?5")?.execute(params![sid,e.code,r.seq as i64,e.http,e.count-1])?;
    }
    db.prepare_cached(
        "INSERT OR IGNORE INTO events(sid,seq,at,elapsed,module,level,code,summary,data)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
    )?
    .execute(params![
        sid,
        r.seq as i64,
        r.at,
        r.elapsed as i64,
        module,
        level,
        e.code,
        e.label(),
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
            let previous:bool=tx.query_row("SELECT coalesce((SELECT closed IS NULL FROM runs WHERE run<>?1 ORDER BY started DESC LIMIT 1),0)",[&svc.run],|r|r.get(0))?;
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
        // A quiet screen only needs the revision and storage health. Replacing a
        // heartbeat allocates a new id, so changes to an existing streak are visible.
        let mut result =
            if self.db.is_some() && !f.sessions && !f.export && f.before == 0 && f.since == 0 {
                let newest: i64 =
                    db.query_row("SELECT coalesce(max(id),0) FROM events", [], |r| r.get(0))?;
                let revision = format!("{}-{newest}", db.total_changes());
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
        Ok(result.to_string())
    }
}

const LEGACY_MODULES: &[(&str, &str)] = &[
    ("app", "应用"),
    ("auth", "连接"),
    ("library", "媒体库"),
    ("cache", "缓存"),
    ("playback", "播放"),
    ("mpv", "播放器"),
    ("progress", "进度"),
];

fn read(db: &Connection, f: &Filter) -> Result<Value> {
    let legacy = LEGACY_MODULES.iter()
        .find(|(key, _)| *key == f.module)
        .map(|(_, label)| *label);
    if f.sessions {
        let mut s = db.prepare_cached(
            "SELECT sid,kind,started,last,rowid FROM sessions
          WHERE last>=?1 AND (?2='' OR kind IN (?2,?5)) AND (?3=0 OR rowid<?3)
          AND (?4='' OR sid=?4) ORDER BY rowid DESC LIMIT 101",
        )?;
        let items = s
            .query_map(params![f.since, f.module, f.before, f.sid, legacy], |r| {
                let kind: String = r.get(1)?;
                let kind = LEGACY_MODULES.iter()
                    .find(|(_, label)| *label == kind)
                    .map_or(kind.as_str(), |(code, _)| *code);
                Ok(json!({
                    "sid":r.get::<_,String>(0)?,"kind":kind,
                    "at":r.get::<_,i64>(2)?,"last":r.get::<_,i64>(3)?,"id":r.get::<_,i64>(4)?
                }))
            })?
            .collect::<Result<Vec<_>>>()?;
        return Ok(json!({"rows":items}));
    }
    if f.export && f.sid.is_empty() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let limit: i64 = if f.export { 1001 } else { 101 };
    let mut s = db.prepare_cached(
        "SELECT id,sid,at,module,level,summary,data,elapsed,seq FROM events
      WHERE (?1='' OR sid=?1) AND (?2='' OR module IN (?2,?8))
       AND (?3='' OR level=?3 OR (?3='issues' AND level IN ('warn','error','recovered')))
       AND (?4='' OR instr(lower(summary||' '||sid||' '||code),lower(?4))>0)
       AND (?5=0 OR id<?5) AND at>=?6 ORDER BY id DESC LIMIT ?7",
    )?;
    let mut rows=s.query_map(params![f.sid,f.module,f.level,f.search,f.before,f.since,limit,legacy],|r|{
        let raw:String=r.get(6)?;
        let event:Event=serde_json::from_str(&raw).map_err(|_|rusqlite::Error::InvalidQuery)?;
        let (module,level,_)=definition(&event.code).ok_or(rusqlite::Error::InvalidQuery)?;
        Ok(json!({"id":r.get::<_,i64>(0)?,"sid":r.get::<_,String>(1)?,"at":r.get::<_,i64>(2)?,
            "module":module,"level":level,
            "label":event.label(),"event":event,"elapsed":r.get::<_,i64>(7)?,"seq":r.get::<_,i64>(8)?}))
    })?.collect::<Result<Vec<_>>>()?;
    let more = rows.len() == limit as usize;
    rows.truncate((limit - 1) as usize);
    if f.export {
        let mut report = format!("Nexus · 本机诊断记录\n{}\n", f.sid);
        if rows.is_empty()
            || !f
                .sid
                .split('-')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        if more {
            report.push_str("仅含最近 1000 条事件\n")
        }
        for row in rows.iter().rev() {
            let e = &row["event"];
            let mut fields = String::new();
            for key in ["position", "confirmed", "sinceAckMs", "request"] {
                if let Some(n) = e[key].as_u64() {
                    fields.push_str(&format!("  {key}={n}"));
                }
            }
            report.push_str(&format!(
                "+{} ms  {}  {}  {}{fields}\n",
                row["elapsed"],
                row["module"].as_str().unwrap_or_default(),
                e["code"].as_str().unwrap_or_default(),
                row["label"].as_str().unwrap_or_default()
            ));
        }
        return Ok(json!({"report":report}));
    }
    Ok(json!({"rows":rows,"more":more}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(code: &str, seq: u64, count: u32) -> Record {
        let mut event = Event::new(code, 1);
        event.count = count;
        Record {
            event,
            run: "AB-1".into(),
            at: now(),
            seq,
            elapsed: seq,
        }
    }

    #[test]
    fn summary_preserves_failure_recovery_and_acknowledgement() -> Result<()> {
        let db = Connection::open_in_memory()?;
        init(&db)?;
        assert!(!record_json(
            r#"{"code":"playback.prepare","sid":1,"url":"private"}"#
        ));
        assert!(!record_json(
            r#"{"code":"playback.prepare","sid":1,"count":"private"}"#
        ));
        for (seq, code, count) in [
            (1, "playback.fallback", 0),
            (2, "mpv.started", 0),
            (3, "progress.failed", 1),
            (4, "progress.failed", 2),
            (5, "progress.recovered", 2),
        ] {
            insert(&db, &row(code, seq, count))?;
        }
        let mut stop = row("progress.stop_failed", 6, 0);
        stop.event.http = Some(503);
        stop.event.position = Some(49);
        stop.event.confirmed = Some(42);
        insert(&db, &stop)?;
        let mut f = Filter {
            sid: "AB-1-1".into(),
            level: "issues".into(),
            ..Filter::default()
        };
        let result = read(&db, &f)?;
        assert_eq!(result["rows"].as_array().unwrap().len(), 4);
        assert_eq!(result["rows"][2]["event"]["count"], 2);
        f.level.clear();
        f.export = true;
        let report = read(&db, &f)?["report"].as_str().unwrap().to_owned();
        for expected in [
            "playback.fallback",
            "mpv.started",
            "progress.recovered",
            "503",
            "confirmed=42",
            "position=49",
        ] {
            assert!(report.contains(expected));
        }
        assert!(!report.contains("private"));
        Ok(())
    }

    #[test]
    fn unavailable_storage_still_exposes_a_bounded_history() -> Result<()> {
        let mut storage = Storage {
            db: None,
            backlog: VecDeque::new(),
            retry: Instant::now() + Duration::from_secs(30),
            maintenance: Instant::now(),
            registered: false,
            lost: 0,
        };
        for seq in 1..=514 {
            storage.write(&[row("mpv.started", seq, 0)]);
        }
        let state: Value = serde_json::from_str(&storage.query(&Filter::default())?).unwrap();
        assert_eq!(state["memory"], true);
        assert_eq!(state["lost"], 2);
        assert_eq!(state["rows"][0]["seq"], 514);
        assert_eq!(storage.backlog.len(), 512);
        Ok(())
    }

    #[test]
    fn pagination_and_retention_survive_reopening() -> Result<()> {
        let path =
            std::env::temp_dir().join(format!("nexus-history-{}-{}.db", std::process::id(), now()));
        {
            let conn = Connection::open(&path)?;
            init(&conn)?;
            for seq in 1..=103 {
                insert(&conn, &row("app.start", seq, 0))?;
            }
        }
        let db = Connection::open(&path)?;
        init(&db)?;
        let mut f = Filter::default();
        let first = read(&db, &f)?;
        assert_eq!(first["more"], true);
        f.before = first["rows"][99]["id"].as_i64().unwrap();
        assert_eq!(read(&db, &f)?["rows"].as_array().unwrap().len(), 3);
        prune(&db, now() + 8 * DAY)?;
        assert_eq!(
            read(
                &db,
                &Filter {
                    sessions: true,
                    ..Filter::default()
                }
            )?["rows"],
            json!([])
        );
        drop(db);
        fs::remove_file(path).unwrap();
        Ok(())
    }
}
