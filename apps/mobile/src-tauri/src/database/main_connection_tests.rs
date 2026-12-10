use super::*;
use crate::database::{capture::CaptureConfiguration, flashcard};
use serde_json::json;

fn fixture() -> MainConnection {
    let connection = Connection::open_in_memory().unwrap();
    crate::database::migrator::ensure_main_schema(&connection).unwrap();
    connection.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)").unwrap();
    let mut db = MainConnection::new(connection);
    capture::configure(
        &mut db,
        &CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec![
                "flashcard_decks".into(),
                "flashcards".into(),
                "todo_group".into(),
                "todo_item".into(),
            ],
        },
    )
    .unwrap();
    db
}
fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
        row.get(0)
    })
    .unwrap()
}

#[test]
fn captured_commit_wakes_only_after_durable_success_and_preserves_generation() {
    let mut db = fixture();
    let notices = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = notices.clone();
    capture::on_committed(&db, move |generation| {
        observed.lock().unwrap().push(generation);
    })
    .unwrap();
    db.execute(
        "INSERT INTO todo_group(title,create_time,update_time)VALUES('committed',1,1)",
        [],
    )
    .unwrap();
    assert_eq!(*notices.lock().unwrap(), vec!["generation"]);
    assert_eq!(count(&db, "replica_capture_batches"), 1);
    {
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO todo_group(title,create_time,update_time)VALUES('rollback',1,1)",
            [],
        )
        .unwrap();
    }
    db.execute_batch("CREATE TEMP TRIGGER fail_wake_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'capture rejected'); END").unwrap();
    assert!(db
        .execute(
            "INSERT INTO todo_group(title,create_time,update_time)VALUES('rejected',1,1)",
            []
        )
        .is_err());
    assert_eq!(*notices.lock().unwrap(), vec!["generation"]);
    assert_eq!(count(&db, "todo_group"), 1);
    assert_eq!(count(&db, "replica_capture_batches"), 1);
    db.execute_batch("DROP TRIGGER fail_wake_capture").unwrap();
    db.execute_batch("CREATE TEMP TABLE wake_parent(id PRIMARY KEY);CREATE TEMP TABLE wake_child(parent REFERENCES wake_parent(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
    let tx = db.transaction().unwrap();
    tx.execute(
        "INSERT INTO todo_group(title,create_time,update_time)VALUES('commit-rejected',1,1)",
        [],
    )
    .unwrap();
    tx.execute("INSERT INTO temp.wake_child VALUES(999)", [])
        .unwrap();
    assert!(tx.commit().is_err());
    assert_eq!(*notices.lock().unwrap(), vec!["generation"]);
    assert_eq!(count(&db, "todo_group"), 1);
    assert_eq!(count(&db, "replica_capture_batches"), 1);
}

#[test]
fn business_transaction_and_autocommit_statement_share_capture_failure_and_retry_boundary() {
    let mut db = fixture();
    db.execute_batch("CREATE TEMP TRIGGER fail_main_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'main capture fault');END").unwrap();
    let before = count(&db, "data_change_log");
    assert!(db
        .execute(
            "INSERT INTO todo_group(title,create_time,update_time)VALUES('statement',1,1)",
            []
        )
        .unwrap_err()
        .to_string()
        .contains("main capture fault"));
    {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        tx.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time)VALUES(1,'transaction',1,1)",
            [],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO todo_item(group_id,title,create_time,update_time)VALUES(1,'task',2,2)",
            [],
        )
        .unwrap();
        assert!(tx
            .commit()
            .unwrap_err()
            .to_string()
            .contains("main capture fault"));
    }
    assert_eq!(count(&db, "todo_group"), 0);
    assert_eq!(count(&db, "todo_item"), 0);
    assert_eq!(count(&db, "replica_capture_batches"), 0);
    assert_eq!(count(&db, "data_change_log"), before);
    db.execute_batch("DROP TRIGGER fail_main_capture").unwrap();
    db.execute(
        "INSERT INTO todo_group(title,create_time,update_time)VALUES('statement',1,1)",
        [],
    )
    .unwrap();
    let group = db.last_insert_rowid();
    let mut tx = db.transaction().unwrap();
    {
        let probe = tx.savepoint().unwrap();
        probe.execute("INSERT INTO todo_item(group_id,title,create_time,update_time)VALUES(?1,'probe',2,2)",[group]).unwrap();
    }
    tx.execute(
        "INSERT INTO todo_item(group_id,title,create_time,update_time)VALUES(?1,'accepted',3,3)",
        [group],
    )
    .unwrap();
    let task = tx.last_insert_rowid();
    tx.commit().unwrap();
    assert_eq!(db.last_insert_rowid(), task);
    assert_eq!(count(&db, "replica_capture_batches"), 2);
    assert_eq!(count(&db, "todo_item"), 1);
    assert_eq!(
        db.query_row("SELECT title FROM todo_item", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "accepted"
    );
    let changes = db.total_changes();
    let tx = db.transaction().unwrap();
    let _: i64 = tx
        .query_row("SELECT count(*) FROM todo_item", [], |row| row.get(0))
        .unwrap();
    tx.commit().unwrap();
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn plugin_flashcard_creation_through_raw_business_helper_captures_or_rolls_back_original_facts() {
    let mut db = fixture();
    db.execute_batch("CREATE TEMP TRIGGER fail_main_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'main capture fault');END").unwrap();
    assert!(
        flashcard::plugin_call(&mut db, "createDeck", json!({"name":"原生学习"}))
            .unwrap_err()
            .contains("main capture fault")
    );
    assert_eq!(count(&db, "flashcard_decks"), 0);
    db.execute_batch("DROP TRIGGER fail_main_capture").unwrap();
    let deck = flashcard::plugin_call(&mut db, "createDeck", json!({"name":"原生学习"})).unwrap();
    let id = deck["id"].as_i64().unwrap();
    db.execute_batch("CREATE TEMP TRIGGER fail_main_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'main capture fault');END").unwrap();
    assert!(flashcard::plugin_call(
        &mut db,
        "createCard",
        json!({"deckId":id,"type":"qa","prompt":[],"promptContracts":{},"detail":[],"detailContracts":{}})
    )
    .unwrap_err()
    .contains("main capture fault"));
    assert_eq!(count(&db, "flashcards"), 0);
    assert_eq!(count(&db, "replica_capture_batches"), 1);
    db.execute_batch("DROP TRIGGER fail_main_capture").unwrap();
    let card = flashcard::plugin_call(
        &mut db,
        "createCard",
        json!({"deckId":id,"type":"qa","prompt":[],"promptContracts":{},"detail":[],"detailContracts":{}}),
    )
    .unwrap();
    assert_eq!(card["deckId"].as_i64(), Some(id));
    assert_eq!(count(&db, "replica_capture_batches"), 2);
    assert_eq!(count(&db, "flashcards"), 1);
}

#[test]
fn independently_opened_named_connection_captures_configured_database_after_reopen() {
    let db = fixture();
    let path =
        std::env::temp_dir().join(format!("tau-main-connection-{}.db", uuid::Uuid::new_v4()));
    let configuration: CaptureConfiguration = serde_json::from_str(
        &db.query_row(
            "SELECT configuration FROM replica_capture_state",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap(),
    )
    .unwrap();
    Connection::execute(&db, "DELETE FROM replica_capture_state", []).unwrap();
    Connection::execute(&db, "VACUUM INTO ?1", [path.to_string_lossy().as_ref()]).unwrap();
    let observer = Connection::open(&path).unwrap();
    let notices = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = notices.clone();
    capture::on_committed(&observer, move |generation| {
        observed.lock().unwrap().push(generation);
    })
    .unwrap();
    let mut first = MainConnection::open(&path).unwrap();
    capture::configure(&mut first, &configuration).unwrap();
    first
        .execute(
            "INSERT INTO todo_group(title,create_time,update_time)VALUES('first',1,1)",
            [],
        )
        .unwrap();
    drop(first);
    let second = MainConnection::open(&path).unwrap();
    second
        .execute(
            "INSERT INTO todo_group(title,create_time,update_time)VALUES('second',2,2)",
            [],
        )
        .unwrap();
    assert_eq!(count(&second, "replica_capture_batches"), 2);
    assert_eq!(count(&second, "todo_group"), 2);
    assert_eq!(*notices.lock().unwrap(), vec!["generation", "generation"]);
    drop(observer);
    second.execute("INSERT INTO todo_group(title,create_time,update_time)VALUES('after-observer-close',3,3)",[]).unwrap();
    assert_eq!(*notices.lock().unwrap(), vec!["generation", "generation"]);
    assert_eq!(count(&second, "replica_capture_batches"), 3);
    capture::on_committed(&second, |_| panic!("wake unavailable")).unwrap();
    second.execute("INSERT INTO todo_group(title,create_time,update_time)VALUES('notification-failed',4,4)",[]).unwrap();
    assert_eq!(count(&second, "replica_capture_batches"), 4);
    assert_eq!(count(&second, "todo_group"), 4);
    drop(second);
    std::fs::remove_file(path).unwrap();
}
