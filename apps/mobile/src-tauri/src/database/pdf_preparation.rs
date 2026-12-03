use super::recovery_rows::RecoveryRowStore;
use rusqlite::{types::Value, Connection, OptionalExtension, Transaction, TransactionBehavior};

const PENDING_BOOKMARKS: &str =
    include_str!("../../../../../packages/db-schema/src/replication/pdf-bookmarks-pending.sql");

pub(super) fn prepare_bookmarks(db: &Connection, generation: &str) -> Result<(), String> {
    loop {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let actual: Option<String> = tx
            .query_row(
                "SELECT value FROM schema_meta WHERE key='local_generation'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if actual.as_deref() != Some(generation) {
            return Err("DATABASE_REPLACED: 原 PDF 书签资料库代次已变化".into());
        }
        let rows = tx
            .prepare(PENDING_BOOKMARKS)
            .map_err(|e| e.to_string())?
            .query_map([17], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        if rows.is_empty() {
            return Ok(());
        }
        let source: String = tx
            .query_row(
                "SELECT source_id FROM library_identity WHERE id=1",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("旧 PDF 书签缺少原来源身份，原材料保留")?;
        let tables = tx
            .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*'")
            .map_err(|e| e.to_string())?
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        for table in tables {
            let predicate = if table == "replica_install_context" {
                " WHERE id<>'main' OR active<>0"
            } else {
                ""
            };
            let occupied: bool = tx
                .query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM \"{}\"{predicate})",
                        table.replace('"', "\"\"")
                    ),
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if occupied {
                return Err("已有复制会话需显式迁移，原 PDF 书签和队列保留".into());
            }
        }
        let archive = RecoveryRowStore::new(&tx, &source, &["pdf_bookmarks"])?;
        for (id, orphan) in rows.iter().take(16) {
            archive.capture(
                "pdf_bookmarks",
                &[Value::Integer(*id)],
                if *orphan {
                    "orphan-pdf-bookmark"
                } else {
                    "invalid-pdf-bookmark"
                },
                &format!("pdf_bookmarks:{id}"),
            )?;
            tx.execute("DELETE FROM pdf_bookmarks WHERE id=?1", [id])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        if rows.len() <= 16 {
            return Ok(());
        }
    }
}
