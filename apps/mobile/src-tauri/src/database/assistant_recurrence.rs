use super::*;
use crate::database::{
    calendar_time::CalendarTimeZone, common, plugin_task_dates as dates,
    plugin_task_recurrence as recurrence, plugin_tasks, reminders,
    todo::CreateTodoRecurrencePayload, todo_calendar_sync,
};
use rusqlite::OptionalExtension;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAssistantRecurrencePayload {
    todo_id: i64,
    expected_revision: i64,
    effective_date: String,
    #[serde(deserialize_with = "common::present")]
    rule: Option<Option<CreateTodoRecurrencePayload>>,
}

fn task_row(tx: &Transaction<'_>, id: i64, expected: i64) -> Result<Value, String> {
    let item = crate::database::todo::get_item_by_id(tx, id)?
        .filter(|t| !t.is_archived)
        .ok_or("TASK_NOT_FOUND: 待办不存在或已归档")?;
    if item.update_time != expected {
        return Err("TASK_REVISION_CONFLICT: 待办已变化，请重新查询".into());
    }
    Ok(json!({"id":id,"create_time":item.create_time,"type":item.r#type,"due":item.due_at}))
}

fn finish_change(
    tx: &Transaction<'_>,
    id: i64,
    zone: CalendarTimeZone,
    revision: i64,
) -> Result<(), String> {
    todo_calendar_sync::sync_single_item(tx, id, zone)?;
    common::write_operation(tx, "todo", "update", 0, revision)
}

pub(in crate::database) fn set_rule_in_tx(
    tx: &Transaction<'_>,
    id: i64,
    expected: i64,
    effective: &str,
    rule: Option<CreateTodoRecurrencePayload>,
    zone: CalendarTimeZone,
) -> Result<i64, String> {
    let row = task_row(tx, id, expected)?;
    let metadata = plugin_tasks::metadata_by_id(tx, id, zone)?;
    let segments = &metadata["segments"];
    // 列表和编辑器直接读取当前规则，跨日只刷新实例，不能提前切换待办类型。
    let effective_day = dates::day(effective)?;
    if effective_day > zone.day(common::now_millis()) {
        return Err("INVALID_ARGUMENT: effectiveDate 不得晚于今天，首次重复可用 rule.startDate 指定未来日期".into());
    }
    let (next_type, rule) = if let Some(rule) = rule {
        if rule.todo_item_id != id
            || !matches!(
                rule.recurrence_type.as_str(),
                "daily" | "weekly" | "monthly" | "yearly" | "weekdays"
            )
        {
            return Err("INVALID_ARGUMENT: 周期规则或所属待办无效".into());
        }
        let date = |ts: i64| -> Result<String, String> {
            chrono::DateTime::from_timestamp_millis(ts).ok_or("规则日期无效")?;
            Ok(dates::day_text(zone.day(ts)))
        };
        let end = rule.end_date.map(date).transpose()?;
        if end.as_deref().is_some_and(|end| end < effective) {
            return Err("INVALID_ARGUMENT: 结束日期早于生效日".into());
        }
        (
            "recurring",
            json!({"type":rule.recurrence_type,"interval":rule.interval.unwrap_or(1),
          "weekdays":rule.weekdays,"monthDay":rule.month_day,"yearMonth":rule.year_month,"yearDay":rule.year_day,
          "startDate":date(rule.start_date)?,"endDate":end,"excludeHolidays":rule.exclude_holidays.unwrap_or(false),
          "maxOccurrences":rule.max_occurrences}),
        )
    } else {
        if segments.as_array().is_none_or(|s| s.is_empty()) {
            return Err("TODO_RECURRENCE_NOT_FOUND: 该待办没有周期规则".into());
        }
        (
            if row["due"].is_null() {
                "normal"
            } else {
                "deadline"
            },
            Value::Null,
        )
    };
    let changed_type = row["type"] != next_type;
    let mut clear_reminders = false;
    if changed_type {
        let offsets = reminders::stored_todo_reminders(tx, id)?;
        // 全天截止和周期都用负偏移表示当天时刻，定时截止的提前量不能直接沿用。
        let compatible = row["due"]
            .as_i64()
            .is_some_and(|due| zone.start_of_day(due) == due)
            && offsets
                .iter()
                .all(|offset| (-86_399_999..=0).contains(offset));
        if !offsets.is_empty() && !compatible {
            if next_type == "recurring" {
                return Err(
                    "INVALID_ARGUMENT: 请先清空不适用于周期的截止提醒，再设置重复规则".into(),
                );
            }
            clear_reminders = true;
        }
    }
    let amended = recurrence::amend(segments, effective, &rule)?;
    recurrence::store(tx, &row, &amended, &metadata["occurrenceState"], zone)?;
    // 旧完成表只以日期区分实例，分段变更后同一天的新实例不能继承旧状态。
    if !rule.is_null()
        && !segments
            .as_array()
            .is_some_and(|list| list.iter().any(|s| s["effectiveDate"] == effective))
    {
        tx.execute("DELETE FROM todo_recurrence_completion WHERE recurrence_id IN (SELECT id FROM todo_recurrence WHERE todo_item_id=?1) AND scheduled_date>=?2",
            params![id, zone.day_start(effective_day)]).map_err(|e|e.to_string())?;
    }
    if clear_reminders {
        reminders::replace_owner(tx, "todo", id, &[])?;
    }
    tx.execute("UPDATE todo_item SET type=?1,remind_before=CASE WHEN ?2 THEN NULL ELSE remind_before END WHERE id=?3",
        params![next_type,clear_reminders,id]).map_err(|e|e.to_string())?;
    let revision = bump_task_revision(tx, id)?;
    finish_change(tx, id, zone, revision)?;
    Ok(revision)
}

#[tauri::command]
pub fn todo_set_assistant_recurrence(
    app: AppHandle,
    payload: SetAssistantRecurrencePayload,
    context: common::DatabaseCommandContext,
    time_zone: CalendarTimeZone,
) -> Result<Value, String> {
    let mut conn = common::open_scoped_database(&app, Some(&context))?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let revision = set_rule_in_tx(
        &tx,
        payload.todo_id,
        payload.expected_revision,
        &payload.effective_date,
        payload.rule.ok_or("缺少周期规则")?,
        time_zone,
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    common::trigger_reconcile(&app);
    Ok(json!({"revision":revision}))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoUpdateOccurrencePayload {
    todo_id: i64,
    expected_revision: i64,
    occurrence_date: String,
    action: String,
    #[serde(default, deserialize_with = "common::present")]
    scheduled_at: Option<Option<String>>,
    completed: Option<bool>,
    skipped: Option<bool>,
    series_id: Option<String>,
    #[serde(default, deserialize_with = "common::present")]
    before_state: Option<Value>,
}

fn next_state(
    payload: &TodoUpdateOccurrencePayload,
    state: &Value,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    if let Some(Some(date)) = &payload.scheduled_at {
        dates::day(date).map_err(|_| "INVALID_ARGUMENT: scheduledAt 仅支持 YYYY-MM-DD")?;
    }
    let patch = match payload.action.as_str() {
        "undo" => {
            let snapshot = payload
                .before_state
                .as_ref()
                .filter(|s| s.is_null() || s.is_object())
                .ok_or("缺少原实例状态")?;
            if payload.series_id.is_none() {
                return Err("缺少原周期身份".into());
            }
            let safe_time = |value: &Value| {
                value
                    .as_i64()
                    .is_some_and(|time| (-9007199254740991..=9007199254740991).contains(&time))
            };
            if snapshot
                .get("completedAt")
                .is_some_and(|v| !v.is_null() && !safe_time(v))
                || snapshot
                    .get("completionCreatedAt")
                    .is_some_and(|v| !safe_time(v))
                || (snapshot["skipped"] == true && !snapshot["completedAt"].is_null())
                || snapshot.get("skipped").is_some_and(|v| !v.is_boolean())
                || snapshot.get("scheduledAt").is_some_and(|v| {
                    !v.is_null()
                        && !v
                            .as_str()
                            .is_some_and(|date| dates::timestamp(date, zone).is_ok())
                })
            {
                return Err("INVALID_ARGUMENT: 周期实例回执无效".into());
            }
            return Ok(snapshot.clone());
        }
        "skip" => json!({"skipped":true}),
        "restore" => return Ok(json!({"completedAt":null,"skipped":false})),
        "reschedule" => {
            json!({"scheduledAt":payload.scheduled_at.as_ref().and_then(Option::as_ref).ok_or("改期须指定日期")?,"skipped":false})
        }
        "patch" => {
            let mut patch = json!({});
            if let Some(value) = payload.completed {
                patch["completed"] = json!(value)
            }
            if let Some(value) = payload.skipped {
                patch["skipped"] = json!(value)
            }
            if let Some(value) = &payload.scheduled_at {
                patch["scheduledAt"] = json!(value)
            }
            patch
        }
        _ => return Err("INVALID_ARGUMENT: 实例操作无效".into()),
    };
    recurrence::patch_state(state, &patch, zone)
}

pub(super) fn update_occurrence_override_in_tx(
    tx: &Transaction<'_>,
    payload: &TodoUpdateOccurrencePayload,
    zone: CalendarTimeZone,
    holidays: &crate::database::calendar_holidays::HolidayDays,
) -> Result<Value, String> {
    let id = payload.todo_id;
    let row = task_row(tx, id, payload.expected_revision)?;
    let date = &payload.occurrence_date;
    let metadata = plugin_tasks::metadata_by_id(tx, id, zone)?;
    let (series, current) = plugin_tasks::occurrence(&metadata, date, zone, holidays)?;
    if payload.series_id.as_ref().is_some_and(|s| *s != series) {
        return Err("TASK_REVISION_CONFLICT: 该实例不属于指定周期".into());
    }
    let before = &metadata["occurrenceState"][format!("{series}/{date}")];
    let state = next_state(payload, &current, zone)?;
    let created = row["create_time"].as_i64().ok_or("待办身份缺失")?;
    // 插件可独立更新实例，不一定修改父待办的时间戳。
    if payload.action == "undo" {
        let version=tx.query_row(
            "SELECT update_time FROM todo_occurrence_override WHERE todo_item_id=?1 AND todo_created_at=?2 AND series_id=?3 AND occurrence_date=?4",
            params![id,created,series,date],|r|r.get::<_,i64>(0)
        ).optional().map_err(|e|e.to_string())?;
        if version != Some(payload.expected_revision) {
            return Err("TASK_REVISION_CONFLICT: 该实例已被修改，请重新查询".into());
        }
    }
    let has_history = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM todo_recurrence_history WHERE todo_item_id=?1 AND todo_created_at=?2)",
        params![id,created], |r|r.get::<_,bool>(0)
    ).map_err(|e|e.to_string())?;
    if !has_history {
        recurrence::store(
            tx,
            &row,
            &metadata["segments"],
            &metadata["occurrenceState"],
            zone,
        )?;
    }
    let revision = bump_task_revision(tx, id)?;
    if state.is_null() {
        tx.execute("DELETE FROM todo_occurrence_override WHERE todo_item_id=?1 AND todo_created_at=?2 AND series_id=?3 AND occurrence_date=?4",params![id,created,series,date]).map_err(|e|e.to_string())?;
    } else {
        tx.execute(
            "INSERT INTO todo_occurrence_override(todo_item_id,todo_created_at,series_id,occurrence_date,state_json,update_time) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(todo_item_id,todo_created_at,series_id,occurrence_date) DO UPDATE SET state_json=excluded.state_json,update_time=excluded.update_time",
            params![id, created, series, date, state.to_string(), revision],
        ).map_err(|e|e.to_string())?;
    }
    let day = dates::day(date)?;
    if let Some(rid) = tx
        .query_row(
            "SELECT id FROM todo_recurrence WHERE todo_item_id=?1",
            [id],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        let start = zone.day_start(day);
        let skipped = state["skipped"] == true;
        let completed = state["completedAt"].as_i64();
        tx.execute("DELETE FROM todo_recurrence_completion WHERE recurrence_id=?1 AND scheduled_date>=?2 AND scheduled_date<?3",params![rid,start,zone.day_start(day+1)]).map_err(|e|e.to_string())?;
        if skipped || completed.is_some() {
            tx.execute("INSERT INTO todo_recurrence_completion(recurrence_id,scheduled_date,completed_at,skipped,create_time) VALUES(?1,?2,?3,?4,?5)",params![rid,start,completed,skipped,state["completionCreatedAt"].as_i64().unwrap_or(revision)]).map_err(|e|e.to_string())?;
        }
    }
    finish_change(tx, id, zone, revision)?;
    Ok(
        json!({"todoId":id,"seriesId":series,"occurrenceDate":date,"state":state,"revision":revision,
        "before":{"seriesId":series,"occurrenceDate":date,"beforeState":before}}),
    )
}

#[tauri::command]
pub async fn todo_update_occurrence_override(
    app: AppHandle,
    payload: TodoUpdateOccurrencePayload,
    context: common::DatabaseCommandContext,
    time_zone: CalendarTimeZone,
) -> Result<Value, String> {
    let start = time_zone.day_start(dates::day(&payload.occurrence_date)?);
    let needs_holidays = {
        let conn = common::open_scoped_database(&app, Some(&context))?;
        let meta = plugin_tasks::metadata_by_id(&conn, payload.todo_id, time_zone)?;
        meta["segments"]
            .as_array()
            .and_then(|s| {
                s.iter().rev().find(|segment| {
                    segment["effectiveDate"]
                        .as_str()
                        .is_some_and(|d| d <= payload.occurrence_date.as_str())
                })
            })
            .is_some_and(|s| s["rule"]["excludeHolidays"] == true)
    };
    let holidays = if needs_holidays {
        crate::database::calendar_holidays::load_task_holidays(&app, start, start, time_zone)
            .await?
    } else {
        Default::default()
    };
    let mut conn = common::open_scoped_database(&app, Some(&context))?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let result = update_occurrence_override_in_tx(&tx, &payload, time_zone, &holidays)?;
    tx.commit().map_err(|e| e.to_string())?;
    common::trigger_reconcile(&app);
    Ok(result)
}
