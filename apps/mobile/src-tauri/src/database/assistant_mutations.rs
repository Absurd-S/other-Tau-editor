// AI 的复合写入和撤销要在同一个数据库事务中校验身份、修改主体和提醒。
use super::calendar::calendar_types::{
    CreateCalendarEventPayload, CreateCalendarPayload, UpdateCalendarEventPayload,
};
use super::calendar_time::CalendarTimeZone;
use super::common::{self, now_millis, write_operation, DatabaseCommandContext};
use super::{calendar, note_links, plugin_task_snapshots as snapshots, reminders, todo};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AssistantChange {
    CreateTodo {
        payload: todo::CreateTodoItemPayload,
        recurrence: Option<todo::CreateTodoRecurrencePayload>,
        reminders: Option<Vec<i64>>,
    },
    UpdateTodo {
        payload: todo::UpdateTodoItemPayload,
        expected_revision: i64,
        reminders: Option<Vec<i64>>,
    },
    Complete {
        id: i64,
        expected_revision: i64,
        completed: bool,
    },
    ToggleDoc {
        id: i64,
        task_id: String,
        checked: bool,
    },
    DeleteTodo {
        id: i64,
        expected_revision: i64,
        cascade: bool,
    },
    CreateEvent {
        payload: CreateCalendarEventPayload,
        reminders: Option<Vec<i64>>,
    },
    UpdateEvent {
        payload: UpdateCalendarEventPayload,
        reminders: Option<Vec<i64>>,
    },
    DeleteEvent {
        id: i64,
        expected_revision: i64,
    },
    SaveGroup {
        id: Option<i64>,
        title: Option<String>,
        color: Option<String>,
        archived: Option<bool>,
        expected_revision: Option<i64>,
    },
    SaveCalendar {
        id: Option<i64>,
        title: Option<String>,
        color: Option<String>,
        archived: Option<bool>,
        visible: Option<bool>,
        expected_revision: Option<i64>,
    },
    DeleteCalendar {
        id: i64,
        expected_revision: String,
    },
    AttachNote {
        payload: note_links::AddNoteLinkPayload,
    },
    DetachNote {
        id: i64,
        owner_id: i64,
        content_id: i64,
    },
    Undo {
        undo: Undo,
        check_only: bool,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Undo {
    entity_id: i64,
    expected_revision: String,
    before: Previous,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Previous {
    DeleteCreatedTodo,
    RestoreTodo {
        title: String,
        kind: String,
        due_at: Option<i64>,
        priority: String,
        tags: Vec<String>,
        reminders: Vec<i64>,
    },
    RestoreCompletion {
        items: Vec<(i64, bool, Option<i64>)>,
    },
    RestoreDocTask {
        task_id: String,
        fields: Value,
    },
    DeleteCreatedEvent,
    RestoreEvent {
        event: Value,
        reminders: Vec<i64>,
    },
    DeleteCreatedGroup,
    DeleteCreatedCalendar,
    RestoreTodoGroup {
        title: String,
        color: Option<String>,
        archived: bool,
    },
    RestoreCalendar {
        title: String,
        color: String,
        archived: bool,
        visible: bool,
    },
    DetachNote,
}

fn task(tx: &Transaction<'_>, id: i64, expected: Option<i64>) -> Result<todo::TodoItem, String> {
    let item = todo::get_item_by_id(tx, id)?.ok_or("TASK_NOT_FOUND: 待办已删除")?;
    if expected.is_some_and(|rev| item.update_time != rev) {
        return Err("TASK_REVISION_CONFLICT: 待办已修改，请刷新".into());
    }
    Ok(item)
}

fn tree(tx: &Transaction<'_>, id: i64) -> Result<Vec<Value>, String> {
    let rows=snapshots::rows(tx,"todo_item","id IN (WITH RECURSIVE tree(id) AS (SELECT ?1 UNION SELECT t.id FROM todo_item t JOIN tree p ON t.parent_id=p.id) SELECT id FROM tree)",vec![id.into()])?;
    let root = rows
        .iter()
        .find(|v| v["id"] == id)
        .ok_or("TASK_NOT_FOUND: 待办已删除")?;
    if rows.iter().any(|v| v["group_id"] != root["group_id"]) {
        return Err("TODO_GROUP_CONFLICT: 子任务不在同一清单".into());
    }
    Ok(rows)
}

fn fingerprint(tx: &Transaction<'_>, id: i64, before: &Previous) -> Result<String, String> {
    let current = match before {
        Previous::RestoreCompletion { items } => {
            let rows = tree(tx, id)?;
            let members: std::collections::HashSet<i64> =
                rows.iter().filter_map(|row| row["id"].as_i64()).collect();
            if !items.iter().all(|(id, _, _)| members.contains(id)) {
                return Err("UNDO_CONFLICT: 子任务已离开原任务树".into());
            }
            json!(rows)
        }
        Previous::RestoreTodo { .. } | Previous::DeleteCreatedTodo => json!([
            task(tx, id, None)?,
            reminders::stored_todo_reminders(tx, id)?,
            snapshots::rows(tx, "todo_item", "parent_id=?1", vec![id.into()])?,
            snapshots::rows(tx, "todo_note_link", "todo_id=?1", vec![id.into()])?,
            snapshots::rows(tx, "calendar_event", "todo_item_id=?1", vec![id.into()])?,
            super::assistant_tasks::recurrence_state(tx, id)?
        ]),
        Previous::RestoreDocTask { .. } => {
            let detail = super::query::query_content_detail(tx, id)?;
            super::collaboration::assert_content_local(tx, id)?;
            json!([
                detail.create_time,
                detail.document_id,
                detail.revision,
                detail.content
            ])
        }
        Previous::DeleteCreatedEvent | Previous::RestoreEvent { .. } => {
            snapshots::capture_events(tx, &[id])?
        }
        Previous::DeleteCreatedGroup | Previous::RestoreTodoGroup { .. } => json!([
            snapshots::row(tx, "todo_group", id)?,
            snapshots::rows(tx, "todo_item", "group_id=?1", vec![id.into()])?
        ]),
        Previous::DeleteCreatedCalendar | Previous::RestoreCalendar { .. } => json!([
            snapshots::row(tx, "calendar", id)?,
            snapshots::rows(tx, "calendar_event", "calendar_id=?1", vec![id.into()])?
        ]),
        Previous::DetachNote => json!(snapshots::row(tx, "todo_note_link", id)?),
    };
    Ok(snapshots::digest(&json!([id, before, current])))
}

fn receipt(
    tx: &Transaction<'_>,
    id: i64,
    before: Previous,
    value: impl Serialize,
) -> Result<Value, String> {
    let expected_revision = fingerprint(tx, id, &before)?;
    let undo = Undo {
        entity_id: id,
        expected_revision,
        before,
    };
    Ok(json!({"value":value,"undo":undo}))
}

fn save_todo(
    tx: &Transaction<'_>,
    id: i64,
    before: Previous,
    offsets: Option<Vec<i64>>,
    previous_revision: Option<i64>,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    if let Some(offsets) = offsets {
        let item = task(tx, id, None)?;
        if !offsets.is_empty() && item.r#type != "recurring" && item.due_at.is_none() {
            return Err("INVALID_REMINDER: 设置提醒需要截止日期或重复规则".into());
        }
        let recurring = item.r#type == "recurring";
        let all_day = recurring || item.due_at.is_some_and(|due| zone.start_of_day(due) == due);
        validate_offsets(&offsets, all_day, recurring)?;
        reminders::set_todo_reminders(tx, id, &offsets)?;
    }
    if let Some(previous) = previous_revision {
        advance_revision(tx, id, previous)?;
    }
    let item = task(tx, id, None)?;
    let offsets = reminders::stored_todo_reminders(tx, id)?;
    receipt(tx, id, before, json!({"item":item,"reminders":offsets}))
}

fn validate_offsets(offsets: &[i64], all_day: bool, recurring: bool) -> Result<(), String> {
    if offsets
        .iter()
        .any(|&ms| ms < -86_399_999 || (recurring && ms > 0) || (!all_day && ms < 0))
    {
        return Err("INVALID_REMINDER: 周期提醒只支持当天时刻，定时事项只支持提前量".into());
    }
    Ok(())
}

fn save_event(
    tx: &Transaction<'_>,
    id: i64,
    before: Previous,
    offsets: Option<Vec<i64>>,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    let event = calendar::get_event_by_id_with_conn(tx, id, zone)?;
    if let Some(mut offsets) = offsets {
        validate_offsets(&offsets, event.all_day, false)?;
        offsets.sort_unstable();
        offsets.dedup();
        reminders::replace_owner(tx, "event", id, &offsets)?;
    }
    let offsets = reminders::list_owner(tx, "event", id)?;
    receipt(tx, id, before, json!({"event":event,"reminders":offsets}))
}

pub(super) fn calendar_delete_preview(tx: &Transaction<'_>, id: i64) -> Result<Value, String> {
    calendar::assert_user_calendar(tx, id)?;
    let calendar = snapshots::row(tx, "calendar", id)?.ok_or("日历不存在")?;
    let events = snapshots::rows(tx, "calendar_event", "calendar_id=?1", vec![id.into()])?;
    let revision = snapshots::digest(&json!([calendar, events]));
    Ok(json!({"title":calendar["title"],"count":events.len(),"revision":revision}))
}

fn set_calendar(
    tx: &Transaction<'_>,
    id: i64,
    title: &str,
    color: &str,
    archived: bool,
    visible: bool,
) -> Result<(), String> {
    calendar::assert_user_calendar(tx, id)?;
    tx.execute("UPDATE calendar SET title=?2,color=?3,archived=?4,visible=?5,update_time=MAX(?6,update_time+1) WHERE id=?1",params![id,title,color,archived,visible,now_millis()]).map_err(|e|e.to_string())?;
    write_operation(tx, "calendar", "update", id, now_millis())?;
    Ok(())
}

fn restore(
    tx: &Transaction<'_>,
    undo: Undo,
    check_only: bool,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    let id = undo.entity_id;
    if fingerprint(tx, id, &undo.before).as_ref() != Ok(&undo.expected_revision) {
        return Err("UNDO_CONFLICT: 原对象或关联数据已变化，不能覆盖".into());
    }
    if check_only {
        return Ok(Value::Null);
    }
    match undo.before {
        Previous::DeleteCreatedTodo => {
            todo::delete_single_in(tx, id)?;
        }
        Previous::RestoreTodo {
            title,
            kind,
            due_at,
            priority,
            tags,
            reminders: offsets,
        } => {
            let current = task(tx, id, None)?;
            let payload = todo::UpdateTodoItemPayload {
                id,
                title: Some(title),
                item_type: Some(kind),
                description_content_id: None,
                start_at: None,
                due_at: Some(due_at),
                remind_before: None,
                priority: Some(priority),
                tags: Some(tags),
            };
            todo::update_item_in_tx(tx, &payload, zone)?;
            reminders::set_todo_reminders(tx, id, &offsets)?;
            advance_revision(tx, id, current.update_time)?;
        }
        Previous::RestoreCompletion { items } => {
            for (item, checked, at) in items {
                tx.execute("UPDATE todo_item SET is_completed=?1,completed_at=?2,update_time=MAX(update_time+1,?3) WHERE id=?4",params![checked,at,now_millis(),item]).map_err(|e|e.to_string())?;
            }
        }
        Previous::RestoreDocTask { task_id, fields } => {
            note_links::toggle_document_task(tx, id, &task_id, false, Some(&fields))?;
        }
        Previous::DeleteCreatedEvent => calendar::delete_event_in_tx(tx, id, None)?,
        Previous::RestoreEvent {
            event,
            reminders: offsets,
        } => {
            calendar::assert_user_calendar(
                tx,
                event["calendar_id"].as_i64().ok_or("日历身份缺失")?,
            )?;
            // 保存原始 UTC 和时区列，跨时区撤销不从显示时间重新推算。
            tx.execute("UPDATE calendar_event SET title=?2,calendar_id=?3,color=?4,start_date=?5,end_date=?6,start_time=?7,end_time=?8,all_day=?9,location=?10,start_utc_ms=?11,end_utc_ms=?12,start_time_zone=?13,end_time_zone=?14,update_time=MAX(update_time+1,?15) WHERE id=?1",
                params![id,event["title"].as_str(),event["calendar_id"].as_i64(),event["color"].as_str(),event["start_date"].as_i64(),event["end_date"].as_i64(),event["start_time"].as_i64(),event["end_time"].as_i64(),event["all_day"].as_i64(),event["location"].as_str(),event["start_utc_ms"].as_i64(),event["end_utc_ms"].as_i64(),event["start_time_zone"].as_str(),event["end_time_zone"].as_str(),now_millis()]).map_err(|e|e.to_string())?;
            reminders::replace_owner(tx, "event", id, &offsets)?;
            write_operation(tx, "calendar_event", "update", id, now_millis())?;
        }
        Previous::DeleteCreatedGroup => {
            if todo::delete_group_in(tx, id)? != 0 {
                return Err("UNDO_CONFLICT: 清单已包含待办".into());
            }
        }
        Previous::DeleteCreatedCalendar => {
            if calendar_delete_preview(tx, id)?["count"] != 0 {
                return Err("UNDO_CONFLICT: 日历已包含日程".into());
            }
            calendar::delete_calendar_in_tx(tx, id)?;
        }
        Previous::RestoreTodoGroup {
            title,
            color,
            archived,
        } => {
            if !todo::get_group_directory(tx, id)?.is_some_and(|g| g.editable) {
                return Err("清单不可写".into());
            }
            let clear = color.is_none();
            todo::update_group_in(
                tx,
                todo::UpdateTodoGroupPayload {
                    id,
                    title: Some(title),
                    color,
                    sort_index: None,
                    is_archived: Some(archived),
                },
                clear,
            )?;
        }
        Previous::RestoreCalendar {
            title,
            color,
            archived,
            visible,
        } => set_calendar(tx, id, &title, &color, archived, visible)?,
        Previous::DetachNote => {
            note_links::remove_link_in_tx(tx, "todo_note_link", "todo_id", "todo", id)?;
        }
    }
    Ok(Value::Null)
}

fn advance_revision(tx: &Transaction<'_>, id: i64, previous: i64) -> Result<(), String> {
    tx.execute(
        "UPDATE todo_item SET update_time=MAX(update_time,?2) WHERE id=?1",
        params![id, previous.saturating_add(1)],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn change_in_tx(
    tx: &Transaction<'_>,
    change: AssistantChange,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    use AssistantChange::*;
    match change {
        CreateTodo {
            payload,
            recurrence,
            reminders,
        } => {
            if !todo::is_writable_group(tx, payload.group_id)? {
                return Err("TODO_GROUP_INVALID: 目标清单不可写".into());
            }
            let id = todo::create_item_with_payload(tx, &payload, zone)?.id;
            if let Some(mut rule) = recurrence {
                rule.todo_item_id = id;
                todo::create_recurrence_in_tx(tx, rule, zone)?;
            }
            save_todo(tx, id, Previous::DeleteCreatedTodo, reminders, None, zone)
        }
        UpdateTodo {
            payload,
            expected_revision,
            reminders: offsets,
        } => {
            let id = payload.id;
            if payload.description_content_id.is_some()
                || payload.start_at.is_some()
                || payload.remind_before.is_some()
            {
                return Err("INVALID_ARGUMENT: 仅支持修改待办基础字段及提醒列表".into());
            }
            let prior = task(tx, id, Some(expected_revision))?;
            let before = Previous::RestoreTodo {
                title: prior.title,
                kind: prior.r#type,
                due_at: prior.due_at,
                priority: prior.priority,
                tags: prior.tags,
                reminders: reminders::stored_todo_reminders(tx, id)?,
            };
            todo::update_item_in_tx(tx, &payload, zone)?;
            save_todo(tx, id, before, offsets, Some(expected_revision), zone)
        }
        Complete {
            id,
            expected_revision,
            completed,
        } => {
            let root = task(tx, id, Some(expected_revision))?;
            if root.recurrence.is_some() {
                return Err("OCCURRENCE_REQUIRED: 周期待办需要指定实例".into());
            }
            let mut items = Vec::new();
            for row in tree(tx, id)? {
                let child = row["id"].as_i64().ok_or("待办身份缺失")?;
                let checked = row["is_completed"] == 1;
                if checked == completed {
                    continue;
                }
                items.push((child, checked, row["completed_at"].as_i64()));
                let now = now_millis();
                tx.execute("UPDATE todo_item SET is_completed=?2,completed_at=?3,update_time=MAX(update_time+1,?4) WHERE id=?1",params![child,completed,completed.then_some(now),now]).map_err(|e|e.to_string())?;
            }
            receipt(
                tx,
                id,
                Previous::RestoreCompletion { items },
                task(tx, id, None)?,
            )
        }
        ToggleDoc {
            id,
            task_id,
            checked,
        } => {
            let fields = note_links::toggle_document_task(tx, id, &task_id, checked, None)?;
            receipt(
                tx,
                id,
                Previous::RestoreDocTask { task_id, fields },
                checked,
            )
        }
        DeleteTodo {
            id,
            expected_revision,
            cascade,
        } => {
            task(tx, id, Some(expected_revision))?;
            if tree(tx, id)?.len() > 1 && !cascade {
                return Err("TASK_HAS_CHILDREN: 需明确级联删除".into());
            }
            todo::delete_tree_in(tx, id)?;
            Ok(Value::Null)
        }
        CreateEvent { payload, reminders } => {
            calendar::assert_user_calendar(tx, payload.calendar_id)?;
            calendar::insert_event_in_tx(tx, &payload, zone)?;
            let id = tx.last_insert_rowid();
            write_operation(tx, "calendar_event", "insert", id, now_millis())?;
            save_event(tx, id, Previous::DeleteCreatedEvent, reminders, zone)
        }
        UpdateEvent {
            payload,
            reminders: offsets,
        } => {
            let id = payload.id;
            let event = snapshots::row(tx, "calendar_event", id)?.ok_or("日程不存在")?;
            if payload.expected_update_time.is_none()
                || payload.recurrence.is_some()
                || payload.detail_content.is_some()
                || payload
                    .detail_content_id
                    .is_some_and(|id| id != event["detail_content_id"].as_i64().unwrap_or(0))
            {
                return Err("INVALID_ARGUMENT: 修改日程须保留修订、正文和重复规则".into());
            }
            let before = Previous::RestoreEvent {
                event,
                reminders: reminders::list_owner(tx, "event", id)?,
            };
            calendar::update_event_in_tx(tx, &payload, zone)?;
            save_event(tx, id, before, offsets, zone)
        }
        DeleteEvent {
            id,
            expected_revision,
        } => {
            calendar::delete_event_in_tx(tx, id, Some(expected_revision))?;
            Ok(Value::Null)
        }
        SaveGroup {
            id,
            title,
            color,
            archived,
            expected_revision,
        } => {
            let (group, before) = if let Some(id) = id {
                let old = snapshots::row(tx, "todo_group", id)?.ok_or("清单不存在")?;
                if old["is_system"] != 0 || old["update_time"].as_i64() != expected_revision {
                    return Err("TODO_GROUP_CONFLICT: 清单不可写或已改变".into());
                }
                let before = Previous::RestoreTodoGroup {
                    title: old["title"].as_str().ok_or("清单名称缺失")?.to_owned(),
                    color: old["color"].as_str().map(str::to_owned),
                    archived: old["is_archived"] == 1,
                };
                let group = todo::update_group_in(
                    tx,
                    todo::UpdateTodoGroupPayload {
                        id,
                        title,
                        color,
                        sort_index: None,
                        is_archived: archived,
                    },
                    false,
                )?;
                (group, before)
            } else {
                let group = todo::create_group_in(
                    tx,
                    todo::CreateTodoGroupPayload {
                        title: title.ok_or("清单名称缺失")?,
                        color,
                        is_system: None,
                        system_type: None,
                    },
                )?;
                (group, Previous::DeleteCreatedGroup)
            };
            receipt(tx, group.id, before, group)
        }
        SaveCalendar {
            id,
            title,
            color,
            archived,
            visible,
            expected_revision,
        } => {
            let (id, before) = if let Some(id) = id {
                let old = calendar::query_calendar_by_id(tx, id)?.ok_or("日历不存在")?;
                if Some(old.update_time) != expected_revision {
                    return Err("日历已修改".into());
                }
                set_calendar(
                    tx,
                    id,
                    title.as_deref().unwrap_or(&old.title),
                    color.as_deref().unwrap_or(&old.color),
                    archived.unwrap_or(old.archived),
                    visible.unwrap_or(old.visible),
                )?;
                (
                    id,
                    Previous::RestoreCalendar {
                        title: old.title,
                        color: old.color,
                        archived: old.archived,
                        visible: old.visible,
                    },
                )
            } else {
                let title = title.ok_or("日历名称缺失")?;
                let color = color.unwrap_or_else(|| "blue".into());
                let id = calendar::create_calendar_in(
                    tx,
                    CreateCalendarPayload {
                        title: title.clone(),
                        color: Some(color.clone()),
                        archived: None,
                        visible,
                        pinned: None,
                        group_id: None,
                        order_index: None,
                    },
                )?;
                (id, Previous::DeleteCreatedCalendar)
            };
            receipt(
                tx,
                id,
                before,
                calendar::query_calendar_by_id(tx, id)?.ok_or("日历不存在")?,
            )
        }
        DeleteCalendar {
            id,
            expected_revision,
        } => {
            if calendar_delete_preview(tx, id)?["revision"] != expected_revision {
                return Err("日历已修改".into());
            }
            calendar::delete_calendar_in_tx(tx, id)?;
            Ok(Value::Null)
        }
        AttachNote { payload } => {
            let link =
                note_links::add_link_in_tx(tx, "todo_note_link", "todo_id", "todo", payload)?;
            receipt(tx, link.id, Previous::DetachNote, link)
        }
        DetachNote {
            id,
            owner_id,
            content_id,
        } => {
            let link = snapshots::row(tx, "todo_note_link", id)?.ok_or("关联已删除")?;
            if link["todo_id"] != owner_id || link["content_id"] != content_id {
                return Err("关联已改变".into());
            }
            note_links::remove_link_in_tx(tx, "todo_note_link", "todo_id", "todo", id)?;
            Ok(Value::Null)
        }
        Undo { undo, check_only } => restore(tx, undo, check_only, zone),
    }
}

#[tauri::command]
pub fn todo_assistant_change(
    app: AppHandle,
    context: DatabaseCommandContext,
    change: AssistantChange,
    time_zone: CalendarTimeZone,
) -> Result<Value, String> {
    let mut conn = common::open_scoped_database(&app, Some(&context))?;
    let check_only = matches!(
        change,
        AssistantChange::Undo {
            check_only: true,
            ..
        }
    );
    let todo_write = matches!(
        change,
        AssistantChange::CreateTodo { .. }
            | AssistantChange::Complete { .. }
            | AssistantChange::SaveGroup { .. }
            | AssistantChange::Undo { .. }
    );
    let tx = conn
        .transaction_with_behavior(if check_only {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        })
        .map_err(|e| e.to_string())?;
    let result = change_in_tx(&tx, change, time_zone)?;
    if check_only {
        return Ok(result);
    }
    if todo_write {
        write_operation(&tx, "todo", "update", 0, now_millis())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    common::trigger_reconcile(&app);
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'工作',1,1),(2,'家庭',1,1);").unwrap();
        db
    }

    fn apply(db: &mut Connection, input: Value) -> Result<Value, String> {
        let change = serde_json::from_value(input).unwrap();
        let tx = db.transaction().unwrap();
        let result = change_in_tx(&tx, change, CalendarTimeZone(chrono_tz::UTC))?;
        tx.commit().unwrap();
        Ok(result)
    }

    fn undo(db: &mut Connection, receipt: &Value, check_only: bool) -> Result<Value, String> {
        apply(
            db,
            json!({"action":"undo","undo":receipt["undo"],"checkOnly":check_only}),
        )
    }

    #[test]
    fn failed_reminder_write_rolls_back_the_new_task_rule_and_calendar() {
        let mut db = database();
        db.execute_batch("CREATE TRIGGER fail_extra_reminder BEFORE INSERT ON item_reminder BEGIN SELECT RAISE(ABORT,'late reminder failure'); END;").unwrap();
        let create = json!({
            "action":"createTodo","payload":{"groupId":1,"title":"晨读","descriptionCount":0},
            "recurrence":{"todoItemId":0,"type":"daily","startDate":now_millis()},
            "reminders":[-600000,0]
        });
        let error = apply(&mut db, create.clone()).unwrap_err();
        assert!(error.contains("late reminder failure"), "{error}");
        let partial:bool=db.query_row(
            "SELECT EXISTS(SELECT 1 FROM todo_item UNION ALL SELECT 1 FROM todo_recurrence UNION ALL SELECT 1 FROM todo_recurrence_history UNION ALL SELECT 1 FROM calendar_event UNION ALL SELECT 1 FROM todo_calendar_mapping)",[],|r|r.get(0)
        ).unwrap();
        assert!(!partial);
        db.execute_batch("DROP TRIGGER fail_extra_reminder")
            .unwrap();
        let created = apply(&mut db, create).unwrap();
        let item = &created["value"]["item"];
        assert_eq!(item["recurrence"]["todoItemId"], item["id"]);
        assert_eq!(created["value"]["reminders"], json!([-600000, 0]));
        undo(&mut db, &created, false).unwrap();
        assert!(todo::get_item_by_id(&db, item["id"].as_i64().unwrap())
            .unwrap()
            .is_none());
    }

    #[test]
    fn undo_restores_the_deadline_priority_tags_and_reminders_and_rejects_later_edits() {
        let mut db = database();
        let original=apply(&mut db,json!({
            "action":"createTodo","payload":{"groupId":1,"title":"旧标题","descriptionCount":0,
              "dueAt":1735689600000_i64,"priority":"high","tags":["客户","紧急"]},"reminders":[-900000,0]
        })).unwrap();
        let initial = &original["value"]["item"];
        let id = initial["id"].as_i64().unwrap();
        let update = |revision: i64| {
            json!({"action":"updateTodo","expectedRevision":revision,
            "payload":{"id":id,"title":"新标题","dueAt":null,"priority":"low","tags":[]},"reminders":[]})
        };
        let changed = apply(&mut db, update(initial["updateTime"].as_i64().unwrap())).unwrap();
        assert!(reminders::stored_todo_reminders(&db, id)
            .unwrap()
            .is_empty());
        undo(&mut db, &changed, true).unwrap();
        assert_eq!(
            todo::get_item_by_id(&db, id).unwrap().unwrap().title,
            "新标题"
        );
        undo(&mut db, &changed, false).unwrap();
        let restored = todo::get_item_by_id(&db, id).unwrap().unwrap();
        assert_eq!(restored.title, "旧标题");
        assert_eq!(restored.r#type, "deadline");
        assert_eq!(restored.due_at, Some(1735689600000));
        assert_eq!(restored.priority, "high");
        assert_eq!(restored.tags, vec!["客户", "紧急"]);
        assert_eq!(
            reminders::stored_todo_reminders(&db, id).unwrap(),
            vec![-900000, 0]
        );
        let next = apply(&mut db, update(restored.update_time)).unwrap();
        db.execute(
            "UPDATE todo_item SET title='后续修改', update_time=update_time+1 WHERE id=?1",
            [id],
        )
        .unwrap();
        assert!(undo(&mut db, &next, false)
            .unwrap_err()
            .starts_with("UNDO_CONFLICT"));
        assert_eq!(
            todo::get_item_by_id(&db, id).unwrap().unwrap().title,
            "后续修改"
        );
    }

    #[test]
    fn undo_moving_a_timed_event_to_an_all_day_calendar_restores_zone_and_reminders() {
        let mut db = database();
        db.execute_batch("INSERT INTO calendar(id,title,color,create_time,update_time) VALUES(1,'个人','blue',1,1),(2,'工作','red',1,1);
            INSERT INTO calendar_event(id,calendar_id,title,location,color,start_date,end_date,start_time,end_time,all_day,
                start_utc_ms,end_utc_ms,start_time_zone,end_time_zone,create_time,update_time)
            VALUES(1,1,'原会议','杭州','blue',0,NULL,600,660,0,7200000,10800000,'Asia/Shanghai','Asia/Shanghai',1,1);
            INSERT INTO item_reminder(owner_type,owner_id,offset_ms) VALUES('event',1,-3600000),('event',1,0);").unwrap();
        let entry = |db: &Connection| {
            db.query_row(
            "SELECT json_array(calendar_id,title,location,color,start_date,end_date,start_time,end_time,all_day,
               start_utc_ms,end_utc_ms,start_time_zone,end_time_zone) FROM calendar_event WHERE id=1",
            [],|r|r.get::<_,String>(0)
        ).unwrap()
        };
        let original = entry(&db);
        let changed=apply(&mut db,json!({
            "action":"updateEvent","reminders":[-900000],
            "payload":{"id":1,"expectedUpdateTime":1,"calendarId":2,"title":"新会议","location":null,"color":"red",
                "startDate":86400000,"allDay":true}
        })).unwrap();
        assert_ne!(entry(&db), original);
        assert_eq!(
            reminders::list_owner(&db, "event", 1).unwrap(),
            vec![-900000]
        );
        undo(&mut db, &changed, false).unwrap();
        assert_eq!(entry(&db), original);
        assert_eq!(
            reminders::list_owner(&db, "event", 1).unwrap(),
            vec![-3600000, 0]
        );
    }

    #[test]
    fn undo_preserves_each_descendants_original_completion_and_detects_new_children() {
        let mut db = database();
        db.execute_batch("INSERT INTO todo_item(id,group_id,parent_id,title,is_completed,completed_at,create_time,update_time)
            VALUES(1,1,NULL,'父',1,222,1,1),(2,1,1,'子',0,NULL,1,1),(3,1,2,'孙',1,333,1,1);").unwrap();
        let clear = |revision: i64| json!({"action":"complete","id":1,"expectedRevision":revision,"completed":false});
        let changed = apply(&mut db, clear(1)).unwrap();
        let status = |db: &Connection, id: i64| {
            let item = todo::get_item_by_id(db, id).unwrap().unwrap();
            (item.is_completed, item.completed_at)
        };
        assert_eq!(status(&db, 3), (false, None));
        undo(&mut db, &changed, false).unwrap();
        assert_eq!(status(&db, 1), (true, Some(222)));
        assert_eq!(status(&db, 2), (false, None));
        assert_eq!(status(&db, 3), (true, Some(333)));
        let revision = todo::get_item_by_id(&db, 1).unwrap().unwrap().update_time;
        let next = apply(&mut db, clear(revision)).unwrap();
        db.execute("INSERT INTO todo_item(id,group_id,parent_id,title,create_time,update_time) VALUES(4,1,1,'新增子项',1,1)",[]).unwrap();
        assert!(undo(&mut db, &next, true)
            .unwrap_err()
            .starts_with("UNDO_CONFLICT"));
    }

    #[test]
    fn document_task_undo_preserves_absent_fields_and_the_original_completion_timestamp() {
        let mut db = database();
        let nodes = json!([{"type":"check-list","children":[
           {"type":"check-list-item","taskId":"pending","children":[{"type":"formatted","text":"未完成"}]},
           {"type":"check-list-item","taskId":"done","checked":true,"taskCompletedAt":123,
           "children":[{"type":"formatted","text":"已完成"}]}]}]);
        db.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,1,?1,0,1)",[nodes.to_string()]).unwrap();
        db.execute(
            "INSERT INTO cards(id,create_time,update_time,tags,content_id) VALUES(1,1,1,'[]',1)",
            [],
        )
        .unwrap();
        let read = |db: &Connection| {
            crate::database::query::query_content_detail(db, 1)
                .unwrap()
                .content
        };
        for (index, id, checked) in [(0usize, "pending", true), (1usize, "done", false)] {
            let result = apply(
                &mut db,
                json!({"action":"toggleDoc","id":1,"taskId":id,"checked":checked}),
            )
            .unwrap();
            assert_eq!(read(&db)[0]["children"][index]["checked"], checked);
            undo(&mut db, &result, false).unwrap();
            let restored = read(&db);
            for field in ["checked", "taskCompletedAt"] {
                assert_eq!(
                    restored[0]["children"][index].get(field),
                    nodes[0]["children"][index].get(field)
                );
            }
        }
    }

    #[test]
    fn undo_directory_creation_removes_only_an_unchanged_empty_directory() {
        let mut db = database();
        for (action, table) in [("saveGroup", "todo_group"), ("saveCalendar", "calendar")] {
            let receipt = apply(&mut db, json!({"action":action,"title":"临时目录"})).unwrap();
            let id = receipt["value"]["id"].as_i64().unwrap();
            undo(&mut db, &receipt, false).unwrap();
            assert!(snapshots::row(&db, table, id).unwrap().is_none());
        }
        let receipt = apply(&mut db, json!({"action":"saveGroup","title":"临时目录"})).unwrap();
        let id = receipt["value"]["id"].as_i64().unwrap();
        apply(&mut db,json!({"action":"createTodo","payload":{"groupId":id,"title":"后加事项","descriptionCount":0}})).unwrap();
        assert!(undo(&mut db, &receipt, false)
            .unwrap_err()
            .starts_with("UNDO_CONFLICT"));
        assert!(snapshots::row(&db, "todo_group", id).unwrap().is_some());
    }

    #[test]
    fn group_preview_tracks_members_and_cross_group_children_block_deletion() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        let empty = todo::group_delete_preview(&tx, 1).unwrap();
        tx.execute_batch(
            "INSERT INTO todo_item(id,group_id,parent_id,title,create_time,update_time)
            VALUES(1,1,NULL,'父',1,1),(2,1,1,'子',1,1);",
        )
        .unwrap();
        let preview = todo::group_delete_preview(&tx, 1).unwrap();
        assert_ne!(preview["revision"], empty["revision"]);
        assert_eq!(preview["count"], 2);
        tx.execute("UPDATE todo_item SET group_id=2 WHERE id=2", [])
            .unwrap();
        assert!(todo::group_delete_preview(&tx, 1)
            .unwrap_err()
            .starts_with("TODO_GROUP_CONFLICT"));
        assert!(todo::delete_group_in(&tx, 1)
            .unwrap_err()
            .starts_with("TODO_GROUP_CONFLICT"));
        assert_eq!(task(&tx, 1, None).unwrap().group_id, 1);
        assert_eq!(task(&tx, 2, None).unwrap().group_id, 2);
    }
}
