use rusqlite::{params, Connection, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Clip {
    pub id: i64,
    pub clip_type: String, // "image" | "file" | "link" | "text"
    pub title: String,
    pub content: String,
    pub source_app: String,
    pub domain: Option<String>,
    pub file_ext: Option<String>,
    pub meta_info: Option<String>,
    pub thumb_path: Option<String>,
    pub created_at: i64, // unix ms
}

pub struct Database {
    pub conn: Mutex<Connection>,
    pub media_dir: PathBuf,
}

impl Database {
    pub fn open(app_data_dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&app_data_dir).ok();
        let media_dir = app_data_dir.join("media");
        std::fs::create_dir_all(&media_dir).ok();

        let db_path = app_data_dir.join("cliptimeline.db");
        let conn = Connection::open(db_path)?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS clips (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                clip_type TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                source_app TEXT NOT NULL,
                domain TEXT,
                file_ext TEXT,
                meta_info TEXT,
                thumb_path TEXT,
                content_hash TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_clips_created_at ON clips(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_clips_hash ON clips(content_hash);
            ",
        )?;

        Ok(Self {
            conn: Mutex::new(conn),
            media_dir,
        })
    }

    pub fn insert_clip(
        &self,
        clip_type: &str,
        title: &str,
        content: &str,
        source_app: &str,
        domain: Option<&str>,
        file_ext: Option<&str>,
        meta_info: Option<&str>,
        thumb_path: Option<&str>,
        content_hash: &str,
        created_at: i64,
    ) -> Result<Option<Clip>> {
        let conn = self.conn.lock().unwrap();

        // Deduplicate if the most recent clip has the same hash
        let last_hash: Option<String> = conn
            .query_row(
                "SELECT content_hash FROM clips ORDER BY created_at DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .ok();

        if last_hash.as_deref() == Some(content_hash) {
            return Ok(None);
        }

        conn.execute(
            "INSERT INTO clips (clip_type, title, content, source_app, domain, file_ext, meta_info, thumb_path, content_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                clip_type,
                title,
                content,
                source_app,
                domain,
                file_ext,
                meta_info,
                thumb_path,
                content_hash,
                created_at
            ],
        )?;

        let id = conn.last_insert_rowid();
        Ok(Some(Clip {
            id,
            clip_type: clip_type.to_string(),
            title: title.to_string(),
            content: content.to_string(),
            source_app: source_app.to_string(),
            domain: domain.map(|s| s.to_string()),
            file_ext: file_ext.map(|s| s.to_string()),
            meta_info: meta_info.map(|s| s.to_string()),
            thumb_path: thumb_path.map(|s| s.to_string()),
            created_at,
        }))
    }

    pub fn list_clips(&self, limit: i64) -> Result<Vec<Clip>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, clip_type, title, content, source_app, domain, file_ext, meta_info, thumb_path, created_at
             FROM clips
             ORDER BY created_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit], |row| {
            Ok(Clip {
                id: row.get(0)?,
                clip_type: row.get(1)?,
                title: row.get(2)?,
                content: row.get(3)?,
                source_app: row.get(4)?,
                domain: row.get(5)?,
                file_ext: row.get(6)?,
                meta_info: row.get(7)?,
                thumb_path: row.get(8)?,
                created_at: row.get(9)?,
            })
        })?;

        let mut list = Vec::new();
        for item in rows {
            list.push(item?);
        }
        list.reverse(); // chronological order for timeline
        Ok(list)
    }

    pub fn delete_clip(&self, id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let thumb: Option<String> = conn
            .query_row("SELECT thumb_path FROM clips WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .ok()
            .flatten();

        if let Some(p) = thumb {
            let path = std::path::Path::new(&p);
            if path.starts_with(&self.media_dir) {
                let _ = std::fs::remove_file(path);
            }
        }
        conn.execute("DELETE FROM clips WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn delete_clips_batch(&self, ids: &[i64]) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut removed = 0usize;
        for &id in ids {
            let thumb: Option<String> = tx
                .query_row("SELECT thumb_path FROM clips WHERE id = ?1", params![id], |r| {
                    r.get(0)
                })
                .ok()
                .flatten();
            if let Some(p) = thumb {
                let path = std::path::Path::new(&p);
                if path.starts_with(&self.media_dir) {
                    let _ = std::fs::remove_file(path);
                }
            }
            removed += tx.execute("DELETE FROM clips WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(removed)
    }

    pub fn clear_all(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM clips", [])?;
        if let Ok(entries) = std::fs::read_dir(&self.media_dir) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        Ok(())
    }

    pub fn cleanup_older_than(&self, days: i64) -> Result<()> {
        let cutoff = now_ms() - days * 24 * 60 * 60 * 1000;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thumb_path FROM clips WHERE created_at < ?1 AND thumb_path IS NOT NULL",
        )?;
        let paths: Vec<String> = stmt
            .query_map(params![cutoff], |r| r.get(0))?
            .flatten()
            .collect();
        for p in paths {
            let path = std::path::Path::new(&p);
            if path.starts_with(&self.media_dir) {
                let _ = std::fs::remove_file(path);
            }
        }
        conn.execute("DELETE FROM clips WHERE created_at < ?1", params![cutoff])?;
        Ok(())
    }

    pub fn get_clip(&self, id: i64) -> Result<Option<Clip>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, clip_type, title, content, source_app, domain, file_ext, meta_info, thumb_path, created_at
             FROM clips WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], |row| {
            Ok(Clip {
                id: row.get(0)?,
                clip_type: row.get(1)?,
                title: row.get(2)?,
                content: row.get(3)?,
                source_app: row.get(4)?,
                domain: row.get(5)?,
                file_ext: row.get(6)?,
                meta_info: row.get(7)?,
                thumb_path: row.get(8)?,
                created_at: row.get(9)?,
            })
        })?;
        Ok(rows.next().transpose()?)
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
