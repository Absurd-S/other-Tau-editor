use super::*;
use crate::database::common::{release_content_reference, trigger_reconcile};
use rusqlite::Connection;

#[cfg(test)]
mod creation_tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    #[test]
    fn moving_a_task_keeps_its_complete_subtree_in_the_destination_group_and_rolls_back_together() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'原目录',1,1),(2,'目标目录',1,1);
          INSERT INTO todo_item(id,group_id,parent_id,title,create_time,update_time) VALUES
          (1,1,NULL,'父任务',10,10),(2,1,1,'子任务',11,11),(3,1,2,'孙任务',12,12),
          (4,1,NULL,'独立任务',13,13),(5,2,NULL,'目标父任务',14,14);").unwrap();
        let payload: MoveAndReorderPayload = serde_json::from_value(json!({
            "id":1,"toGroupId":2,"toParentId":5
        }))
        .unwrap();
        let tx = conn.transaction().unwrap();
        let moved = move_and_reorder_in_tx(&tx, &payload).unwrap();
        assert_eq!(moved.group_id, 2);
        assert_eq!(moved.parent_id, Some(5));
        tx.commit().unwrap();
        let facts = |conn: &Connection| {
            conn.prepare("SELECT id,group_id,parent_id FROM todo_item ORDER BY id")
                .unwrap()
                .query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(
            facts(&conn),
            vec![
                (1, 2, Some(5)),
                (2, 2, Some(1)),
                (3, 2, Some(2)),
                (4, 1, None),
                (5, 2, None)
            ]
        );
        conn.execute_batch("CREATE TEMP TRIGGER reject_subtree_move BEFORE UPDATE OF group_id ON todo_item WHEN NEW.id=3 BEGIN SELECT RAISE(ABORT,'subtree-move-failure'); END;").unwrap();
        let before = facts(&conn);
        let notifications: i64 = conn
            .query_row("SELECT COUNT(*) FROM data_change_log", [], |row| row.get(0))
            .unwrap();
        let payload: MoveAndReorderPayload =
            serde_json::from_value(json!({"id":1,"toGroupId":1,"toParentId":null})).unwrap();
        let tx = conn.transaction().unwrap();
        assert!(move_and_reorder_in_tx(&tx, &payload)
            .unwrap_err()
            .contains("subtree-move-failure"));
        drop(tx);
        assert_eq!(facts(&conn), before);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM data_change_log", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            notifications
        );
        assert_eq!(
            conn.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }

    #[test]
    fn prepared_description_and_todo_share_the_original_transaction() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'测试',1,1)",
            [],
        )
        .unwrap();
        let contract = json!({"format":2,"domain":"editor-node","owner":"test.note","type":"test.note","dataVersion":1,"kind":"block","isVoid":false,"textFields":["source"],"structuredFields":[],"resources":[]});
        let id = format!(
            "{:x}",
            Sha256::digest(serde_json::to_string(&contract).unwrap().as_bytes())
        );
        let payload: CreateTodoItemPayload = serde_json::from_value(json!({
            "groupId": 1, "title": "待办", "descriptionCount": 2,
            "descriptionContent": [{"type":"test.note","tauContract":id,"source":"hello world","children":[]}],
            "contracts": {id.clone(): contract}
        })).unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let tx = conn.transaction().unwrap();
        let item = create_item_with_payload(&tx, &payload, zone).unwrap();
        let content_id = item.description_content_id.unwrap();
        assert_eq!(
            item.description_content.unwrap()[0]["source"],
            "hello world"
        );
        let stored: String = tx
            .query_row(
                "SELECT contract_ids FROM content_documents WHERE content_id=?1",
                [content_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            crate::database::contract_storage::read(&tx, &stored).unwrap(),
            payload.contracts.clone().unwrap()
        );
        tx.commit().unwrap();

        // 正文已写入后让业务实体失败，事务必须连正文及契约一起回滚。
        conn.execute_batch("CREATE TEMP TRIGGER reject_todo BEFORE INSERT ON todo_item BEGIN SELECT RAISE(ABORT,'测试回滚'); END;").unwrap();
        let tx = conn.transaction().unwrap();
        assert!(create_item_with_payload(&tx, &payload, zone).is_err());
        drop(tx);
        for table in ["todo_item", "contents", "content_documents"] {
            assert_eq!(
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
        }
        conn.execute_batch("DROP TRIGGER reject_todo").unwrap();
        let mut missing = payload;
        missing.contracts = None;
        let tx = conn.transaction().unwrap();
        assert!(create_item_with_payload(&tx, &missing, zone)
            .unwrap_err()
            .starts_with("CONTENT_CONTRACT_INVALID:"));
        drop(tx);
        assert_eq!(
            conn.query_row("SELECT count(*) FROM todo_item", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn priority_tags_and_clearing_nullable_timestamps_persist_correctly() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'工作',1,1)",
            [],
        )
        .unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let create_payload: CreateTodoItemPayload = serde_json::from_value(json!({
            "groupId": 1,
            "title": "验证字段对齐",
            "type": "deadline",
            "descriptionCount": 0,
            "startAt": 1_700_000_000_000_i64,
            "dueAt": 1_700_086_400_000_i64,
            "priority": "high",
            "tags": [" 移动端 ", "", "P0", "移动端"]
        }))
        .unwrap();
        let tx = conn.transaction().unwrap();
        let created = create_item_with_payload(&tx, &create_payload, zone).unwrap();
        tx.commit().unwrap();
        assert_eq!(created.priority, "high");
        assert_eq!(created.tags, vec!["移动端", "P0"]);
        assert_eq!(created.due_at, Some(1_700_086_400_000));
        assert_eq!(created.start_at, Some(1_700_000_000_000));

        // 缺省不改 dueAt/priority/tags，显式 null 清空 dueAt 与 startAt
        let keep_payload: UpdateTodoItemPayload = serde_json::from_value(json!({
            "id": created.id,
            "title": "验证字段对齐（已改标题）"
        }))
        .unwrap();
        let tx = conn.transaction().unwrap();
        let kept = update_item_in_tx(&tx, &keep_payload, zone).unwrap();
        tx.commit().unwrap();
        assert_eq!(kept.due_at, Some(1_700_086_400_000));
        assert_eq!(kept.priority, "high");
        assert_eq!(kept.tags, vec!["移动端", "P0"]);

        let clear_payload: UpdateTodoItemPayload = serde_json::from_value(json!({
            "id": created.id,
            "type": "normal",
            "dueAt": null,
            "startAt": null,
            "priority": "low",
            "tags": ["已清理"]
        }))
        .unwrap();
        let tx = conn.transaction().unwrap();
        let cleared = update_item_in_tx(&tx, &clear_payload, zone).unwrap();
        tx.commit().unwrap();
        assert_eq!(cleared.r#type, "normal");
        assert_eq!(cleared.due_at, None);
        assert_eq!(cleared.start_at, None);
        assert_eq!(cleared.priority, "low");
        assert_eq!(cleared.tags, vec!["已清理"]);

        let fetched = get_item_by_id(&conn, created.id).unwrap().unwrap();
        assert_eq!(fetched.priority, "low");
        assert_eq!(fetched.tags, vec!["已清理"]);
        assert_eq!(fetched.due_at, None);
    }
}

pub(crate) fn get_item_by_id(conn: &Connection, id: i64) -> Result<Option<TodoItem>, String> {
    conn.query_row(
        &format!("{TODO_ITEM_SELECT} WHERE ti.id = ?1 LIMIT 1"),
        params![id],
        parse_item_row,
    )
    .optional()
    .map_err(|e| format_db_error("TODO_QUERY_FAILED", "query todo item", e))
}

fn query_items_with_sql(
    tx: &Transaction<'_>,
    sql: &str,
    params_any: &[&dyn rusqlite::ToSql],
) -> Result<Vec<TodoItem>, String> {
    let mut stmt = tx
        .prepare(sql)
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "prepare item query", e))?;
    let rows = stmt
        .query_map(params_any, parse_item_row)
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "query items", e))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| format_db_error("TODO_QUERY_FAILED", "parse item row", e))?);
    }
    Ok(items)
}

fn query_max_sort_index(
    tx: &Transaction<'_>,
    group_id: i64,
    parent_id: Option<i64>,
) -> Result<i64, String> {
    if let Some(pid) = parent_id {
        tx.query_row(
            "SELECT COALESCE(MAX(sort_index), 0) FROM todo_item WHERE group_id = ?1 AND parent_id = ?2",
            params![group_id, pid],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "query max sort index", e))
    } else {
        tx.query_row(
            "SELECT COALESCE(MAX(sort_index), 0) FROM todo_item WHERE group_id = ?1 AND parent_id IS NULL",
            params![group_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "query max sort index", e))
    }
}

pub(crate) fn create_item_with_payload(
    tx: &Transaction<'_>,
    payload: &CreateTodoItemPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<TodoItem, String> {
    reject_retired_type(&payload.item_type)?;
    if payload.description_count < 0 || payload.description_count > 9_007_199_254_740_991 {
        return Err("TODO_INVALID_WORD_COUNT: invalid word count".to_string());
    }
    let item_type = match payload.item_type.clone() {
        Some(value) => normalize_item_type(Some(value)),
        None if payload.due_at.is_some() => "deadline".to_string(),
        None => "normal".to_string(),
    };
    let priority = match payload.priority.as_deref() {
        Some(value) => normalize_todo_priority(value)?,
        None => "none",
    };
    let tags_json = payload
        .tags
        .as_deref()
        .map(serialize_todo_tags)
        .unwrap_or_else(|| "[]".to_string());
    if let Some(parent) = payload.parent_id {
        let valid: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM todo_item WHERE id=?1 AND group_id=?2)",
                params![parent, payload.group_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !valid {
            return Err("TODO_PARENT_CHANGED: 父待办不存在或不属于目标清单".into());
        }
    }
    let sort_index = query_max_sort_index(tx, payload.group_id, payload.parent_id)? + 1024;
    let now = now_millis();
    let description_content_id = if let Some(content) = &payload.description_content {
        Some(insert_content_record(
            tx,
            content,
            payload.contracts.as_ref(),
            payload.description_count,
            now,
        )?)
    } else {
        None
    };

    tx.execute(
        "
        INSERT INTO todo_item
        (id, group_id, parent_id, title, type, description_content_id, is_completed, start_at, due_at, remind_before, completed_at, sort_index, is_archived, create_time, update_time, priority, tags)
        VALUES (?11, ?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, NULL, ?9, 0, ?10, ?10, ?12, ?13)
        ",
        params![
            payload.group_id,
            payload.parent_id,
            payload.title,
            item_type,
            description_content_id,
            payload.start_at,
            payload.due_at,
            payload.remind_before,
            sort_index,
            now,
            super::super::assistant_tasks::next_id(tx, "todo_item")?,
            priority,
            tags_json,
        ],
    )
    .map_err(|e| format_db_error("TODO_CREATE_FAILED", "insert todo item", e))?;
    let item_id = tx.last_insert_rowid();
    todo_calendar_sync::sync_single_item(tx, item_id, time_zone)?;
    get_item_by_id(tx, item_id)?.ok_or_else(|| "TODO_NOT_FOUND: todo item not found".to_string())
}

fn normalize_order_for_siblings(
    tx: &Transaction<'_>,
    group_id: i64,
    parent_id: Option<i64>,
) -> Result<(), String> {
    let mut stmt = if parent_id.is_some() {
        tx.prepare(
            "SELECT id FROM todo_item WHERE group_id = ?1 AND parent_id = ?2 ORDER BY sort_index ASC",
        )
        .map_err(|e| format_db_error("TODO_REORDER_FAILED", "prepare sibling query", e))?
    } else {
        tx.prepare(
            "SELECT id FROM todo_item WHERE group_id = ?1 AND parent_id IS NULL ORDER BY sort_index ASC",
        )
        .map_err(|e| format_db_error("TODO_REORDER_FAILED", "prepare sibling query", e))?
    };

    let mut sibling_ids = Vec::new();
    if let Some(pid) = parent_id {
        let rows = stmt
            .query_map(params![group_id, pid], |row| row.get::<_, i64>(0))
            .map_err(|e| format_db_error("TODO_REORDER_FAILED", "query siblings", e))?;
        for row in rows {
            sibling_ids.push(
                row.map_err(|e| format_db_error("TODO_REORDER_FAILED", "parse sibling row", e))?,
            );
        }
    } else {
        let rows = stmt
            .query_map(params![group_id], |row| row.get::<_, i64>(0))
            .map_err(|e| format_db_error("TODO_REORDER_FAILED", "query siblings", e))?;
        for row in rows {
            sibling_ids.push(
                row.map_err(|e| format_db_error("TODO_REORDER_FAILED", "parse sibling row", e))?,
            );
        }
    }

    let now = now_millis();
    for (index, id) in sibling_ids.into_iter().enumerate() {
        tx.execute(
            "UPDATE todo_item SET sort_index = ?1, update_time = ?2 WHERE id = ?3",
            params![((index as i64) + 1) * 1024, now, id],
        )
        .map_err(|e| format_db_error("TODO_REORDER_FAILED", "normalize sibling order", e))?;
    }
    Ok(())
}

pub(crate) fn move_and_reorder_in_tx(
    tx: &Transaction<'_>,
    payload: &MoveAndReorderPayload,
) -> Result<TodoItem, String> {
    let _cur = get_item_by_id(tx, payload.id)?
        .ok_or_else(|| "TODO_NOT_FOUND: todo item does not exist".to_string())?;
    let now = now_millis();

    let before_sort = payload.before_id.and_then(|id| {
        tx.query_row(
            "SELECT sort_index FROM todo_item WHERE id = ?1 LIMIT 1",
            params![id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .ok()
        .flatten()
    });
    let after_sort = payload.after_id.and_then(|id| {
        tx.query_row(
            "SELECT sort_index FROM todo_item WHERE id = ?1 LIMIT 1",
            params![id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .ok()
        .flatten()
    });

    let mut new_sort = if let (Some(before), Some(after)) = (before_sort, after_sort) {
        ((before + after) / 2).max(1)
    } else if let Some(before) = before_sort {
        let prev = tx
            .query_row(
                "
                SELECT sort_index FROM todo_item
                WHERE group_id = ?1 AND ((parent_id IS NULL AND ?2 IS NULL) OR parent_id = ?2) AND sort_index < ?3
                ORDER BY sort_index DESC LIMIT 1
                ",
                params![payload.to_group_id, payload.to_parent_id, before],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| format_db_error("TODO_REORDER_FAILED", "query previous sibling", e))?;
        ((prev.unwrap_or(0) + before) / 2).max(1)
    } else if let Some(after) = after_sort {
        let next = tx
            .query_row(
                "
                SELECT sort_index FROM todo_item
                WHERE group_id = ?1 AND ((parent_id IS NULL AND ?2 IS NULL) OR parent_id = ?2) AND sort_index > ?3
                ORDER BY sort_index ASC LIMIT 1
                ",
                params![payload.to_group_id, payload.to_parent_id, after],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| format_db_error("TODO_REORDER_FAILED", "query next sibling", e))?;
        ((after + next.unwrap_or(after + 1024)) / 2).max(1)
    } else {
        query_max_sort_index(tx, payload.to_group_id, payload.to_parent_id)? + 1024
    };

    if new_sort <= 0 {
        new_sort = 1024;
    }

    tx.execute(
        "
        UPDATE todo_item
        SET group_id = ?1, parent_id = ?2, sort_index = ?3, update_time = ?4
        WHERE id = ?5
        ",
        params![
            payload.to_group_id,
            payload.to_parent_id,
            new_sort,
            now,
            payload.id
        ],
    )
    .map_err(|e| format_db_error("TODO_REORDER_FAILED", "update todo order", e))?;

    // 子树沿用根任务的目录，避免跨目录移动后把子任务留成孤儿。
    tx.execute(
        "WITH RECURSIVE descendants(id) AS (
          SELECT id FROM todo_item WHERE parent_id=?1
          UNION
          SELECT child.id FROM todo_item child JOIN descendants parent ON child.parent_id=parent.id
        )
        UPDATE todo_item SET group_id=?2,update_time=?3
        WHERE id IN(SELECT id FROM descendants) AND group_id!=?2",
        params![payload.id, payload.to_group_id, now],
    )
    .map_err(|e| format_db_error("TODO_REORDER_FAILED", "move descendant groups", e))?;

    normalize_order_for_siblings(tx, payload.to_group_id, payload.to_parent_id)?;
    get_item_by_id(tx, payload.id)?.ok_or_else(|| "TODO_NOT_FOUND: todo item not found".to_string())
}

pub(super) fn delete_recurrence_by_item_in_tx(
    tx: &Transaction<'_>,
    todo_item_id: i64,
) -> Result<(), String> {
    let recurrence_id = tx
        .query_row(
            "SELECT id FROM todo_recurrence WHERE todo_item_id = ?1 LIMIT 1",
            params![todo_item_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|e| {
            format_db_error(
                "TODO_RECURRENCE_DELETE_FAILED",
                "query recurrence by item",
                e,
            )
        })?;
    if let Some(rid) = recurrence_id {
        tx.execute(
            "DELETE FROM todo_recurrence_completion WHERE recurrence_id = ?1",
            params![rid],
        )
        .map_err(|e| {
            format_db_error(
                "TODO_RECURRENCE_DELETE_FAILED",
                "delete recurrence completions",
                e,
            )
        })?;
        tx.execute("DELETE FROM todo_recurrence WHERE id = ?1", params![rid])
            .map_err(|e| {
                format_db_error("TODO_RECURRENCE_DELETE_FAILED", "delete recurrence", e)
            })?;
    }
    Ok(())
}

#[tauri::command]
pub fn todo_get_item_by_id(
    app: AppHandle,
    payload: TodoIdPayload,
    context: Option<super::super::common::DatabaseCommandContext>,
) -> Result<Option<TodoItem>, String> {
    let conn = super::super::common::open_scoped_database(&app, context.as_ref())?;
    get_item_by_id(&conn, payload.id)
}

#[tauri::command]
pub fn todo_list_items(app: AppHandle, payload: ListItemsPayload) -> Result<Vec<TodoItem>, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "begin transaction", e))?;
    let items = query_items_with_sql(
        &tx,
        &format!(
            "{TODO_ITEM_SELECT}
             WHERE ti.group_id = ?1 AND ti.is_archived = 0
             ORDER BY ti.parent_id IS NOT NULL, ti.parent_id, ti.sort_index ASC"
        ),
        &[&payload.group_id],
    )?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "commit transaction", e))?;
    Ok(items)
}

#[tauri::command]
pub fn todo_list_items_by_type(
    app: AppHandle,
    payload: ListItemsByTypePayload,
) -> Result<Vec<TodoItem>, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "begin transaction", e))?;
    let archive_clause = if payload.include_archived {
        "1 = 1"
    } else {
        "ti.is_archived = 0"
    };
    let items = if payload.item_type.trim().eq_ignore_ascii_case("all") {
        query_items_with_sql(
            &tx,
            &format!(
                "{TODO_ITEM_SELECT}
                 WHERE {archive_clause}
                 ORDER BY ti.group_id, ti.parent_id IS NOT NULL, ti.parent_id, ti.sort_index ASC"
            ),
            &[],
        )?
    } else if payload.item_type.trim().eq_ignore_ascii_case("inbox") {
        let inbox_id: Option<i64> = tx
            .query_row(
                "SELECT id FROM todo_group WHERE is_system = 1 AND system_type = 'inbox' LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format_db_error("TODO_QUERY_FAILED", "query inbox group", e))?;
        if let Some(group_id) = inbox_id {
            query_items_with_sql(
                &tx,
                &format!(
                    "{TODO_ITEM_SELECT}
                     WHERE {archive_clause} AND ti.group_id = ?1
                     ORDER BY ti.parent_id IS NOT NULL, ti.parent_id, ti.sort_index ASC"
                ),
                &[&group_id],
            )?
        } else {
            Vec::new()
        }
    } else {
        query_items_with_sql(
            &tx,
            &format!(
                "{TODO_ITEM_SELECT}
                 WHERE {archive_clause} AND ti.type = ?1
                 ORDER BY ti.group_id, ti.parent_id IS NOT NULL, ti.parent_id, ti.sort_index ASC"
            ),
            &[&payload.item_type],
        )?
    };
    tx.commit()
        .map_err(|e| format_db_error("TODO_QUERY_FAILED", "commit transaction", e))?;
    Ok(items)
}

#[tauri::command]
pub fn todo_create_item(
    app: AppHandle,
    payload: CreateTodoItemPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
    database_name: String,
) -> Result<TodoItem, String> {
    let mut conn = schema::open_active_database(&app)?;
    if conn.database_name() != database_name {
        return Err("CONTENT_SOURCE_CONFLICT: 资料库已切换，请返回原资料库后重试".into());
    }
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "begin transaction", e))?;
    let item = create_item_with_payload(&tx, &payload, time_zone)?;
    super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(item)
}

#[tauri::command]
pub fn todo_create_item_relative(
    app: AppHandle,
    payload: CreateTodoItemRelativePayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
    database_name: String,
) -> Result<TodoItem, String> {
    let mut conn = schema::open_active_database(&app)?;
    if conn.database_name() != database_name {
        return Err("CONTENT_SOURCE_CONFLICT: 资料库已切换，请返回原资料库后重试".into());
    }
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "begin transaction", e))?;
    let ref_item = get_item_by_id(&tx, payload.ref_id)?
        .ok_or_else(|| "TODO_NOT_FOUND: ref todo item does not exist".to_string())?;

    let create_payload = CreateTodoItemPayload {
        group_id: ref_item.group_id,
        parent_id: if payload.position == "child" {
            Some(ref_item.id)
        } else {
            ref_item.parent_id
        },
        title: payload.title,
        item_type: payload.item_type,
        description_content: payload.description_content,
        contracts: payload.contracts,
        description_count: payload.description_count,
        start_at: payload.start_at,
        due_at: payload.due_at,
        remind_before: payload.remind_before,
        priority: payload.priority,
        tags: payload.tags,
    };
    let created = create_item_with_payload(&tx, &create_payload, time_zone)?;

    if payload.position == "above" || payload.position == "below" {
        let siblings = query_items_with_sql(
            &tx,
            &format!(
                "{TODO_ITEM_SELECT}
                 WHERE ti.group_id = ?1
                   AND ((ti.parent_id IS NULL AND ?2 IS NULL) OR ti.parent_id = ?2)
                 ORDER BY ti.sort_index ASC"
            ),
            &[&ref_item.group_id, &ref_item.parent_id],
        )?;
        let index = siblings
            .iter()
            .position(|item| item.id == ref_item.id)
            .unwrap_or(0);
        let before_id = if payload.position == "above" {
            siblings.get(index.saturating_sub(1)).map(|item| item.id)
        } else {
            Some(ref_item.id)
        };
        let after_id = if payload.position == "above" {
            Some(ref_item.id)
        } else {
            siblings.get(index + 1).map(|item| item.id)
        };
        let moved = move_and_reorder_in_tx(
            &tx,
            &MoveAndReorderPayload {
                id: created.id,
                to_group_id: ref_item.group_id,
                to_parent_id: ref_item.parent_id,
                before_id,
                after_id,
            },
        )?;
        super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
        tx.commit()
            .map_err(|e| format_db_error("TODO_CREATE_FAILED", "commit transaction", e))?;
        trigger_reconcile(&app);
        return Ok(moved);
    }

    super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_CREATE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(created)
}

pub(crate) fn update_item_in_tx(
    tx: &Transaction<'_>,
    payload: &UpdateTodoItemPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<TodoItem, String> {
    let current = get_item_by_id(tx, payload.id)?
        .ok_or_else(|| "TODO_NOT_FOUND: todo item does not exist".to_string())?;
    let now = now_millis();
    reject_retired_type(&payload.item_type)?;
    let next_due_at = payload.due_at.unwrap_or(current.due_at);
    let next_type = if let Some(ref explicit) = payload.item_type {
        normalize_item_type(Some(explicit.clone()))
    } else if current.r#type != "recurring" && payload.due_at.is_some() {
        if next_due_at.is_some() {
            "deadline".to_string()
        } else {
            "normal".to_string()
        }
    } else {
        normalize_item_type(Some(current.r#type.clone()))
    };
    let next_priority = match payload.priority.as_deref() {
        Some(value) => normalize_todo_priority(value)?,
        None => current.priority.as_str(),
    };
    let next_tags_json = match payload.tags.as_deref() {
        Some(tags) => serialize_todo_tags(tags),
        None => serialize_todo_tags(&current.tags),
    };
    let type_changed = next_type != current.r#type;
    // 切换待办类型时（deadline ↔ recurring ↔ normal），提醒口径不再兼容，一并清空
    let anchor_changed = payload.due_at.is_some()
        && (next_due_at.is_none()
            || current
                .due_at
                .zip(next_due_at)
                .is_some_and(|(before, after)| {
                    (time_zone.start_of_day(before) == before)
                        != (time_zone.start_of_day(after) == after)
                }));
    let clear_reminders = type_changed || anchor_changed || payload.remind_before == Some(None);
    let can_remind = next_type == "recurring" || (next_type == "deadline" && next_due_at.is_some());
    let next_remind_before = if !can_remind {
        None
    } else if let Some(explicit) = payload.remind_before {
        explicit
    } else if type_changed || anchor_changed {
        None
    } else {
        current.remind_before
    };
    let next_description_content_id = payload
        .description_content_id
        .unwrap_or(current.description_content_id);
    let next_start_at = payload.start_at.unwrap_or(current.start_at);
    tx.execute(
        "
        UPDATE todo_item
        SET title = ?1, type = ?2, description_content_id = ?3, start_at = ?4, due_at = ?5,
            remind_before = ?6, priority = ?7, tags = ?8, update_time = ?9
        WHERE id = ?10
        ",
        params![
            payload.title.clone().unwrap_or(current.title),
            next_type,
            next_description_content_id,
            next_start_at,
            next_due_at,
            next_remind_before,
            next_priority,
            next_tags_json,
            now,
            payload.id
        ],
    )
    .map_err(|e| format_db_error("TODO_UPDATE_FAILED", "update todo item", e))?;

    if clear_reminders {
        super::super::reminders::replace_owner(tx, "todo", payload.id, &[])?;
    }

    todo_calendar_sync::sync_single_item(tx, payload.id, time_zone)?;
    let item = get_item_by_id(tx, payload.id)?
        .ok_or_else(|| "TODO_NOT_FOUND: todo item does not exist".to_string())?;
    super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
    Ok(item)
}

#[tauri::command]
pub fn todo_update_item(
    app: AppHandle,
    payload: UpdateTodoItemPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<TodoItem, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_UPDATE_FAILED", "begin transaction", e))?;
    let item = update_item_in_tx(&tx, &payload, time_zone)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_UPDATE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(item)
}

#[tauri::command]
pub fn todo_toggle_complete_cascade(
    app: AppHandle,
    payload: ToggleCompleteCascadePayload,
) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_COMPLETE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let completed = if payload.is_completed { 1 } else { 0 };
    tx.execute(
        &format!(
            "
            WITH RECURSIVE descendants(id) AS (
              SELECT id FROM todo_item WHERE id = {id}
              UNION
              SELECT ti.id FROM todo_item ti JOIN descendants d ON ti.parent_id = d.id
            )
            UPDATE todo_item
            SET is_completed = {completed},
                completed_at = CASE WHEN {completed} = 1 THEN {now} ELSE NULL END,
                update_time = {now}
            WHERE id IN (SELECT id FROM descendants)
            ",
            id = payload.id,
            completed = completed,
            now = now
        ),
        [],
    )
    .map_err(|e| format_db_error("TODO_COMPLETE_FAILED", "toggle complete cascade", e))?;
    let changed = tx
        .query_row("SELECT changes()", [], |row| row.get::<_, i64>(0))
        .map_err(|e| format_db_error("TODO_COMPLETE_FAILED", "query changed rows", e))?;
    super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_COMPLETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(changed)
}

#[tauri::command]
pub fn todo_move_and_reorder(
    app: AppHandle,
    payload: MoveAndReorderPayload,
) -> Result<TodoItem, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_REORDER_FAILED", "begin transaction", e))?;
    let item = move_and_reorder_in_tx(&tx, &payload)?;
    super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_REORDER_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(item)
}

#[tauri::command]
pub fn todo_archive_item(
    app: AppHandle,
    payload: ArchiveTodoItemPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_ARCHIVE_FAILED", "begin transaction", e))?;
    let changed = tx
        .execute(
            "UPDATE todo_item SET is_archived = ?1, update_time = ?2 WHERE id = ?3",
            params![
                if payload.is_archived { 1 } else { 0 },
                now_millis(),
                payload.id
            ],
        )
        .map_err(|e| format_db_error("TODO_ARCHIVE_FAILED", "archive todo item", e))?;
    if payload.is_archived {
        todo_calendar_sync::remove_all_by_todo(&tx, payload.id)?;
    } else {
        todo_calendar_sync::sync_single_item(&tx, payload.id, time_zone)?;
    }
    super::super::common::write_operation(&tx, "todo", "update", 0, now_millis())?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_ARCHIVE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(changed as i64)
}

#[tauri::command]
pub fn todo_delete_item(app: AppHandle, payload: TodoIdPayload) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "begin transaction", e))?;
    let changed = delete_single_in(&tx, payload.id)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(changed as i64)
}

pub(crate) fn delete_single_in(tx: &Transaction<'_>, id: i64) -> Result<i64, String> {
    let description_content_id = tx
        .query_row(
            "SELECT description_content_id FROM todo_item WHERE id = ?1 LIMIT 1",
            params![id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .optional()
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "query todo item", e))?
        .ok_or_else(|| "TODO_NOT_FOUND: todo item does not exist".to_string())?;
    cleanup_todo_dependencies_in_tx(tx, id)?;
    let changed = tx
        .execute("DELETE FROM todo_item WHERE id = ?1", params![id])
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "delete todo item", e))?;
    if let Some(content_id) = description_content_id {
        release_content_reference(tx, content_id)?;
    }
    super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
    Ok(changed as i64)
}

#[tauri::command]
pub fn todo_delete_item_cascade(app: AppHandle, payload: TodoIdPayload) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "begin transaction", e))?;
    let changed = delete_tree_in(&tx, payload.id)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(changed)
}

pub(crate) fn delete_tree_in(tx: &Transaction<'_>, id: i64) -> Result<i64, String> {
    let mut todo_ids = Vec::new();
    let mut content_ids = Vec::new();
    {
        let mut stmt = tx
            .prepare(
                "
                WITH RECURSIVE descendants(id) AS (
                  SELECT id FROM todo_item WHERE id = ?1
                  UNION
                  SELECT ti.id FROM todo_item ti JOIN descendants d ON ti.parent_id = d.id
                )
                SELECT id, description_content_id FROM todo_item WHERE id IN (SELECT id FROM descendants)
                ",
            )
            .map_err(|e| format_db_error("TODO_DELETE_FAILED", "prepare descendant query", e))?;
        let rows = stmt
            .query_map(params![id], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
            })
            .map_err(|e| format_db_error("TODO_DELETE_FAILED", "query descendants", e))?;

        for row in rows {
            let (todo_id, content_id) =
                row.map_err(|e| format_db_error("TODO_DELETE_FAILED", "parse descendant row", e))?;
            todo_ids.push(todo_id);
            if let Some(cid) = content_id {
                content_ids.push(cid);
            }
        }
    }
    if todo_ids.is_empty() {
        return Err("TODO_NOT_FOUND: todo item does not exist".to_string());
    }

    for todo_id in todo_ids.iter().copied() {
        cleanup_todo_dependencies_in_tx(tx, todo_id)?;
    }

    tx.execute(
        "
        WITH RECURSIVE descendants(id) AS (
          SELECT id FROM todo_item WHERE id = ?1
          UNION
          SELECT ti.id FROM todo_item ti JOIN descendants d ON ti.parent_id = d.id
        )
        DELETE FROM todo_item WHERE id IN (SELECT id FROM descendants)
        ",
        params![id],
    )
    .map_err(|e| format_db_error("TODO_DELETE_FAILED", "delete descendants", e))?;
    let changed = tx
        .query_row("SELECT changes()", [], |row| row.get::<_, i64>(0))
        .map_err(|e| format_db_error("TODO_DELETE_FAILED", "query changed rows", e))?;

    for content_id in content_ids {
        release_content_reference(tx, content_id)?;
    }

    super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
    Ok(changed)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertEventToTodoPayload {
    pub event_id: i64,
    pub group_id: i64,
    #[serde(default)]
    pub priority: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertEventToTodoResult {
    pub item: TodoItem,
    pub event: crate::database::calendar_types::CalendarEventDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkSchedulePayload {
    pub event_id: i64,
}

pub(crate) fn convert_event_to_todo_in_tx(
    tx: &Transaction<'_>,
    payload: &ConvertEventToTodoPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<ConvertEventToTodoResult, String> {
    let event =
        crate::database::calendar::get_event_by_id_with_conn(tx, payload.event_id, time_zone)
            .map_err(|_| "EVENT_NOT_FOUND: 日程不存在或已删除".to_string())?;
    let document_linked: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM doc_task_calendar_link WHERE calendar_event_id=?1)",
            [payload.event_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if document_linked {
        return Err("EVENT_CONVERSION_BLOCKED: 已绑定正文待办的日程不可转换".into());
    }
    if event.todo_item_id.is_some() {
        return Err("ALREADY_TODO: 该日程已关联待办".to_string());
    }
    if event.is_in_system_event {
        return Err("EVENT_CONVERSION_BLOCKED: 系统日程不能直接转为待办".to_string());
    }
    if event.recurrence.is_some() || event.recurring_master_id.is_some() {
        return Err("EVENT_CONVERSION_BLOCKED: 重复日程暂不支持直接转为待办".to_string());
    }
    let group_state = tx
        .query_row(
            "SELECT is_system, is_archived FROM todo_group WHERE id = ?1 LIMIT 1",
            params![payload.group_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|e| format_db_error("TODO_CONVERT_FAILED", "query group", e))?
        .ok_or_else(|| "TODO_GROUP_NOT_FOUND: 目标待办清单不存在".to_string())?;
    if group_state.0 == 1 || group_state.1 == 1 {
        return Err("TODO_GROUP_INVALID: 目标待办清单不可写入".to_string());
    }

    let create_payload = CreateTodoItemPayload {
        group_id: payload.group_id,
        parent_id: None,
        title: event.title.clone(),
        item_type: Some("normal".to_string()),
        description_content: None,
        contracts: None,
        description_count: 0,
        start_at: None,
        due_at: None,
        remind_before: None,
        priority: payload.priority.clone(),
        tags: None,
    };
    let created = create_item_with_payload(tx, &create_payload, time_zone)?;
    let now = now_millis();
    if event.detail_content_id > 0 {
        tx.execute(
            "UPDATE todo_item SET description_content_id = ?1, update_time = ?2 WHERE id = ?3",
            params![event.detail_content_id, now, created.id],
        )
        .map_err(|e| format_db_error("TODO_CONVERT_FAILED", "transfer description", e))?;
    }
    tx.execute(
        "UPDATE calendar_event SET todo_item_id = ?1, detail_content_id = 0, start_date = ?2, end_date = ?3, start_time = ?4, end_time = ?5, start_utc_ms = NULL, end_utc_ms = NULL, start_time_zone = NULL, end_time_zone = NULL, update_time = ?6 WHERE id = ?7",
        params![
            created.id,
            event.start_date,
            event.end_date,
            event.start_time,
            event.end_time,
            now,
            payload.event_id,
        ],
    )
    .map_err(|e| format_db_error("TODO_CONVERT_FAILED", "link calendar event", e))?;
    super::super::common::write_operation(tx, "todo", "update", 0, now)?;
    super::super::common::write_operation(tx, "calendar_event", "update", payload.event_id, now)?;
    let updated_item = get_item_by_id(tx, created.id)?
        .ok_or_else(|| "TODO_NOT_FOUND: 创建的待办不存在".to_string())?;
    let updated_event =
        crate::database::calendar::get_event_by_id_with_conn(tx, payload.event_id, time_zone)?;
    Ok(ConvertEventToTodoResult {
        item: updated_item,
        event: updated_event,
    })
}

pub(crate) fn unlink_schedule_in_tx(
    tx: &Transaction<'_>,
    event_id: i64,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<crate::database::calendar_types::CalendarEventDto, String> {
    let now = now_millis();
    let changed = tx
        .execute(
            "UPDATE calendar_event SET todo_item_id = NULL, update_time = ?1 WHERE id = ?2 AND todo_item_id IS NOT NULL",
            params![now, event_id],
        )
        .map_err(|e| format_db_error("TODO_UNLINK_FAILED", "unlink schedule", e))?;
    if changed == 0 {
        return Err("NOT_LINKED: 该日程未关联待办".to_string());
    }
    tx.execute(
        "DELETE FROM todo_schedule_occurrence WHERE calendar_event_id = ?1",
        params![event_id],
    )
    .map_err(|e| format_db_error("TODO_UNLINK_FAILED", "clear schedule occurrence", e))?;
    super::super::common::write_operation(tx, "calendar_event", "update", event_id, now)?;
    crate::database::calendar::get_event_by_id_with_conn(tx, event_id, time_zone)
}

#[tauri::command]
pub fn todo_convert_event_to_todo(
    app: AppHandle,
    context: super::super::common::DatabaseCommandContext,
    payload: ConvertEventToTodoPayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<ConvertEventToTodoResult, String> {
    let mut conn = super::super::common::open_scoped_database(&app, Some(&context))?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_CONVERT_FAILED", "begin transaction", e))?;
    let result = convert_event_to_todo_in_tx(&tx, &payload, time_zone)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_CONVERT_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(result)
}

#[tauri::command]
pub fn todo_unlink_schedule(
    app: AppHandle,
    context: super::super::common::DatabaseCommandContext,
    payload: UnlinkSchedulePayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<crate::database::calendar_types::CalendarEventDto, String> {
    let mut conn = super::super::common::open_scoped_database(&app, Some(&context))?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_UNLINK_FAILED", "begin transaction", e))?;
    let event = unlink_schedule_in_tx(&tx, payload.event_id, time_zone)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_UNLINK_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(event)
}

#[tauri::command]
pub fn todo_batch_update_items(
    app: AppHandle,
    payload: TodoBatchUpdatePayload,
    database_name: String,
    expected_generation: String,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<TodoBatchUpdateResult, String> {
    let mut conn = schema::open_database_by_name(&app, &database_name)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("TODO_BATCH_UPDATE_FAILED", "begin transaction", e))?;
    if expected_generation != schema::database_generation(&tx)? {
        return Err("DATABASE_REPLACED: 批量操作上下文已失效".into());
    }
    let result = batch_update_items_in_tx(&tx, &payload, time_zone)?;
    tx.commit()
        .map_err(|e| format_db_error("TODO_BATCH_UPDATE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(result)
}

fn batch_undo_fingerprint(
    tx: &Transaction<'_>,
    snap: &TodoBatchUndoSnapshotItem,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let subtree = if snap.action == "moveGroup" {
        let mut stmt = tx.prepare("WITH RECURSIVE descendants(id) AS (
          SELECT id FROM todo_item WHERE parent_id=?1 UNION SELECT t.id FROM todo_item t JOIN descendants d ON t.parent_id=d.id
        ) SELECT id,group_id,parent_id,sort_index FROM todo_item WHERE id IN (SELECT id FROM descendants) ORDER BY id").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([snap.id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        vec![]
    };
    let origin = if snap.action == "moveGroup" {
        let group: Option<(i64, i64)> = tx
            .query_row(
                "SELECT id,create_time FROM todo_group WHERE id=?1",
                [snap.group_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let parent: Option<(i64, i64, i64)> = if let Some(id) = snap.parent_id {
            tx.query_row(
                "SELECT id,create_time,group_id FROM todo_item WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
        } else {
            None
        };
        serde_json::json!([group, parent])
    } else {
        serde_json::Value::Null
    };
    let state = serde_json::to_vec(&(
        origin,
        get_item_by_id(tx, snap.id)?,
        super::super::reminders::stored_todo_reminders(tx, snap.id)?,
        subtree,
    ))
    .map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(state)))
}

pub(crate) fn batch_update_items_in_tx(
    tx: &Transaction<'_>,
    payload: &TodoBatchUpdatePayload,
    time_zone: crate::database::calendar_time::CalendarTimeZone,
) -> Result<TodoBatchUpdateResult, String> {
    use chrono::Timelike;
    let mut updated_ids = Vec::new();
    let mut undo_snapshot = Vec::new();

    if payload.action == "restoreSnapshot" {
        for snap in &payload.snapshot {
            if get_item_by_id(tx, snap.id)?.is_some()
                && batch_undo_fingerprint(tx, snap)? != snap.expected_fingerprint
            {
                return Err("TODO_UNDO_CONFLICT: 待办已变化，无法撤销".into());
            }
        }
        for snap in &payload.snapshot {
            if get_item_by_id(tx, snap.id)?.is_none() {
                continue;
            }
            if snap.action == "moveGroup" {
                if !is_writable_group(tx, snap.group_id)? {
                    return Err("TODO_GROUP_NOT_WRITABLE: 原项目不可写".into());
                }
                if let Some(parent) = snap.parent_id {
                    let valid: bool = tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM todo_item WHERE id=?1 AND group_id=?2)",
                            params![parent, snap.group_id],
                            |row| row.get(0),
                        )
                        .map_err(|e| e.to_string())?;
                    if !valid {
                        return Err("TODO_PARENT_CHANGED: 原父任务已变化，无法撤销移动".into());
                    }
                }
                move_and_reorder_in_tx(
                    tx,
                    &MoveAndReorderPayload {
                        id: snap.id,
                        to_group_id: snap.group_id,
                        to_parent_id: snap.parent_id,
                        before_id: None,
                        after_id: None,
                    },
                )?;
                tx.execute(
                    "UPDATE todo_item SET sort_index=?1 WHERE id=?2",
                    params![snap.sort_index, snap.id],
                )
                .map_err(|e| e.to_string())?;
            } else if snap.action == "complete" {
                tx.execute(
                    "UPDATE todo_item SET is_completed=?1, completed_at=?2, update_time=MAX(update_time+1,?3) WHERE id=?4",
                    params![snap.is_completed, snap.completed_at, now_millis(), snap.id],
                ).map_err(|error| error.to_string())?;
            } else {
                let patch = match snap.action.as_str() {
                    "reschedule" => {
                        serde_json::json!({"id":snap.id,"type":snap.r#type,"dueAt":snap.due_at})
                    }
                    "setPriority" => serde_json::json!({"id":snap.id,"priority":snap.priority}),
                    "addTags" => serde_json::json!({"id":snap.id,"tags":snap.tags}),
                    _ => return Err("TODO_BATCH_ACTION_INVALID: 无效撤销动作".into()),
                };
                update_item_in_tx(
                    tx,
                    &serde_json::from_value(patch).map_err(|e| e.to_string())?,
                    time_zone,
                )?;
                if snap.action == "reschedule" {
                    super::super::reminders::set_todo_reminders(tx, snap.id, &snap.reminders)?;
                }
            }
            updated_ids.push(snap.id);
        }
        if !updated_ids.is_empty() {
            super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
        }
        return Ok(TodoBatchUpdateResult {
            updated_ids,
            undo_snapshot,
        });
    }

    let mut seen = std::collections::HashSet::new();
    let completion_ids = if payload.action == "complete" {
        if payload.ids.len() != 1 {
            return Err("TODO_COMPLETE_INVALID: 只能完成一个目标及其子任务".into());
        }
        let current = get_item_by_id(tx, payload.ids[0])?.ok_or("TODO_NOT_FOUND: 待办不存在")?;
        if current.is_archived
            || current.is_completed
            || Some(current.update_time) != payload.expected_update_time
        {
            return Err("TODO_UNDO_CONFLICT: 待办已变化，请刷新".into());
        }
        let mut statement = tx.prepare("WITH RECURSIVE descendants(id) AS (
            SELECT id FROM todo_item WHERE id=?1 UNION SELECT t.id FROM todo_item t JOIN descendants d ON t.parent_id=d.id
        ) SELECT id FROM todo_item WHERE id IN (SELECT id FROM descendants) AND is_completed=0 AND is_archived=0 ORDER BY id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([current.id], |row| row.get::<_, i64>(0))
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    } else {
        payload.ids.clone()
    };
    let selected: std::collections::HashSet<i64> = completion_ids.iter().copied().collect();
    let mut unique_ids = Vec::new();
    for id in completion_ids.iter().copied().filter(|id| seen.insert(*id)) {
        if payload.action == "moveGroup" {
            let mut stmt = tx.prepare("WITH RECURSIVE ancestors(id) AS (
              SELECT parent_id FROM todo_item WHERE id=?1 AND parent_id IS NOT NULL
              UNION SELECT t.parent_id FROM todo_item t JOIN ancestors a ON t.id=a.id WHERE t.parent_id IS NOT NULL
            ) SELECT id FROM ancestors").map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([id], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            if rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
                .iter()
                .any(|parent| selected.contains(parent))
            {
                continue;
            }
        }
        unique_ids.push(id);
    }

    if payload.action == "delete" {
        for id in unique_ids {
            if get_item_by_id(tx, id)?.is_none() {
                continue;
            }
            let mut todo_ids = Vec::new();
            let mut content_ids = std::collections::HashSet::new();
            {
                let mut stmt = tx
                    .prepare(
                        "WITH RECURSIVE descendants(id) AS (
                          SELECT id FROM todo_item WHERE id = ?1
                          UNION
                          SELECT ti.id FROM todo_item ti JOIN descendants d ON ti.parent_id = d.id
                        )
                        SELECT id, description_content_id FROM todo_item WHERE id IN (SELECT id FROM descendants)",
                    )
                    .map_err(|e| format_db_error("TODO_BATCH_UPDATE_FAILED", "prepare delete", e))?;
                let rows = stmt
                    .query_map(params![id], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
                    })
                    .map_err(|e| format_db_error("TODO_BATCH_UPDATE_FAILED", "query delete", e))?;
                for row in rows {
                    let (tid, cid) = row.map_err(|e| {
                        format_db_error("TODO_BATCH_UPDATE_FAILED", "parse delete row", e)
                    })?;
                    todo_ids.push(tid);
                    if let Some(c) = cid {
                        content_ids.insert(c);
                    }
                }
            }
            for tid in &todo_ids {
                cleanup_todo_dependencies_in_tx(tx, *tid)?;
            }
            tx.execute(
                "WITH RECURSIVE descendants(id) AS (
                  SELECT id FROM todo_item WHERE id = ?1
                  UNION
                  SELECT ti.id FROM todo_item ti JOIN descendants d ON ti.parent_id = d.id
                )
                DELETE FROM todo_item WHERE id IN (SELECT id FROM descendants)",
                params![id],
            )
            .map_err(|e| format_db_error("TODO_BATCH_UPDATE_FAILED", "delete todo", e))?;
            for cid in content_ids {
                release_content_reference(tx, cid)?;
            }
            updated_ids.push(id);
        }
        super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
        return Ok(TodoBatchUpdateResult {
            updated_ids,
            undo_snapshot,
        });
    }

    for id in unique_ids {
        let Some(current) = get_item_by_id(tx, id)? else {
            continue;
        };
        if payload.action == "reschedule" && current.r#type == "recurring" {
            continue;
        }
        undo_snapshot.push(TodoBatchUndoSnapshotItem {
            id: current.id,
            action: payload.action.clone(),
            expected_fingerprint: String::new(),
            due_at: current.due_at,
            r#type: current.r#type.clone(),
            priority: current.priority.clone(),
            group_id: current.group_id,
            tags: current.tags.clone(),
            parent_id: current.parent_id,
            sort_index: current.sort_index,
            reminders: super::super::reminders::stored_todo_reminders(tx, current.id)?,
            is_completed: current.is_completed,
            completed_at: current.completed_at,
        });

        match payload.action.as_str() {
            "complete" => {
                let now = now_millis().max(current.update_time + 1);
                tx.execute("UPDATE todo_item SET is_completed=1, completed_at=?1, update_time=?1 WHERE id=?2", params![now, id])
                    .map_err(|error| error.to_string())?;
                updated_ids.push(id);
            }
            "reschedule" => {
                let mut next_due = payload.due_at;
                if let (Some(target), true, Some(orig_ms)) =
                    (next_due, payload.preserve_time, current.due_at)
                {
                    if let (Some(orig_dt), Some(target_dt)) = (
                        chrono::DateTime::from_timestamp_millis(orig_ms)
                            .map(|dt| dt.with_timezone(&time_zone.0)),
                        chrono::DateTime::from_timestamp_millis(target)
                            .map(|dt| dt.with_timezone(&time_zone.0)),
                    ) {
                        if time_zone.start_of_day(orig_ms) != orig_ms {
                            if let Some(shifted) = target_dt
                                .with_hour(orig_dt.hour())
                                .and_then(|d| d.with_minute(orig_dt.minute()))
                                .and_then(|d| d.with_second(0))
                                .and_then(|d| d.with_nanosecond(0))
                            {
                                next_due = Some(shifted.timestamp_millis());
                            }
                        }
                    }
                }
                let next_type = if next_due.is_some() {
                    "deadline"
                } else {
                    "normal"
                };
                update_item_in_tx(
                    tx,
                    &UpdateTodoItemPayload {
                        id,
                        title: None,
                        item_type: Some(next_type.to_string()),
                        description_content_id: None,
                        start_at: None,
                        due_at: Some(next_due),
                        remind_before: None,
                        priority: None,
                        tags: None,
                    },
                    time_zone,
                )?;
                updated_ids.push(id);
            }
            "setPriority" => {
                let prio = payload
                    .priority
                    .as_deref()
                    .ok_or_else(|| "TODO_PRIORITY_REQUIRED: 缺少优先级".to_string())?;
                update_item_in_tx(
                    tx,
                    &UpdateTodoItemPayload {
                        id,
                        title: None,
                        item_type: None,
                        description_content_id: None,
                        start_at: None,
                        due_at: None,
                        remind_before: None,
                        priority: Some(prio.to_string()),
                        tags: None,
                    },
                    time_zone,
                )?;
                updated_ids.push(id);
            }
            "addTags" => {
                let mut merged = current.tags.clone();
                if let Some(add) = &payload.tags {
                    merged.extend(add.iter().cloned());
                }
                update_item_in_tx(
                    tx,
                    &UpdateTodoItemPayload {
                        id,
                        title: None,
                        item_type: None,
                        description_content_id: None,
                        start_at: None,
                        due_at: None,
                        remind_before: None,
                        priority: None,
                        tags: Some(merged),
                    },
                    time_zone,
                )?;
                updated_ids.push(id);
            }
            "moveGroup" => {
                let gid = payload
                    .group_id
                    .ok_or_else(|| "TODO_GROUP_REQUIRED: 缺少目标项目".to_string())?;
                if current.group_id != gid {
                    move_and_reorder_in_tx(
                        tx,
                        &MoveAndReorderPayload {
                            id,
                            to_group_id: gid,
                            to_parent_id: None,
                            before_id: None,
                            after_id: None,
                        },
                    )?;
                }
                updated_ids.push(id);
            }
            _ => {
                return Err(format!("TODO_BATCH_ACTION_INVALID: {}", payload.action));
            }
        }
    }

    for snap in &mut undo_snapshot {
        snap.expected_fingerprint = batch_undo_fingerprint(tx, snap)?;
    }
    super::super::common::write_operation(tx, "todo", "update", 0, now_millis())?;
    Ok(TodoBatchUpdateResult {
        updated_ids,
        undo_snapshot,
    })
}

#[cfg(test)]
mod batch_tests {
    use super::*;

    #[test]
    fn completion_undo_preserves_precompleted_children_and_rejects_later_changes() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'工作',1,1);
            INSERT INTO todo_item(id,group_id,parent_id,title,is_completed,completed_at,create_time,update_time)
            VALUES(1,1,NULL,'父任务',0,NULL,1,1),(2,1,1,'原已完成',1,2,1,1),(3,1,1,'未完成',0,NULL,1,1);").unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let complete: TodoBatchUpdatePayload = serde_json::from_value(
            serde_json::json!({"action":"complete","ids":[1],"expectedUpdateTime":1}),
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        let result = batch_update_items_in_tx(&tx, &complete, zone).unwrap();
        assert_eq!(result.updated_ids, vec![1, 3]);
        tx.commit().unwrap();
        let undo: TodoBatchUpdatePayload = serde_json::from_value(
            serde_json::json!({"action":"restoreSnapshot","snapshot":result.undo_snapshot}),
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        batch_update_items_in_tx(&tx, &undo, zone).unwrap();
        tx.commit().unwrap();
        assert!(!get_item_by_id(&db, 1).unwrap().unwrap().is_completed);
        assert!(get_item_by_id(&db, 2).unwrap().unwrap().is_completed);
        assert_eq!(
            get_item_by_id(&db, 2).unwrap().unwrap().completed_at,
            Some(2)
        );
        assert!(!get_item_by_id(&db, 3).unwrap().unwrap().is_completed);
        let complete: TodoBatchUpdatePayload = serde_json::from_value(serde_json::json!({"action":"complete","ids":[1],"expectedUpdateTime":get_item_by_id(&db,1).unwrap().unwrap().update_time})).unwrap();
        let tx = db.transaction().unwrap();
        let result = batch_update_items_in_tx(&tx, &complete, zone).unwrap();
        tx.commit().unwrap();
        db.execute(
            "UPDATE todo_item SET is_archived=1,update_time=update_time+1 WHERE id=3",
            [],
        )
        .unwrap();
        let undo: TodoBatchUpdatePayload = serde_json::from_value(
            serde_json::json!({"action":"restoreSnapshot","snapshot":result.undo_snapshot}),
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        assert!(batch_update_items_in_tx(&tx, &undo, zone)
            .err()
            .unwrap()
            .starts_with("TODO_UNDO_CONFLICT:"));
        drop(tx);
        assert!(get_item_by_id(&db, 1).unwrap().unwrap().is_completed);
    }

    #[test]
    fn undo_move_restores_child_parent_order_and_reminders() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO todo_group(id,title,sort_index,is_archived,is_system,create_time,update_time) VALUES(1,'原项目',0,0,0,1,1),(2,'目标',1024,0,0,1,1);").unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let tx = db.transaction().unwrap();
        let parent = create_item_with_payload(
            &tx,
            &serde_json::from_value(
                serde_json::json!({"groupId":1,"title":"父任务","descriptionCount":0}),
            )
            .unwrap(),
            zone,
        )
        .unwrap();
        let child = create_item_with_payload(&tx,&serde_json::from_value(serde_json::json!({"groupId":1,"parentId":parent.id,"title":"子任务","descriptionCount":0,"dueAt":1780272000000_i64})).unwrap(),zone).unwrap();
        crate::database::reminders::set_todo_reminders(&tx, child.id, &[0, 60_000]).unwrap();
        let moved = batch_update_items_in_tx(
            &tx,
            &serde_json::from_value(
                serde_json::json!({"action":"moveGroup","ids":[child.id],"groupId":2}),
            )
            .unwrap(),
            zone,
        )
        .unwrap();
        let restore: TodoBatchUpdatePayload = serde_json::from_value(
            serde_json::json!({"action":"restoreSnapshot","snapshot":moved.undo_snapshot}),
        )
        .unwrap();
        batch_update_items_in_tx(&tx, &restore, zone).unwrap();
        let restored = get_item_by_id(&tx, child.id).unwrap().unwrap();
        assert_eq!(
            (restored.group_id, restored.parent_id, restored.sort_index),
            (1, Some(parent.id), child.sort_index)
        );
        assert_eq!(
            crate::database::reminders::stored_todo_reminders(&tx, child.id).unwrap(),
            vec![0, 60_000]
        );
        tx.commit().unwrap();
    }
    #[test]
    fn stale_batch_undo_rejects_all_actions_without_partial_restore() {
        for action in ["reschedule", "setPriority", "addTags", "moveGroup"] {
            let mut db = rusqlite::Connection::open_in_memory().unwrap();
            crate::database::migrator::ensure_main_schema(&db).unwrap();
            db.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'原',1,1),(2,'目标',1,1); INSERT INTO todo_item(id,group_id,title,type,due_at,create_time,update_time) VALUES(1,1,'甲','deadline',100000000,1,1),(2,1,'乙','deadline',100000000,1,1);").unwrap();
            let tx = db.transaction().unwrap();
            let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
            let payload = serde_json::from_value(serde_json::json!({"action":action,"ids":[1,2],"dueAt":200000000,"priority":"high","tags":["新"],"groupId":2})).unwrap();
            let result = batch_update_items_in_tx(&tx, &payload, zone).unwrap();
            super::super::super::reminders::set_todo_reminders(&tx, 2, &[0, 900000]).unwrap();
            let before = serde_json::to_value(get_item_by_id(&tx, 1).unwrap()).unwrap();
            let undo = serde_json::from_value(
                serde_json::json!({"action":"restoreSnapshot","snapshot":result.undo_snapshot}),
            )
            .unwrap();
            assert!(batch_update_items_in_tx(&tx, &undo, zone)
                .unwrap_err()
                .starts_with("TODO_UNDO_CONFLICT:"));
            assert_eq!(
                serde_json::to_value(get_item_by_id(&tx, 1).unwrap()).unwrap(),
                before
            );
            assert_eq!(
                super::super::super::reminders::stored_todo_reminders(&tx, 2).unwrap(),
                vec![0, 900000]
            );
            if action == "moveGroup" {
                let current = batch_update_items_in_tx(&tx, &payload, zone).unwrap();
                tx.execute(
                    "UPDATE todo_group SET create_time=create_time+1 WHERE id=2",
                    [],
                )
                .unwrap();
                let undo = serde_json::from_value(serde_json::json!({"action":"restoreSnapshot","snapshot":current.undo_snapshot})).unwrap();
                assert!(batch_update_items_in_tx(&tx, &undo, zone)
                    .unwrap_err()
                    .starts_with("TODO_UNDO_CONFLICT:"));
            }
        }
    }
}
