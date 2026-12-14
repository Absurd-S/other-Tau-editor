use super::{common, migrator, replica_library_publication, replica_registration, replica_upgrade};
use crate::{library_files, setting};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum Recovery {
    List,
    Read {
        database: String,
        query: String,
        offset: u32,
    },
    Switch {
        database: String,
        name: String,
    },
    Restore {
        database: String,
        name: String,
        timestamp: u64,
    },
}

const UNAVAILABLE: &str = "RECOVERY_UNAVAILABLE: 资料库不可用";
fn readonly(path: &Path) -> Result<Connection, String> {
    if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(UNAVAILABLE.into());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| UNAVAILABLE)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF")
        .map_err(|_| UNAVAILABLE)?;
    if !db.table_exists(None, "cards").map_err(|_| UNAVAILABLE)? {
        return Err(UNAVAILABLE.into());
    }
    Ok(db)
}

fn local(db: &Connection) -> Result<bool, String> {
    if replica_registration::has_replica_material(db)? {
        return Ok(false);
    }
    if !db
        .table_exists(None, "schema_meta")
        .map_err(|_| UNAVAILABLE)?
    {
        return Ok(true);
    }
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')",
        [],
        |r| r.get(0),
    )
    .map_err(|_| UNAVAILABLE.into())
}

fn local_target(root: &Path, name: &str) -> Result<(), String> {
    let db = readonly(&setting::resolve_database_path_at(root, name)?)?;
    replica_library_publication::validate_existing(root, name, &db)?;
    if !local(&db)? {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

fn backup(root: &Path, name: &str) -> PathBuf {
    root.join("backup")
        .join(crate::chunked_sync::hash(name.as_bytes()))
        .join("before-incremental-sync.db")
}
fn backup_time(path: &Path) -> Option<u64> {
    let time = path
        .symlink_metadata()
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    local(&readonly(path).ok()?)
        .ok()?
        .then_some(time.as_millis() as u64)
}

fn restore(source: &Path, target: &Path) -> Result<(), String> {
    let original = readonly(source)?;
    if !local(&original)? {
        return Err(UNAVAILABLE.into());
    }
    let copy = Connection::open(target).map_err(|_| UNAVAILABLE)?;
    replica_upgrade::copy_database(&original, &copy)?;
    if !local(&copy)?
        || copy
            .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
            .map_err(|_| UNAVAILABLE)?
            != "ok"
    {
        return Err(UNAVAILABLE.into());
    }
    migrator::ensure_main_schema(&copy)?;
    copy.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES('local_generation',?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",rusqlite::params![uuid::Uuid::new_v4().to_string(),common::now_millis()]).map_err(|_|UNAVAILABLE)?;
    Ok(())
}

fn read_cards(db: &Connection, query: &str, offset: u32) -> Result<Value, String> {
    let needle = query.trim().to_lowercase();
    let mut statement=db.prepare("SELECT c.id,t.content FROM cards c JOIN contents t ON t.id=c.content_id ORDER BY c.update_time DESC,c.id DESC").map_err(|_|UNAVAILABLE)?;
    let mut rows = statement.query([]).map_err(|_| UNAVAILABLE)?;
    let mut items = Vec::new();
    let mut skip = offset;
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let text = common::json_content_plain_text(row.get(1).map_err(|_| UNAVAILABLE)?);
        if !needle.is_empty() && !text.to_lowercase().contains(&needle) {
            continue;
        }
        if skip > 0 {
            skip -= 1;
            continue;
        }
        if items.len() == 20 {
            return Ok(json!({"items":items,"more":true}));
        }
        let id: i64 = row.get(0).map_err(|_| UNAVAILABLE)?;
        items.push(json!({"id":id.to_string(),"text":text}));
    }
    Ok(json!({"items":items,"more":false}))
}

fn recover(app: &AppHandle, request: Recovery) -> Result<Value, String> {
    let root = setting::resolve_app_dir(app)?;
    let settings = setting::load_or_init_setting(app)?;
    let active = setting::get_active_database_name(&settings);
    let items = setting::get_database_items(&settings);
    if active.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    let snapshot = backup(&root, &active);
    let (database, name, timestamp) = match request {
        Recovery::List => {
            let names: Vec<_> = items
                .iter()
                .filter(|item| item.name != active && local_target(&root, &item.name).is_ok())
                .map(|item| &item.name)
                .collect();
            return Ok(json!({"database":active,"names":names,"backup":backup_time(&snapshot)}));
        }
        Recovery::Read {
            database,
            query,
            offset,
        } => {
            if database != active {
                return Err("DATABASE_REPLACED".into());
            }
            let db = readonly(&setting::resolve_database_path_at(&root, &active)?)?;
            replica_library_publication::validate_existing(&root, &active, &db)?;
            return read_cards(&db, &query, offset);
        }
        Recovery::Switch { database, name } => (database, name, None),
        Recovery::Restore {
            database,
            name,
            timestamp,
        } => (
            database,
            setting::normalize_database_name(&name)?,
            Some(timestamp),
        ),
    };
    let _switch = crate::ai::lifecycle::begin_switch()?;
    if database != active
        || setting::database_name_key(&name) == setting::database_name_key(&active)
    {
        return Err("DATABASE_REPLACED".into());
    }
    let _target = super::replica_library_lock::acquire(&root, &name)?;
    let activate = || {
        setting::mutate_setting_value(app, |current| {
            if setting::get_active_database_name(current) != active {
                return Err("DATABASE_REPLACED".into());
            }
            if timestamp.is_some() {
                setting::ensure_database_entry(current, &name);
            }
            setting::set_active_database_name(current, &name);
            Ok(())
        })
    };
    if let Some(time) = timestamp {
        if items
            .iter()
            .any(|item| setting::database_name_key(&item.name) == setting::database_name_key(&name))
            || replica_library_publication::reservation(&root, &name)?.is_some()
        {
            return Err("DB_ALREADY_EXISTS".into());
        }
        let _source = super::replica_library_lock::acquire(&root, &active)?;
        if backup_time(&snapshot) != Some(time) {
            return Err(UNAVAILABLE.into());
        }
        library_files::create(&root, &name, |path| restore(&snapshot, path), activate)?;
    } else {
        if !items.iter().any(|item| item.name == name) {
            return Err(UNAVAILABLE.into());
        }
        local_target(&root, &name)?;
        super::ensure_database_file(app, &name)?;
        activate()?;
    }
    crate::ai::lifecycle::invalidate_all();
    crate::plugin_transport::invalidate();
    Ok(json!(name))
}

#[tauri::command]
pub async fn startup_recovery(
    app: AppHandle,
    window: WebviewWindow,
    payload: Recovery,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || recover(&app, payload))
        .await
        .map_err(|_| UNAVAILABLE.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_library_is_read_only_and_only_an_existing_local_library_can_be_selected() {
        let root = std::env::temp_dir().join(format!("tau-recovery-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let file = root.join("failed.db");
        let db = Connection::open(&file).unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(r#"INSERT INTO contents(id,create_time,update_time,content)VALUES(1,1,1,'[{"text":"verify gg"}]');
            INSERT INTO cards(id,create_time,update_time,content_id)VALUES(1,1,1,1);
            INSERT INTO replica_events VALUES('pending','native',1,1,x'CAFE',0);
            INSERT INTO replica_outbox VALUES('pending');"#).unwrap();
        drop(db);
        assert!(local_target(&root, "failed.db").is_err());
        assert!(local_target(&root, "missing.db").is_err());
        assert!(!root.join("missing.db").exists());
        let db = readonly(&file).unwrap();
        assert_eq!(
            read_cards(&db, "GG", 0).unwrap()["items"][0]["text"],
            "verify gg"
        );
        assert!(db.execute("DELETE FROM cards", []).is_err());
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "pending"
        );
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_restore_keeps_the_snapshot_unchanged_and_publishes_a_separate_writable_library() {
        let root = std::env::temp_dir().join(format!("tau-restore-{}", uuid::Uuid::new_v4()));
        let source = backup(&root, "failed.db");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let db = Connection::open(&source).unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            "INSERT OR REPLACE INTO schema_meta VALUES('local_generation','previous',1);
            INSERT INTO contents(id,create_time,update_time,content)VALUES(1,1,1,'before');
            INSERT INTO cards(id,create_time,update_time,content_id)VALUES(1,1,1,1)",
        )
        .unwrap();
        drop(db);
        let original = std::fs::read(&source).unwrap();
        assert!(backup_time(&source).is_some());
        let create = || {
            library_files::create(
                &root,
                "copy.db",
                |target| restore(&source, target),
                || Ok(()),
            )
        };
        create().unwrap();
        assert!(create().is_err());
        local_target(&root, "copy.db").unwrap();
        let db = Connection::open(library_files::main_path(&root, "copy.db")).unwrap();
        assert_ne!(
            db.query_row(
                "SELECT value FROM schema_meta WHERE key='local_generation'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "previous"
        );
        assert_eq!(
            read_cards(&db, "", 0).unwrap()["items"][0]["text"],
            "before"
        );
        assert_eq!(
            db.execute("UPDATE contents SET content='after' WHERE id=1", [])
                .unwrap(),
            1
        );
        assert_eq!(std::fs::read(&source).unwrap(), original);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
