#[cfg(test)]
use crate::history_retention::{busy, nonblocking};
use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Deserialize;

const NEXT: &str = include_str!("../../../../packages/db-schema/src/history-archive/cold-next.sql");
const UPDATE: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/compress.sql");

#[derive(Clone)]
pub(crate) struct Candidate {
    pub document: String,
    pub sequence: i64,
    pub version: String,
    pub metadata: String,
    pub payload: Vec<u8>,
    pub time: i64,
    pub library_identity: String,
}
#[cfg(test)]
#[derive(Default, serde::Serialize)]
pub(crate) struct Stats {
    pub scanned: usize,
    pub compressed: usize,
    pub conflicted: usize,
    pub skipped: usize,
    pub saved_bytes: usize,
    pub deferred: bool,
}

pub(crate) fn candidate(
    conn: &Connection,
    now: i64,
    after: Option<&Candidate>,
) -> rusqlite::Result<Option<Candidate>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Policy {
        cold_after_days: i64,
    }
    let policy: Policy = serde_json::from_str(include_str!(
        "../../../../packages/db-schema/document-history-policy.json"
    ))
    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    conn.query_row(NEXT,named_params!{"@cutoff":now-policy.cold_after_days*86_400_000,"@after_time":after.map(|r|r.time),"@after_document":after.map(|r|r.document.as_str()),"@after_sequence":after.map(|r|r.sequence)},|row|Ok(Candidate{document:row.get(0)?,sequence:row.get(1)?,version:row.get(2)?,metadata:row.get(3)?,payload:row.get(4)?,time:row.get(5)?,library_identity:row.get(6)?})).optional()
}

#[cfg(test)]
pub(crate) fn commit(conn: &Connection, row: &Candidate, payload: &[u8]) -> rusqlite::Result<bool> {
    let tx = crate::database::capture::transaction_with_behavior(
        conn,
        rusqlite::TransactionBehavior::Immediate,
    )?;
    let changed = apply(&tx, row, payload)?;
    tx.commit()?;
    Ok(changed)
}

pub(crate) fn apply(tx: &Connection, row: &Candidate, payload: &[u8]) -> rusqlite::Result<bool> {
    if !crate::database::capture::replica_writes_allowed(tx, &["content_history_versions"])
        .map_err(rusqlite::Error::InvalidParameterName)?
    {
        return Err(rusqlite::Error::InvalidParameterName(
            "CONTENT_HISTORY_MIGRATION_REQUIRED: 历史维护尚未接管旧复制日志".into(),
        ));
    }
    let changed = tx.execute(UPDATE,named_params!{"@payload":payload,"@document_id":row.document,"@sequence":row.sequence,"@version_key":row.version,"@metadata":row.metadata,"@before_payload":row.payload,"@library_identity":row.library_identity})? > 0;
    Ok(changed)
}

#[cfg(test)]
pub(crate) fn compress(conn: &Connection, now: i64, limit: usize) -> Result<Stats, String> {
    let mut result = Stats::default();
    let mut after = None;
    if !conn.is_autocommit() {
        result.deferred = true;
        return Ok(result);
    }
    while result.scanned < limit {
        let row = match nonblocking(conn, || candidate(conn, now, after.as_ref())) {
            Ok(row) => row,
            Err(error) if busy(&error) => {
                result.deferred = true;
                break;
            }
            Err(error) => return Err(error.to_string()),
        };
        let Some(row) = row else { break };
        result.scanned += 1;
        match crate::history_payload::encode(&row.payload)? {
            None => result.skipped += 1,
            Some(payload) => match nonblocking(conn, || commit(conn, &row, &payload)) {
                Ok(true) => {
                    result.compressed += 1;
                    result.saved_bytes += row.payload.len() - payload.len()
                }
                Ok(false) => result.conflicted += 1,
                Err(error) if busy(&error) => {
                    result.deferred = true;
                    break;
                }
                Err(error) => return Err(error.to_string()),
            },
        }
        after = Some(row);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn database() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch("INSERT INTO contents VALUES(1,1,1,'[]',0,1);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'document',4,'[]','revision');").unwrap();
        conn
    }
    fn put(conn: &Connection, sequence: i64, time: i64, sealed: bool) {
        let raw = vec![b'x'; 4096];
        let metadata=serde_json::json!({"kind":if sequence==0{"baseline"}else{"edit"},"time":time,"sealed":sealed}).to_string();
        conn.execute("INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state) VALUES(json_array('document',?2),'document',?1,?2,CASE WHEN ?3 IS NOT NULL THEN json_array('document',?3) END,?4,?5,?6)",params![sequence,format!("v{sequence}"),if sequence==0{None}else{Some(format!("v{}",sequence-1))},sequence==0,metadata,raw]).unwrap();
    }
    #[test]
    fn configured_maintenance_captures_physical_bytes_atomically_and_retries_after_fragment_failure(
    ) {
        let mut conn = database();
        let now = 1_800_000_000_000i64;
        put(&conn, 0, now - 31 * 86_400_000, true);
        conn.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)").unwrap();
        let configuration = crate::database::capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec![
                "content_history_retirements".into(),
                "content_history_versions".into(),
            ],
        };
        crate::database::capture::configure(&mut conn, &configuration).unwrap();
        conn.execute_batch("INSERT INTO replica_state VALUES('main','source','epoch','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','native',0,0,0,'{}','row-storage@1');CREATE TEMP TRIGGER fail_maintenance_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'maintenance capture fault');END").unwrap();
        let row = candidate(&conn, now, None).unwrap().unwrap();
        let encoded = crate::history_payload::encode(&row.payload)
            .unwrap()
            .unwrap();
        assert!(commit(&conn, &row, &encoded)
            .unwrap_err()
            .to_string()
            .contains("maintenance capture fault"));
        assert_eq!(
            conn.query_row("SELECT state FROM content_history_versions", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            row.payload
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        conn.execute_batch("DROP TRIGGER fail_maintenance_capture")
            .unwrap();
        assert!(commit(&conn, &row, &encoded).unwrap());
        assert!(!commit(&conn, &row, &encoded).unwrap());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            crate::history_retention::retain_document(&conn, "document").unwrap(),
            (0, 0)
        );
        assert!(!crate::history_retention::retain(&conn).unwrap());
        conn.execute("DELETE FROM replica_capture_state", [])
            .unwrap();
        assert!(commit(&conn, &row, &encoded)
            .unwrap_err()
            .to_string()
            .contains("MIGRATION_REQUIRED"));
    }
    #[test]
    fn cold_boundary_and_unsealed_versions_preserve_original_bytes() {
        let conn = database();
        let now = 1_800_000_000_000i64;
        let cutoff = now - 30 * 86_400_000;
        put(&conn, 0, cutoff - 1, true);
        put(&conn, 1, cutoff, true);
        put(&conn, 2, cutoff - 1, false);
        assert_eq!(compress(&conn, now, 64).unwrap().compressed, 1);
        for sequence in 0..3 {
            let (payload, codec): (Vec<u8>, String) = conn
                .query_row(
                    "SELECT state,payload_codec FROM content_history_versions WHERE sequence=?1",
                    [sequence],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                crate::history_payload::decode(&codec, &payload).unwrap(),
                vec![b'x'; 4096]
            );
            if sequence > 0 {
                assert_eq!(codec, "raw");
            }
        }
        assert_eq!(compress(&conn, now, 64).unwrap().compressed, 0);
    }
    #[test]
    fn stale_candidate_and_failed_write_never_replace_new_history() {
        let conn = database();
        let now = 1_800_000_000_000i64;
        put(&conn, 0, now - 31 * 86_400_000, true);
        let row = candidate(&conn, now, None).unwrap().unwrap();
        let payload = crate::history_payload::encode(&row.payload)
            .unwrap()
            .unwrap();
        conn.execute(
            "UPDATE content_history_versions SET metadata=json_set(metadata,'$.time',?1)",
            [now],
        )
        .unwrap();
        assert!(!commit(&conn, &row, &payload).unwrap());
        conn.execute(
            "UPDATE content_history_versions SET metadata=?1",
            [&row.metadata],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO library_identity VALUES(1,'other','new',NULL,1)")
            .unwrap();
        assert!(!commit(&conn, &row, &payload).unwrap());
        conn.execute_batch("DELETE FROM library_identity").unwrap();
        conn.execute_batch("CREATE TEMP TRIGGER stop BEFORE UPDATE ON content_history_versions BEGIN SELECT RAISE(ABORT,'interrupted'); END").unwrap();
        assert!(commit(&conn, &row, &payload).is_err());
        let stored: Vec<u8> = conn
            .query_row("SELECT state FROM content_history_versions", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stored, row.payload);
    }

    #[test]
    fn foreground_transaction_or_external_write_lock_defers_maintenance() {
        let conn = database();
        let now = 1_800_000_000_000i64;
        put(&conn, 0, now - 31 * 86_400_000, true);
        conn.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(compress(&conn, now, 64).unwrap().deferred);
        conn.execute_batch("ROLLBACK").unwrap();
        let path =
            std::env::temp_dir().join(format!("tau-history-busy-{}.db", uuid::Uuid::new_v4()));
        conn.execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()])
            .unwrap();
        let maintenance = Connection::open(&path).unwrap();
        let writer = Connection::open(&path).unwrap();
        maintenance
            .busy_timeout(std::time::Duration::from_millis(321))
            .unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(compress(&maintenance, now, 64).unwrap().deferred);
        let timeout: u64 = maintenance
            .pragma_query_value(None, "busy_timeout", |r| r.get(0))
            .unwrap();
        assert_eq!(timeout, 321);
        let codec: String = maintenance
            .query_row(
                "SELECT payload_codec FROM content_history_versions",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(codec, "raw");
        writer.execute_batch("ROLLBACK").unwrap();
        drop(writer);
        drop(maintenance);
        std::fs::remove_file(path).unwrap();
    }
}
