use rusqlite::Connection;

/// 从未启用同步的旧用户库只重建空的私有表，业务原件由主库升级保留。
pub(super) fn prepare(conn: &Connection) -> Result<(), String> {
    if conn.is_autocommit() {
        return Err("复制元数据准备需要开库事务".into());
    }
    let old: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('replica_rows')) AND NOT EXISTS(SELECT 1 FROM pragma_table_info('replica_rows') WHERE name='id')", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    if old {
        for table in [
            "replica_state",
            "replica_rows",
            "replica_identity",
            "replica_capture_batches",
            "replica_capture_parts",
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
                    [table],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if exists {
                let occupied: bool = conn
                    .query_row(
                        &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if occupied {
                    return Err("REPLICA_STORAGE_DAMAGED: 不支持开发期同步材料，原资料保留".into());
                }
            }
        }
        conn.execute_batch("DROP TABLE replica_identity;DROP TABLE replica_rows")
            .map_err(|e| e.to_string())?;
    }
    conn.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main/54_replication.sql"
    ))
    .map_err(|e| e.to_string())
}
