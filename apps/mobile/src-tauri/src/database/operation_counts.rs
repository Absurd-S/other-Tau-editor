use rusqlite::Connection;

const SETTLE_SQL: &str =
    include_str!("../../../../../packages/db-schema/src/operation-counts/settle.sql");
const PRUNE_BUCKETS_SQL: &str =
    include_str!("../../../../../packages/db-schema/src/operation-counts/prune-buckets.sql");
const PRUNE_SQL: &str =
    include_str!("../../../../../packages/db-schema/src/operation-counts/prune.sql");
const STATUS_SQL: &str =
    include_str!("../../../../../packages/db-schema/src/operation-counts/status.sql");
const RECORD_PRUNED_SQL: &str =
    include_str!("../../../../../packages/db-schema/src/operation-counts/record-pruned.sql");

fn settle(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    conn.execute(SETTLE_SQL, [now])?;
    conn.execute(
        "UPDATE operation_daily_local_buckets SET pending=0 WHERE pending=1",
        [],
    )?;
    Ok(())
}

// 延后清除本机标记会产生没有同步原件的独立提交，打断下一次正文捕获的连续性。
pub(super) fn settle_captured(tx: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    let pending: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM operation_daily_local_buckets WHERE pending=1)",
        [],
        |row| row.get(0),
    )?;
    if pending {
        settle(tx, chrono::Utc::now().timestamp_millis())?;
    }
    Ok(())
}

pub(crate) fn maintain(conn: &Connection, now: i64, prune: bool) -> Result<(), String> {
    let (pending, prune_due): (bool, bool) = conn
        .query_row(STATUS_SQL, [now], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| e.to_string())?;
    let should_prune = prune && prune_due;
    if !should_prune && !pending {
        return Ok(());
    }
    let tx = super::capture::transaction(conn).map_err(|e| e.to_string())?;
    let installing: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_install_context WHERE id='main' AND active<>0)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if installing {
        return Err("活动统计不能在同步回放中结算".into());
    }
    settle(&tx, now).map_err(|e| e.to_string())?;
    if should_prune {
        tx.execute(PRUNE_SQL, [now]).map_err(|e| e.to_string())?;
        tx.execute(PRUNE_BUCKETS_SQL, [now])
            .map_err(|e| e.to_string())?;
        tx.execute(RECORD_PRUNED_SQL, [now])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}
