use super::*;
use replica_native::ChangesetSource;
use std::io::{Read, Write};

pub(crate) fn commit_stream_checked(
    connection: &Connection,
    expected: &str,
    changes: &mut ChangesetSource<'_>,
    sequences: &BTreeMap<String, i64>,
    observed_tables: &[String],
    before_apply: impl FnOnce() -> Result<(), String>,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    commit_transaction(connection, expected, || {
        before_apply()?;
        apply_stream_in_transaction(connection, changes, sequences, observed_tables)?;
        before_commit()
    })
}

pub(crate) fn apply_stream_in_transaction(
    connection: &Connection,
    changes: &mut ChangesetSource<'_>,
    sequences: &BTreeMap<String, i64>,
    observed_tables: &[String],
) -> Result<(), String> {
    if connection.is_autocommit() {
        return Err("REPLICA_INSTALL_INVALID: 安装要求现有事务".into());
    }
    // 空文件名由SQLite持有临时磁盘库，关闭自动删除，不增加主库材料或恢复协议。
    let proof = Connection::open("").map_err(|e| e.to_string())?;
    proof.execute_batch("PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-8192;CREATE TABLE expected(digest BLOB PRIMARY KEY,count INTEGER NOT NULL) WITHOUT ROWID;CREATE TABLE actual_parts(id INTEGER PRIMARY KEY,bytes BLOB NOT NULL);BEGIN").map_err(|e|e.to_string())?;
    let mut tables = observed_tables.to_vec();
    let mut keys = BTreeMap::new();
    let mut count = 0u64;
    changes.visit(|row| {
        let table = row.table();
        if !keys.contains_key(table) {
            let quoted = format!("\"{}\"", table.replace('"', "\"\""));
            let mut statement = connection
                .prepare(&format!("PRAGMA table_info({quoted})"))
                .map_err(|e| e.to_string())?;
            let columns = statement
                .query_map([], |row| row.get::<_, i64>(5))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            keys.insert(
                table.to_owned(),
                columns.iter().map(|key| *key != 0).collect::<Vec<_>>(),
            );
            if !tables.iter().any(|name| name == table) {
                tables.push(table.to_owned());
            }
        }
        let actual_keys = &keys[table];
        if actual_keys.is_empty() || actual_keys.as_slice() != row.primary_key() {
            return Err("Native schema changed; input retained".into());
        }
        proof
            .prepare_cached(
                "INSERT INTO expected VALUES(?1,1) ON CONFLICT(digest) DO UPDATE SET count=count+1",
            )
            .map_err(|e| e.to_string())?
            .execute([row.digest()])
            .map_err(|e| e.to_string())?;
        count += 1;
        Ok(())
    })?;
    if count == 0 {
        return Err("REPLICA_CHANGESET_INVALID: 变化流没有事实".into());
    }
    let mut session = Session::new(connection).map_err(|e| e.to_string())?;
    for table in &tables {
        session
            .attach(Some(table.as_str()))
            .map_err(|e| e.to_string())?;
    }
    let applied = changes.read(|input| replica_native::apply_stream(connection, input))?;
    if applied.status != ffi::SQLITE_OK {
        return Err(format!("Native apply refused: {}", applied.status));
    }
    let mut output = PartsWriter {
        db: &proof,
        sequence: 0,
    };
    session
        .changeset_strm(&mut output)
        .map_err(|e| e.to_string())?;
    drop(session);
    let mut input = PartsReader {
        db: &proof,
        sequence: 0,
        current: std::io::Cursor::new(Vec::new()),
    };
    if output.sequence > 0 {
        replica_native::visit_stream(&mut input, |row| {
            let removed = proof
                .prepare_cached("UPDATE expected SET count=count-1 WHERE digest=?1 AND count>0")
                .map_err(|e| e.to_string())?
                .execute([row.digest()])
                .map_err(|e| e.to_string())?;
            if removed != 1 {
                return Err("Unexpected native side effects; transaction rolled back".into());
            }
            Ok(())
        })?;
    }
    if proof
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM expected WHERE count<>0)",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        return Err("Unexpected native side effects; transaction rolled back".into());
    }
    apply_sequences(connection, sequences)
}

struct PartsWriter<'a> {
    db: &'a Connection,
    sequence: i64,
}
impl Write for PartsWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.db
            .prepare_cached("INSERT INTO actual_parts VALUES(?1,?2)")
            .and_then(|mut statement| statement.execute(params![self.sequence, bytes]))
            .map_err(std::io::Error::other)?;
        self.sequence += 1;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
struct PartsReader<'a> {
    db: &'a Connection,
    sequence: i64,
    current: std::io::Cursor<Vec<u8>>,
}
impl Read for PartsReader<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        loop {
            let count = self.current.read(bytes)?;
            if count > 0 {
                return Ok(count);
            }
            use rusqlite::OptionalExtension;
            let next = self
                .db
                .prepare_cached("SELECT bytes FROM actual_parts WHERE id=?1")
                .and_then(|mut statement| {
                    statement
                        .query_row([self.sequence], |row| row.get::<_, Vec<u8>>(0))
                        .optional()
                })
                .map_err(std::io::Error::other)?;
            let Some(next) = next else {
                return Ok(0);
            };
            self.sequence += 1;
            self.current = std::io::Cursor::new(next);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn streamed_installation_preserves_raw_types_and_rolls_back_corruption_side_effects_and_commit_failure(
    ) {
        let schema = "PRAGMA foreign_keys=ON;CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT,wide INTEGER,payload BLOB,number REAL);INSERT INTO facts VALUES(1,CAST(x'61FF0062' AS TEXT),1,x'01',1.5);CREATE TABLE commit_guard(id INTEGER REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED)";
        let mut source = Connection::open_in_memory().unwrap();
        source.execute_batch(schema).unwrap();
        let (_, bytes) = replica_native::capture_transaction(&mut source, &["facts"], |tx| tx.execute("UPDATE facts SET value=CAST(x'62FE0063' AS TEXT),wide=9007199254740993,payload=x'00FF80',number=-2.5", []), |_,_| Ok(())).unwrap();
        let sha = format!("{:x}", Sha256::digest(&bytes));
        let target = Connection::open_in_memory().unwrap();
        target.execute_batch(schema).unwrap();
        let original = || {
            target
                .query_row(
                    "SELECT hex(CAST(value AS BLOB)),wide,hex(payload),number FROM facts",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, f64>(3)?,
                        ))
                    },
                )
                .unwrap()
        };
        let before = original();
        let mut input = std::io::Cursor::new(bytes.clone());
        let mut changes = ChangesetSource::new(&mut input, bytes.len() as u64, &sha).unwrap();
        target.execute_batch("CREATE TEMP TRIGGER rewrite AFTER UPDATE ON main.facts BEGIN UPDATE facts SET payload=x'00FF81' WHERE id=NEW.id;END").unwrap();
        assert!(commit_stream_checked(
            &target,
            &token(&target).unwrap(),
            &mut changes,
            &BTreeMap::new(),
            &[],
            || Ok(()),
            || Ok(())
        )
        .unwrap_err()
        .contains("Unexpected native side effects"));
        assert_eq!(original(), before);
        target.execute_batch("DROP TRIGGER rewrite").unwrap();
        assert!(commit_stream_checked(
            &target,
            &token(&target).unwrap(),
            &mut changes,
            &BTreeMap::new(),
            &[],
            || Ok(()),
            || {
                target
                    .execute("INSERT INTO commit_guard VALUES(999)", [])
                    .map_err(|e| e.to_string())?;
                Ok(())
            }
        )
        .unwrap_err()
        .contains("FOREIGN KEY constraint failed"));
        assert_eq!(original(), before);
        assert!(commit_stream_checked(
            &target,
            "stale",
            &mut changes,
            &BTreeMap::new(),
            &[],
            || Ok(()),
            || Ok(())
        )
        .unwrap()
        .is_none());
        assert!(commit_stream_checked(
            &target,
            &token(&target).unwrap(),
            &mut changes,
            &BTreeMap::new(),
            &[],
            || Ok(()),
            || Ok(())
        )
        .unwrap()
        .is_some());
        assert_eq!(
            original(),
            ("62FE0063".into(), 9007199254740993, "00FF80".into(), -2.5)
        );
        assert_eq!(
            target
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!target
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
        let wrong = "0".repeat(64);
        let mut input = std::io::Cursor::new(bytes.clone());
        let mut damaged = ChangesetSource::new(&mut input, bytes.len() as u64, &wrong).unwrap();
        assert!(damaged
            .visit(|_| Ok(()))
            .unwrap_err()
            .contains("REPLICA_CHANGESET_DAMAGED"));
        let mut input = std::io::Cursor::new(bytes[..bytes.len() - 1].to_vec());
        let mut truncated = ChangesetSource::new(&mut input, bytes.len() as u64, &sha).unwrap();
        assert!(truncated
            .visit(|_| Ok(()))
            .unwrap_err()
            .contains("REPLICA_CHANGESET_DAMAGED"));
    }
}
