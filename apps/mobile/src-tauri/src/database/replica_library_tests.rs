use super::*;
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    Connection,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("tau-replica-candidate-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
    fn request(&self) -> ReplicaLibraryRequest {
        ReplicaLibraryRequest {
            id: "stable-candidate".into(),
            name: "paired.db".into(),
            intent: "a".repeat(64),
        }
    }
    fn database(&self) -> PathBuf {
        self.0.join("replica-candidates/stable-candidate/data.db")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
#[ignore = "requires isolated candidate directory and serialized process fault requests"]
fn native_replica_library_ports() {
    use std::io::BufRead;
    let root = PathBuf::from(std::env::var("TAU_NATIVE_RESOURCE_DIRECTORY").unwrap());
    for line in std::io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        if input["action"] == "stop" {
            break;
        }
        let result: Result<serde_json::Value, String> = (|| {
            let request: ReplicaLibraryRequest =
                serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
            let db = prepare(&root, &request)?;
            if input["action"] == "seed" {
                db.execute_batch("INSERT INTO home_panel_layout VALUES('retained',7,0,1);INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF0100','received');PRAGMA wal_checkpoint(TRUNCATE)").map_err(|e| e.to_string())?;
            } else if input["action"] != "prepare" {
                return Err("candidate fixture action invalid".into());
            }
            serde_json::to_value(replica_registration::observe(&db, &request.id)?)
                .map_err(|e| e.to_string())
        })();
        let reply = match result {
            Ok(value) => serde_json::json!({ "ok": value }),
            Err(error) => serde_json::json!({ "error": error }),
        };
        println!("TAU_NATIVE_CANDIDATE_REPLY:{reply}");
        std::io::stdout().flush().unwrap();
    }
}

fn schema(db: &Connection) -> Vec<(String, String, Option<String>)> {
    db.prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .unwrap()
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

#[test]
fn replica_initialization_has_normal_schema_but_no_premature_user_facts() {
    let db = Connection::open_in_memory().unwrap();
    migrator::initialize_replica_schema(&db, "candidate").unwrap();
    let normal = Connection::open_in_memory().unwrap();
    migrator::ensure_main_schema(&normal).unwrap();
    assert_eq!(schema(&db), schema(&normal));
    assert!(!migrator::needs_main_initialization(&db).unwrap());
    for table in [
        "diary_tag_settings",
        "workspace_preferences",
        "library_identity",
        "entity_identities",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "{table}"
        );
    }
    assert!(normal
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM diary_tag_settings)",
            [],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    let changes = db.total_changes();
    migrator::ensure_main_schema(&db).unwrap();
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn failed_schema_statement_or_commit_leaves_empty_owned_candidate_retryable() {
    for commit_failure in [false, true] {
        let mut db = Connection::open_in_memory().unwrap();
        if commit_failure {
            db.commit_hook(Some(|| true)).unwrap();
        } else {
            db.authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Insert {
                    table_name: "schema_meta",
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))
            .unwrap();
        }
        assert!(migrator::initialize_replica_schema(&db, "candidate").is_err());
        db.commit_hook(None::<fn() -> bool>).unwrap();
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .unwrap();
        assert!(schema(&db).is_empty());
        migrator::initialize_replica_schema(&db, "candidate").unwrap();
        assert_eq!(
            migrator::get_meta(&db, "local_generation")
                .unwrap()
                .as_deref(),
            Some("candidate")
        );
    }
}

#[test]
fn candidate_retry_preserves_installed_source_and_unconfirmed_queue_without_reinitializing() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch("INSERT INTO library_identity VALUES(1,'remote-source','original-baseline',NULL,1);INSERT INTO home_panel_layout VALUES('retained',7,0,1);INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF0100','received');PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    drop(db);
    let before = fs::read(fixture.database()).unwrap();
    let db = prepare(&fixture.0, &request).unwrap();
    assert_eq!(
        db.query_row("SELECT source_id FROM library_identity", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "remote-source"
    );
    assert_eq!(
        db.query_row("SELECT hex(payload) FROM replica_inbox", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "00FF0100"
    );
    assert_eq!(db.total_changes(), 0);
    drop(db);
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    let mut changed = request.clone();
    changed.intent = "b".repeat(64);
    assert!(prepare(&fixture.0, &changed)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_CHANGED"));
    changed = request;
    changed.name = "different.db".into();
    assert!(prepare(&fixture.0, &changed)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_CHANGED"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

#[test]
fn incomplete_schema_or_missing_ownership_never_recreates_existing_candidate() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch("INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('original',x'ABCD','received');UPDATE schema_meta SET value='old' WHERE key='main_schema_hash';PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    drop(db);
    let before = fs::read(fixture.database()).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("MIGRATION_REQUIRED"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    let marker = fixture.database().parent().unwrap().join("candidate.json");
    fs::write(&marker, b"{broken").unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("损坏"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    fs::remove_file(marker).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

#[test]
fn missing_candidate_file_never_becomes_a_new_empty_database() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch(
        "INSERT INTO home_panel_layout VALUES('retained',7,0,1);PRAGMA wal_checkpoint(TRUNCATE)",
    )
    .unwrap();
    drop(db);
    let retained = fixture.0.join("retained.db");
    fs::rename(fixture.database(), &retained).unwrap();
    let before = fs::read(&retained).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_MISSING"));
    assert!(!fixture.database().exists());
    fs::write(fixture.database(), []).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_DAMAGED"));
    assert_eq!(fs::metadata(fixture.database()).unwrap().len(), 0);
    assert_eq!(fs::read(retained).unwrap(), before);
}

#[test]
fn fresh_initializer_rejects_even_view_only_or_queued_existing_databases_before_changes() {
    for existing in [
        "CREATE VIEW retained AS SELECT 'original'",
        "CREATE TABLE replica_inbox(payload BLOB);INSERT INTO replica_inbox VALUES(x'00FF')",
    ] {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(existing).unwrap();
        let before = schema(&db);
        let changes = db.total_changes();
        assert!(migrator::initialize_replica_schema(&db, "candidate")
            .unwrap_err()
            .contains("REPLICA_TARGET_NOT_EMPTY"));
        assert_eq!(schema(&db), before);
        assert_eq!(db.total_changes(), changes);
    }
}

#[cfg(unix)]
#[test]
fn candidate_links_cannot_redirect_preparation_to_an_existing_database() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    drop(db);
    let original = fixture.0.join("original.db");
    fs::rename(fixture.database(), &original).unwrap();
    let before = fs::read(&original).unwrap();
    symlink(&original, fixture.database()).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(&original).unwrap(), before);
    fs::remove_file(fixture.database()).unwrap();
    fs::rename(&original, fixture.database()).unwrap();
    symlink(&original, fixture.database().with_extension("db-wal")).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}
