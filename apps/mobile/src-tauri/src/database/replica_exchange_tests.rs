use super::super::capture::{self, CaptureConfiguration};
use super::*;
use rusqlite::session::Session;

fn fixture() -> (Connection, CaptureScope) {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE fact_effects(id INTEGER PRIMARY KEY,label TEXT);INSERT INTO facts VALUES(1,'original')").unwrap();
    let configuration = CaptureConfiguration {
        source_id: "source".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec!["fact_effects".into(), "facts".into()],
    };
    capture::configure(&mut db, &configuration).unwrap();
    db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[configuration.profile_hash.clone()]).unwrap();
    (
        db,
        CaptureScope {
            database: "library".into(),
            configuration,
        },
    )
}
fn delta() -> Vec<u8> {
    let (db, _) = fixture();
    let mut session = Session::new(&db).unwrap();
    session.attach(Some("facts")).unwrap();
    session.attach(Some("replica_inbox")).unwrap();
    session.attach(Some("replica_reference_targets")).unwrap();
    db.execute_batch("UPDATE facts SET label='remote accepted';INSERT INTO replica_inbox VALUES('remote',x'CAFE',NULL,'received',NULL)").unwrap();
    db.execute(
        "INSERT INTO replica_reference_targets VALUES('facts',?1)",
        ["a".repeat(64)],
    )
    .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    bytes
}
fn install(db: &Connection, scope: &CaptureScope, stamp: &str) -> Result<ReplicaReply, String> {
    execute(
        db,
        &ReplicaRequest {
            scope: scope.clone(),
            request: ReplicaCommand::Commit {
                expected: stamp.into(),
                bytes: STANDARD.encode(delta()),
                sequences: BTreeMap::new(),
                receipt: None,
            },
        },
    )
}

#[test]
fn native_receiver_commits_fact_inbox_and_notification_only_after_success_without_echo_capture() {
    let (db, scope) = fixture();
    let original = replica_commit::token(&db).unwrap();
    db.execute_batch("CREATE TEMP TRIGGER refuse_receive BEFORE INSERT ON main.replica_inbox BEGIN SELECT RAISE(ABORT,'receive transaction fault');END").unwrap();
    assert!(install(&db, &scope, &original)
        .unwrap_err()
        .contains("Native apply refused"));
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "original"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_inbox", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER refuse_receive").unwrap();
    let stamp = replica_commit::token(&db).unwrap();
    let reply = install(&db, &scope, &stamp).unwrap();
    assert_eq!(reply.value["applied"], true);
    assert_eq!(
        db.query_row(
            "SELECT target_table FROM replica_reference_targets",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "facts"
    );
    assert_eq!(reply.tables, vec!["facts".to_string()]);
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "remote accepted"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_inbox", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
    let stale = install(&db, &scope, &stamp).unwrap();
    assert_eq!(stale.value["applied"], false);
    assert!(stale.tables.is_empty());
}

#[test]
fn pending_local_capture_and_changed_identity_prevent_receive_overwrite() {
    let (db, scope) = fixture();
    let stamp = replica_commit::token(&db).unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='new local input'", [])
        .unwrap();
    tx.commit().unwrap();
    assert!(install(&db, &scope, &stamp)
        .unwrap_err()
        .contains("CAPTURE_PENDING"));
    assert!(execute(
        &db,
        &ReplicaRequest {
            scope: scope.clone(),
            request: ReplicaCommand::Snapshot
        }
    )
    .unwrap_err()
    .contains("CAPTURE_PENDING"));
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "new local input"
    );
    db.execute("DELETE FROM replica_capture_batches", [])
        .unwrap();
    db.execute("UPDATE replica_state SET actor_id='other-device'", [])
        .unwrap();
    assert!(install(&db, &scope, &replica_commit::token(&db).unwrap())
        .unwrap_err()
        .contains("IDENTITY_CHANGED"));
}

#[test]
fn receive_rejects_unplanned_configured_effects_and_never_admits_capture_or_foreign_tables() {
    let (db, scope) = fixture();
    db.execute_batch("CREATE TEMP TRIGGER unexpected_receive AFTER INSERT ON main.replica_inbox BEGIN INSERT INTO fact_effects VALUES(1,'unplanned');END").unwrap();
    assert!(install(&db, &scope, &replica_commit::token(&db).unwrap())
        .unwrap_err()
        .contains("Unexpected native side effects"));
    assert_eq!(
        db.query_row("SELECT count(*) FROM fact_effects", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER unexpected_receive").unwrap();
    let mut session = Session::new(&db).unwrap();
    session.attach(Some("schema_meta")).unwrap();
    db.execute("INSERT INTO schema_meta VALUES('foreign','material',1)", [])
        .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    drop(session);
    assert!(execute(
        &db,
        &ReplicaRequest {
            scope: scope.clone(),
            request: ReplicaCommand::Commit {
                expected: replica_commit::token(&db).unwrap(),
                bytes: STANDARD.encode(bytes),
                sequences: BTreeMap::new(),
                receipt: None,
            }
        }
    )
    .unwrap_err()
    .contains("超出已核验"));
    let (source, _) = fixture();
    let mut session = Session::new(&source).unwrap();
    session.attach(Some("replica_resource_gc_fences")).unwrap();
    source
        .execute(
            "INSERT INTO replica_resource_gc_fences VALUES(?1,x'FF')",
            [[7u8; 32].as_slice()],
        )
        .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    assert!(execute(
        &db,
        &ReplicaRequest {
            scope: scope.clone(),
            request: ReplicaCommand::Commit {
                expected: replica_commit::token(&db).unwrap(),
                bytes: STANDARD.encode(bytes),
                sequences: BTreeMap::new(),
                receipt: None,
            }
        }
    )
    .unwrap_err()
    .contains("超出已核验"));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM replica_resource_gc_fences",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    let mut released = Session::new(&source).unwrap();
    released
        .attach(Some("replica_resource_gc_releases"))
        .unwrap();
    source
        .execute(
            "INSERT INTO replica_resource_gc_releases VALUES(?1,'released')",
            [[7u8; 32].as_slice()],
        )
        .unwrap();
    let mut bytes = Vec::new();
    released.changeset_strm(&mut bytes).unwrap();
    assert!(execute(
        &db,
        &ReplicaRequest {
            scope,
            request: ReplicaCommand::Commit {
                expected: replica_commit::token(&db).unwrap(),
                bytes: STANDARD.encode(bytes),
                sequences: BTreeMap::new(),
                receipt: None,
            }
        }
    )
    .unwrap_err()
    .contains("超出已核验"));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM replica_resource_gc_releases",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn resource_manifest_queries_filter_chunk_arrays_without_mutating_facts() {
    let (db, scope) = fixture();
    for (id, manifest) in [
        ("a".repeat(64), json!({"chunks": ["first", "second"]})),
        ("b".repeat(64), json!({"chunks": null})),
        ("c".repeat(64), json!({})),
        ("d".repeat(64), json!({"chunks": ["third", "fourth"]})),
    ] {
        let mut manifest = manifest;
        manifest["rootHash"] = json!(id);
        db.execute(
            "INSERT INTO resource_blobs VALUES(?1,?2)",
            params![id, manifest.to_string()],
        )
        .unwrap();
    }
    let before = replica_commit::token(&db).unwrap();
    let reply = execute(
        &db,
        &ReplicaRequest {
            scope,
            request: ReplicaCommand::Query {
                sql: "WITH ranked AS MATERIALIZED(SELECT id,manifest,ROW_NUMBER()OVER(ORDER BY rowid)AS position FROM resource_blobs WHERE json_type(manifest,'$.chunks')='array') SELECT id,json_extract(manifest,'$.chunks[1]') AS second FROM ranked WHERE position=2 ORDER BY position".into(),
            },
        },
    ).unwrap();
    assert_eq!(reply.value["rows"].as_array().unwrap().len(), 1);
    assert_eq!(reply.value["rows"][0]["id"]["value"], "d".repeat(64));
    assert_eq!(reply.value["rows"][0]["second"]["value"], "fourth");
    assert_eq!(replica_commit::token(&db).unwrap(), before);
}

#[test]
fn bounded_receiver_queries_preserve_native_types_and_reject_writes_without_changing_watermark() {
    let (db, scope) = fixture();
    let before = replica_commit::token(&db).unwrap();
    let request = |sql: &str| ReplicaRequest {
        scope: scope.clone(),
        request: ReplicaCommand::Query { sql: sql.into() },
    };
    let reply = execute(
        &db,
        &request(
            "SELECT 9007199254740993 AS wide,x'00FF' AS bytes,'nul'||char(0)||'中文' AS label",
        ),
    )
    .unwrap();
    assert_eq!(reply.value["rows"][0]["wide"]["value"], "9007199254740993");
    assert_eq!(reply.value["rows"][0]["bytes"]["value"], "00ff");
    assert_eq!(reply.value["rows"][0]["label"]["value"], "nul\0中文");
    assert!(
        execute(&db, &request("UPDATE facts SET label='must not write'"))
            .unwrap_err()
            .contains("不能修改")
    );
    assert!(execute(&db,&request("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001) SELECT i FROM n")).unwrap_err().contains("查询行"));
    assert!(execute(
        &db,
        &request(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT sum(i) FROM n"
        )
    )
    .unwrap_err()
    .contains("REPLICA_QUERY_CAPACITY"));
    for sql in [
        "PRAGMA foreign_keys=OFF",
        "PRAGMA query_only=ON",
        "COMMIT",
        "SELECT load_extension('untrusted')",
    ] {
        assert!(
            execute(&db, &request(sql)).is_err(),
            "allowed restricted query: {sql}"
        );
    }
    assert!(execute(&db, &request("PRAGMA schema_version")).is_ok());
    // 紧凑元数据分页用纯字符串转换读取ASCII长度，不能因只读白名单拒绝有效页。
    let header = execute(&db, &request(r#"SELECT replace('123|','|','') AS header,json_extract('"页\u0027\u0000"','$') AS cursor"#)).unwrap();
    assert_eq!(header.value["rows"][0]["header"]["value"], "123");
    assert_eq!(header.value["rows"][0]["cursor"]["value"], "页'\0");
    // 正式资源分页按逻辑身份构造JSON；只读端口须支持无损构造，仍拒绝上面的写入与扩展加载。
    let identity = execute(&db, &request("SELECT json_extract(json_object('text','nul'||char(0)||'中文','ids',json_array(9007199254740993,NULL)),'$.text') AS label,json_extract(json_array(9007199254740993,NULL),'$[0]') AS id")).unwrap();
    assert_eq!(identity.value["rows"][0]["label"]["value"], "nul\0中文");
    assert_eq!(identity.value["rows"][0]["id"]["value"], "9007199254740993");
    assert_eq!(replica_commit::token(&db).unwrap(), before);
    let sql = include_str!("../../../../../packages/db-schema/schema/replica-resource-gc-held.sql");
    assert_eq!(
        execute(&db, &request(sql)).unwrap().value["rows"][0]["held"]["value"],
        "0"
    );
    db.execute(
        "INSERT INTO replica_resource_gc_fences VALUES(?1,x'FF')",
        [[0xabu8; 32].as_slice()],
    )
    .unwrap();
    let held = replica_commit::token(&db).unwrap();
    // 真Worker回收分页曾被纯读取函数白名单拒绝，导致附件调度报错。
    let page = execute(&db, &request("SELECT lower(hex(f.plan_hash)) AS id,f.plan AS bytes,COALESCE(r.phase,'held') AS phase FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE f.plan_hash>x'' ORDER BY f.plan_hash LIMIT 1")).unwrap();
    assert_eq!(page.value["rows"][0]["id"]["value"], "ab".repeat(32));
    assert_eq!(
        execute(&db, &request(sql)).unwrap().value["rows"][0]["held"]["value"],
        "1"
    );
    assert_eq!(replica_commit::token(&db).unwrap(), held);
    db.execute("UPDATE facts SET label='callbacks restored'", [])
        .unwrap();
}

#[test]
fn diagnostic_file_observes_only_committed_state_and_checks_generation() {
    let (db, _) = fixture();
    let file = std::env::temp_dir().join(format!("tau-diagnostic-{}.db", uuid::Uuid::new_v4()));
    db.execute("VACUUM INTO ?1", [file.to_str().unwrap()])
        .unwrap();
    let writer = Connection::open(&file).unwrap();
    writer
        .execute_batch("BEGIN IMMEDIATE; UPDATE replica_state SET next_sequence=8")
        .unwrap();
    let sql = "SELECT CAST(next_sequence AS TEXT) AS seq FROM replica_state";
    let sample = || diagnostic_file(&file, "generation", sql).unwrap();
    assert_eq!(sample()["rows"][0]["seq"]["value"], "0");
    writer.execute_batch("COMMIT").unwrap();
    assert_eq!(sample()["rows"][0]["seq"]["value"], "8");
    assert!(diagnostic_file(&file, "old", sql).is_err());
    drop(writer);
    std::fs::remove_file(file).unwrap();
}

#[test]
fn diagnostic_reads_preserve_pending_capture_and_reject_writes_and_old_generation() {
    let (db, scope) = fixture();
    let secret = "私密正文标题/Users/隐私资料/病历文件.txt?token=credential";
    for code in [
        rusqlite::ffi::SQLITE_FULL,
        rusqlite::ffi::SQLITE_READONLY,
        rusqlite::ffi::SQLITE_CONSTRAINT,
    ] {
        let mut trace =
            super::super::replica_diagnostics::CaptureDiagnostic::new(scope.configuration.clone());
        trace.finish(&Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(code),
            Some(format!("ENOSPC EACCES {secret}")),
        )));
    }
    let local = capture::transaction(&db).unwrap();
    local
        .execute("UPDATE facts SET label='private local draft'", [])
        .unwrap();
    local.commit().unwrap();
    assert!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
            > 0
    );
    let before = replica_commit::token(&db).unwrap();
    let result = diagnostic_query(&db, "generation", "SELECT 'queue' kind,'capture' name,CAST(count(*) AS TEXT) value FROM replica_capture_batches UNION ALL SELECT 'state','sequence',CAST(next_sequence AS TEXT) FROM replica_state").unwrap();
    assert_eq!(result["rows"][0]["name"]["value"], "capture");
    assert!(!result.to_string().contains("private local draft"));
    assert!(!result.to_string().contains(secret));
    for code in ["SQLITE_FULL", "SQLITE_READONLY", "SQLITE_CONSTRAINT"] {
        assert!(result["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["phase"] == "capture"
                && event["action"] == "rollback"
                && event["errorCode"] == code));
    }
    assert!(result["recent"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| event["phase"] == "capture"
            && event["action"] == "transaction"
            && event["bytes"].as_u64().unwrap_or(0) > 0));
    assert!(diagnostic_query(&db, "generation", "DELETE FROM replica_capture_batches").is_err());
    assert!(diagnostic_query(&db, "generation", "PRAGMA query_only=ON").is_err());
    assert!(diagnostic_query(&db, "old-generation", "SELECT 1")
        .unwrap_err()
        .contains("DATABASE_REPLACED"));
    assert_eq!(replica_commit::token(&db).unwrap(), before);
    let pending: i64 = db
        .query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get(0)
        })
        .unwrap();
    let resumed = capture::transaction(&db).unwrap();
    resumed
        .execute("UPDATE facts SET label='resumed writer'", [])
        .unwrap();
    resumed.commit().unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        pending + 1
    );
}

#[test]
fn stamp_proves_only_an_uninterrupted_chain_of_rolled_back_writes() {
    let (db, scope) = fixture();
    let previous = replica_commit::token(&db).unwrap();
    let observe = || {
        execute(
            &db,
            &ReplicaRequest {
                scope: scope.clone(),
                request: ReplicaCommand::Stamp {
                    previous: Some(previous.clone()),
                },
            },
        )
        .unwrap()
        .value
    };
    for _ in 0..2 {
        let transaction = capture::transaction(&db).unwrap();
        transaction
            .execute("UPDATE facts SET label='temporary'", [])
            .unwrap();
        transaction.rollback().unwrap();
    }
    assert_eq!(
        install(&db, &scope, &previous).unwrap().value["applied"],
        false
    );
    let receipt = observe();
    assert_ne!(receipt["token"], previous);
    assert_eq!(receipt["rolledBackFrom"], previous);
    db.execute("UPDATE facts SET label='committed'", [])
        .unwrap();
    assert!(observe()["rolledBackFrom"].is_null());
    assert_eq!(
        install(&db, &scope, receipt["token"].as_str().unwrap())
            .unwrap()
            .value["applied"],
        false
    );
}

#[test]
fn recovery_accepts_only_current_fact_updates_and_keeps_outbox_and_backup() {
    use super::super::replica_recovery::{preview, repair};
    let (db, scope) = fixture();
    db.execute_batch("INSERT INTO replica_events VALUES('offline','native',1,1,x'01',0);INSERT INTO replica_outbox VALUES('offline');UPDATE facts SET label='external'").unwrap();
    let mut session = Session::new(&db).unwrap();
    session.attach(Some("facts")).unwrap();
    db.execute_batch("UPDATE facts SET label='original'")
        .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    drop(session);
    db.execute_batch("UPDATE facts SET label='external'")
        .unwrap();
    let root = std::env::temp_dir().join(format!("tau-repair-{}", uuid::Uuid::new_v4()));
    let label = |db: &Connection| {
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap()
    };
    let stage = |data: &[u8], digest: &str| {
        preview(
            &db,
            &scope,
            "main",
            &replica_commit::token(&db).unwrap(),
            &STANDARD.encode(data),
            digest,
        )
    };
    let digest = crate::chunked_sync::hash(&bytes);
    let invalid = delta();
    assert!(stage(&invalid, &crate::chunked_sync::hash(&invalid)).is_err());
    assert!(stage(&bytes, &crate::chunked_sync::hash(&invalid)).is_err());
    let (stale, _) = stage(&bytes, &digest).unwrap();
    db.execute_batch("INSERT INTO fact_effects VALUES(1,'late')")
        .unwrap();
    let apply = |token: &str| repair(&db, &root, &scope, "main", token);
    assert!(apply(&stale).is_err());
    let (replaced, _) = stage(&bytes, &digest).unwrap();
    let (token, affected) = stage(&bytes, &digest).unwrap();
    assert_eq!(affected, ["facts"]);
    assert!(apply(&replaced).is_err());
    assert!(repair(&db, &root, &scope, "other", &token).is_err());
    assert_eq!(label(&db), "external");
    let backup = apply(&token).unwrap();
    assert!(apply(&token).is_err());
    assert_eq!(label(&db), "original");
    assert_eq!(label(&Connection::open(backup).unwrap()), "external");
    assert!(db
        .prepare("SELECT 1 FROM replica_outbox")
        .unwrap()
        .exists([])
        .unwrap());
    std::fs::remove_dir_all(root).unwrap();
}
