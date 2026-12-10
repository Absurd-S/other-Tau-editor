use super::*;
use crate::database::{capture, capture_exchange, replica_native};
use std::sync::mpsc::{self, Receiver};

const ORPHANS: &str = "INSERT INTO contents(id,content,ref_count,create_time,update_time) VALUES(1,'[]',2,1,1);
    INSERT INTO plugin_entities(id,plugin_id,kind,key,title,content_id,orphaned_time,create_time,update_time)
      VALUES(1,'alpha','note','one','one',1,10,1,1),(2,'beta','note','two','two',1,10,1,1);
    INSERT INTO plugin_records(id,plugin_id,collection,data,orphaned_time,create_time,update_time)
      VALUES('one','alpha','notes','{}',10,1,1),('two','beta','notes','{}',10,1,1);";

fn database(seed: &str) -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::database::migrator::ensure_main_schema(&conn).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    conn.execute_batch(seed).unwrap();
    conn
}

fn captured_database(seed: &str) -> (Connection, capture::CaptureConfiguration, Receiver<String>) {
    let mut conn = database(seed);
    conn.execute_batch(
        "INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
        INSERT INTO schema_meta VALUES('local_generation','generation',1);",
    )
    .unwrap();
    let configuration = capture::CaptureConfiguration {
        source_id: "source".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec![
            "plugin_entities".into(),
            "plugin_entity_kinds".into(),
            "plugin_records".into(),
        ],
    };
    capture::configure(&mut conn, &configuration).unwrap();
    let (sender, receiver) = mpsc::channel();
    capture::on_committed(&conn, move |generation| sender.send(generation).unwrap()).unwrap();
    (conn, configuration, receiver)
}

fn replay(conn: &Connection, configuration: &capture::CaptureConfiguration, target: &Connection) {
    let mut statement = conn
        .prepare("SELECT CAST(id AS TEXT),transaction_id,payload_hash FROM replica_capture_batches ORDER BY id")
        .unwrap();
    let receipts = statement
        .query_map([], |row| {
            Ok(capture_exchange::CaptureReceipt {
                id: row.get(0)?,
                transaction_id: row.get(1)?,
                payload_hash: row.get(2)?,
            })
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert!(!receipts.is_empty(), "插件写入必须进入同步捕获队列");
    for receipt in receipts {
        let bytes = capture_exchange::read_batch(conn, &receipt, configuration).unwrap();
        assert!(!bytes.is_empty());
        let tx = target.unchecked_transaction().unwrap();
        let applied = replica_native::apply(&tx, &bytes).unwrap();
        assert_eq!(applied.status, rusqlite::ffi::SQLITE_OK);
        assert!(applied.conflicts.is_empty());
        tx.commit().unwrap();
    }
}

fn batch_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
        row.get(0)
    })
    .unwrap()
}

#[test]
fn register_kind_captures_replayable_definition_and_wakes_only_for_changes() {
    let _guard = crate::plugin_transport::test_host("own-capture-kind");
    let (conn, configuration, wakes) = captured_database("");
    let scope = "workspace:kind";
    commit_activation(&conn, scope, "alpha", &json!({"method":"adopt"})).unwrap();
    let request = json!({"method":"entity.registerKind","definition":{"kind":"note","label":"笔记","icon":"<svg></svg>"}});
    // 激活分支曾依赖连接包装类型，降为裸连接时会静默漏掉捕获和唤醒。
    assert_eq!(
        commit_activation(&conn, scope, "alpha", &request).unwrap(),
        true
    );
    assert_eq!(wakes.try_recv().unwrap(), configuration.generation);
    let target = database("");
    replay(&conn, &configuration, &target);
    let definition = target
        .query_row(
            "SELECT label,icon FROM plugin_entity_kinds WHERE plugin_id='alpha' AND kind='note'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .unwrap();
    assert_eq!(definition, ("笔记".into(), "<svg></svg>".into()));
    assert_eq!(
        commit_activation(&conn, scope, "alpha", &request).unwrap(),
        false
    );
    assert_eq!(batch_count(&conn), 1);
    assert!(wakes.try_recv().is_err());
}

#[test]
fn adopt_captures_both_orphan_tables_and_replays_only_the_activating_plugin() {
    let _guard = crate::plugin_transport::test_host("own-capture-adopt");
    let (conn, configuration, wakes) = captured_database(ORPHANS);
    let request = json!({"method":"adopt"});
    // 领取孤儿行必须与捕获队列共同提交，不能只在本机清空 orphaned_time。
    commit_activation(&conn, "workspace:adopt", "alpha", &request).unwrap();
    assert_eq!(wakes.try_recv().unwrap(), configuration.generation);
    let target = database(ORPHANS);
    replay(&conn, &configuration, &target);
    for table in ["plugin_entities", "plugin_records"] {
        let rows = target
            .prepare(&format!(
                "SELECT plugin_id,orphaned_time FROM {table} ORDER BY plugin_id"
            ))
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![("alpha".into(), None), ("beta".into(), Some(10))]
        );
    }
    commit_activation(&conn, "workspace:adopt", "alpha", &request).unwrap();
    assert_eq!(batch_count(&conn), 1);
    assert!(wakes.try_recv().is_err());
}

#[test]
fn activation_capture_failure_rolls_back_business_without_waking() {
    let _guard = crate::plugin_transport::test_host("own-capture-rollback");
    for request in [
        json!({"method":"adopt"}),
        json!({"method":"entity.registerKind","definition":{"kind":"note","label":"笔记"}}),
    ] {
        let (conn, _, wakes) = captured_database(ORPHANS);
        activate_lease("workspace:rollback", "alpha").unwrap();
        conn.execute_batch("CREATE TEMP TRIGGER reject_activation_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'activation capture failed');END;").unwrap();
        assert!(
            commit_activation(&conn, "workspace:rollback", "alpha", &request)
                .unwrap_err()
                .contains("activation capture failed")
        );
        assert_eq!(batch_count(&conn), 0);
        assert!(wakes.try_recv().is_err());
        assert!(!conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM plugin_entity_kinds)",
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap());
        for table in ["plugin_entities", "plugin_records"] {
            assert!(!conn
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE orphaned_time IS NULL)"),
                    [],
                    |row| row.get::<_, bool>(0)
                )
                .unwrap());
        }
    }
}
