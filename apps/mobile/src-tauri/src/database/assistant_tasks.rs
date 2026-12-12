use rusqlite::Transaction;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use tauri::AppHandle;

pub(crate) fn execution_origin(conn: &Connection) -> Result<String, String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT value FROM schema_meta WHERE key='assistant_execution_origin'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if let Some(origin) = existing {
        if origin.is_empty()
            || origin.starts_with("legacy:")
            || origin.chars().any(char::is_control)
        {
            return Err("助理执行来源无效，原材料保留".into());
        }
        return Ok(origin);
    }
    let origin = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO schema_meta(key,value,updated_at) VALUES('assistant_execution_origin',?1,?2)",
        params![origin, super::common::now_millis()],
    )
    .map_err(|error| error.to_string())?;
    Ok(origin)
}

pub(crate) fn recurrence_state(conn: &Connection, todo_id: i64) -> Result<Value, String> {
    let mut segments = Vec::new();
    let mut statement = conn.prepare("SELECT h.series_id,h.effective_date,h.rule_json FROM todo_recurrence_history h JOIN todo_item t ON t.id=h.todo_item_id AND t.create_time=h.todo_created_at WHERE t.id=?1 ORDER BY h.effective_date").map_err(|e|e.to_string())?;
    let rows = statement
        .query_map([todo_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (series, date, rule) = row.map_err(|e| e.to_string())?;
        let rule: Value = rule
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or(Value::Null);
        segments.push(json!({"seriesId":series,"effectiveDate":date,"rule":rule}));
    }
    let mut states = serde_json::Map::new();
    let mut statement = conn.prepare("SELECT o.series_id,o.occurrence_date,o.state_json FROM todo_occurrence_override o JOIN todo_item t ON t.id=o.todo_item_id AND t.create_time=o.todo_created_at WHERE t.id=?1").map_err(|e|e.to_string())?;
    let rows = statement
        .query_map([todo_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (series, date, state) = row.map_err(|e| e.to_string())?;
        let value: Value = serde_json::from_str(&state).map_err(|e| e.to_string())?;
        if !value.is_object() {
            return Err("周期发生状态无效，原资料保留".into());
        }
        states.insert(format!("{series}/{date}"), value);
    }
    Ok(json!({"segments":segments,"occurrenceState":states}))
}

#[tauri::command]
pub fn todo_get_assistant_states(
    app: AppHandle,
    ids: Vec<i64>,
    context: Option<super::common::DatabaseCommandContext>,
    time_zone: super::calendar_time::CalendarTimeZone,
) -> Result<Value, String> {
    if ids.len() > 1000 {
        return Err("INVALID_ARGUMENT: 待办数量过多".into());
    }
    let conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let mut result = serde_json::Map::new();
    for id in ids {
        result.insert(
            id.to_string(),
            super::plugin_tasks::metadata_by_id(&conn, id, time_zone)?,
        );
    }
    Ok(Value::Object(result))
}

#[path = "assistant_recurrence.rs"]
mod assistant_recurrence;
pub(super) use assistant_recurrence::set_rule_in_tx;
pub use assistant_recurrence::*;

pub(crate) fn next_id(conn: &Connection, table: &str) -> Result<i64, String> {
    if !["todo_item", "calendar_event", "contents"].contains(&table) {
        return Err("INVALID_ARGUMENT: 非任务实体".into());
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS migration_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)",
    )
    .map_err(|e| e.to_string())?;
    let key = format!("task:id-seq:{table}");
    let id=conn.query_row(&format!("SELECT MAX(COALESCE((SELECT MAX(id) FROM {table}),0),COALESCE((SELECT seq FROM sqlite_sequence WHERE name='{table}'),0),COALESCE((SELECT CAST(value AS INTEGER) FROM migration_meta WHERE key=?1),0))+1"),[&key],|row|row.get::<_,i64>(0)).map_err(|e|e.to_string())?;
    conn.execute("INSERT INTO migration_meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,id.to_string()]).map_err(|e|e.to_string())?;
    Ok(id)
}

pub(crate) fn adopt_rule_history(
    conn: &Connection,
    todo: i64,
    zone: super::calendar_time::CalendarTimeZone,
) -> Result<(), String> {
    let adopted = conn.query_row("SELECT EXISTS(SELECT 1 FROM todo_recurrence_history h JOIN todo_item t ON t.id=h.todo_item_id AND t.create_time=h.todo_created_at WHERE t.id=?1)", [todo], |row| row.get::<_,bool>(0)).map_err(|e|e.to_string())?;
    if adopted {
        return Ok(());
    }
    let row = super::plugin_task_snapshots::row(conn, "todo_item", todo)?
        .ok_or("周期拥有者不存在，原资料保留")?;
    let metadata = super::plugin_tasks::metadata_by_id(conn, todo, zone)?;
    if metadata["segments"]
        .as_array()
        .is_some_and(|segments| !segments.is_empty())
    {
        super::plugin_task_recurrence::store(
            conn,
            &row,
            &metadata["segments"],
            &metadata["occurrenceState"],
            zone,
        )?;
    }
    Ok(())
}

pub(super) fn bump_task_revision(conn: &Connection, todo_id: i64) -> Result<i64, String> {
    conn.query_row(
        "UPDATE todo_item SET update_time=MAX(update_time+1,?1) WHERE id=?2 RETURNING update_time",
        params![super::common::now_millis(), todo_id],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

pub(crate) fn sync_completion(
    conn: &Connection,
    recurrence_id: i64,
    date: i64,
    completed: Option<i64>,
    skipped: bool,
    fallback_created: Option<i64>,
    zone: super::calendar_time::CalendarTimeZone,
) -> Result<Option<i64>, String> {
    let todo = conn
        .query_row(
            "SELECT todo_item_id FROM todo_recurrence WHERE id=?1",
            [recurrence_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?;
    adopt_rule_history(conn, todo, zone)?;
    let day = chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()
        + chrono::Duration::days(zone.day(date));
    bump_task_revision(conn, todo)?;
    let date_text = day.format("%Y-%m-%d").to_string();
    let owner=conn.query_row("SELECT r.todo_item_id,t.create_time,h.series_id,CASE WHEN EXISTS(SELECT 1 FROM todo_recurrence_projection_state p WHERE p.todo_item_id=t.id AND p.todo_created_at=t.create_time) THEN NULL ELSE (SELECT create_time FROM todo_recurrence_completion WHERE recurrence_id=r.id AND scheduled_date=?1) END FROM todo_recurrence r JOIN todo_item t ON t.id=r.todo_item_id JOIN todo_recurrence_history h ON h.todo_item_id=t.id AND h.todo_created_at=t.create_time WHERE r.id=?2 AND h.effective_date<=?3 ORDER BY h.effective_date DESC LIMIT 1",params![date,recurrence_id,&date_text],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,i64>(1)?,row.get::<_,String>(2)?,row.get::<_,Option<i64>>(3)?))).optional().map_err(|e|e.to_string())?;
    let Some((todo, created, series, record_created)) = owner else {
        return Ok(None);
    };
    let previous=conn.query_row("SELECT state_json FROM todo_occurrence_override WHERE todo_item_id=?1 AND todo_created_at=?2 AND series_id=?3 AND occurrence_date=?4",params![todo,created,&series,&date_text],|row|row.get::<_,String>(0)).optional().map_err(|e|e.to_string())?;
    let had_previous = previous.is_some();
    let mut state = previous
        .map(|value| serde_json::from_str::<Value>(&value))
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or(json!({}));
    if !state.is_object() {
        return Err("周期发生状态无效，原资料保留".into());
    }
    let was_active = !state["completedAt"].is_null() || state["skipped"] == true;
    let prior_created = state
        .get("completionCreatedAt")
        .map(|value| value.as_i64().ok_or("完成记录创建时间无效，原资料保留"))
        .transpose()?;
    let record_time = if !had_previous {
        record_created.or(fallback_created)
    } else if !was_active && (completed.is_some() || skipped) {
        fallback_created
    } else {
        prior_created.or(record_created)
    };
    if record_time.is_some_and(|value| !(-9007199254740991..=9007199254740991).contains(&value)) {
        return Err("完成记录创建时间无效，原资料保留".into());
    }
    state["completedAt"] = json!(completed);
    state["skipped"] = json!(skipped);
    if let Some(time) = record_time {
        state["completionCreatedAt"] = json!(time);
    }
    conn.execute("INSERT INTO todo_occurrence_override VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(todo_item_id,todo_created_at,series_id,occurrence_date) DO UPDATE SET state_json=excluded.state_json,update_time=excluded.update_time",params![todo,created,series,date_text,state.to_string(),super::common::now_millis()]).map_err(|e|e.to_string())?;
    Ok(record_time)
}

pub(crate) fn original_date(
    tx: &Transaction<'_>,
    recurrence_id: i64,
    date: i64,
    zone: super::calendar_time::CalendarTimeZone,
    holidays: &super::calendar_holidays::HolidayDays,
) -> Result<i64, String> {
    let id = tx
        .query_row(
            "SELECT todo_item_id FROM todo_recurrence WHERE id=?1",
            [recurrence_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?;
    let day = zone.day(date);
    let metadata = recurrence_state(tx, id)?;
    let candidates = super::todo_calendar_sync::scheduled_occurrences(
        tx, id, &metadata, day, day, zone, holidays,
    )?;
    if candidates.len() > 1 {
        return Err("OCCURRENCE_AMBIGUOUS: 当天有多个实例，请在助理中明确原始日期".into());
    }
    candidates
        .first_key_value()
        .map(|(original, _)| zone.day_start(*original))
        .ok_or_else(|| "TODO_RECURRENCE_INVALID: 该日期没有有效周期实例".into())
}

pub(crate) fn stop_rule(
    conn: &Connection,
    todo_id: i64,
    zone: super::calendar_time::CalendarTimeZone,
) -> Result<(), String> {
    adopt_rule_history(conn, todo_id, zone)?;
    let metadata = recurrence_state(conn, todo_id)?;
    let Some(segments) = metadata["segments"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    else {
        return Ok(());
    };
    let now = super::common::now_millis();
    let day_string = |time| {
        (chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()
            + chrono::Duration::days(zone.day(time)))
        .format("%Y-%m-%d")
        .to_string()
    };
    let today = day_string(now);
    if segments.iter().any(|entry| {
        entry["effectiveDate"]
            .as_str()
            .is_some_and(|date| date > today.as_str())
    }) {
        return Err("VERSION_CONFLICT: 已有未来规则，请通过助理明确停止日期".into());
    }
    let created = conn
        .query_row(
            "SELECT create_time FROM todo_item WHERE id=?1",
            [todo_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?;
    let mut statement=conn.prepare("SELECT c.scheduled_date,c.completed_at,c.skipped,c.create_time FROM todo_recurrence_completion c JOIN todo_recurrence r ON r.id=c.recurrence_id WHERE r.todo_item_id=?1").map_err(|e|e.to_string())?;
    let records = statement
        .query_map([todo_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for (date, completed, skipped, record_created) in records {
        let day = day_string(date);
        if let Some(segment) = segments.iter().rev().find(|entry| {
            entry["effectiveDate"]
                .as_str()
                .is_some_and(|effective| effective <= day.as_str())
        }) {
            conn.execute(
                "INSERT INTO todo_occurrence_override VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(todo_item_id,todo_created_at,series_id,occurrence_date) DO UPDATE SET state_json=json_set(todo_occurrence_override.state_json,'$.completionCreatedAt',json_extract(excluded.state_json,'$.completionCreatedAt')) WHERE json_type(todo_occurrence_override.state_json,'$.completionCreatedAt') IS NULL",
                params![
                    todo_id,
                    created,
                    segment["seriesId"].as_str(),
                    day,
                    json!({"completedAt":completed,"skipped":skipped!=0,"completionCreatedAt":record_created}).to_string(),
                    now
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    let series = segments
        .iter()
        .find(|entry| entry["effectiveDate"].as_str() == Some(today.as_str()))
        .and_then(|entry| entry["seriesId"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let rule_created = conn
        .query_row(
            "SELECT create_time FROM todo_recurrence WHERE todo_item_id=?1",
            [todo_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    conn.execute("INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time,rule_create_time,rule_update_time) VALUES(?1,?2,?3,?4,NULL,?5,?6,?5) ON CONFLICT(todo_item_id,todo_created_at,effective_date) DO UPDATE SET rule_json=NULL,rule_create_time=coalesce(todo_recurrence_history.rule_create_time,excluded.rule_create_time),rule_update_time=excluded.rule_update_time",params![series,todo_id,created,today,now,rule_created]).map_err(|e|e.to_string())?;
    Ok(())
}

pub(crate) fn record_rule_change(
    conn: &Connection,
    recurrence: &super::todo::TodoRecurrence,
    zone: super::calendar_time::CalendarTimeZone,
) -> Result<(), String> {
    let metadata = recurrence_state(conn, recurrence.todo_item_id)?;
    let segments = metadata["segments"]
        .as_array()
        .ok_or("周期历史无效，原资料保留")?;
    let initial = segments.is_empty();
    if initial {
        return adopt_rule_history(conn, recurrence.todo_item_id, zone);
    }
    let format = |timestamp| {
        (chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()
            + chrono::Duration::days(zone.day(timestamp)))
        .format("%Y-%m-%d")
        .to_string()
    };
    let now = super::common::now_millis();
    let date = if initial {
        format(recurrence.start_date)
    } else {
        format(now)
    };
    if segments.iter().any(|row| {
        row["effectiveDate"]
            .as_str()
            .is_some_and(|day| day > date.as_str())
    }) {
        return Err("VERSION_CONFLICT: 已有未来生效的规则，请明确修改区间".into());
    }
    let series = if initial {
        format!("recurrence:{}:{}", recurrence.id, recurrence.create_time)
    } else {
        segments
            .iter()
            .find(|row| row["effectiveDate"].as_str() == Some(date.as_str()))
            .and_then(|row| row["seriesId"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
    };
    let rule = json!({"type":recurrence.r#type,"interval":recurrence.interval,"startDate":format(recurrence.start_date),"endDate":recurrence.end_date.map(format),"weekdays":recurrence.weekdays,"monthDay":recurrence.month_day,"yearMonth":recurrence.year_month,"yearDay":recurrence.year_day,"maxOccurrences":recurrence.max_occurrences,"excludeHolidays":recurrence.exclude_holidays});
    conn.execute("INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time,rule_create_time,rule_update_time) SELECT ?1,id,create_time,?2,?3,?4,?6,?7 FROM todo_item WHERE id=?5 ON CONFLICT(todo_item_id,todo_created_at,effective_date) DO UPDATE SET rule_json=excluded.rule_json,rule_create_time=excluded.rule_create_time,rule_update_time=excluded.rule_update_time",params![series,date,rule.to_string(),now,recurrence.todo_item_id,recurrence.create_time,recurrence.update_time]).map_err(|e|e.to_string())?;
    Ok(())
}

pub(crate) fn reconcile_document_links(
    conn: &Connection,
    content_id: i64,
    content: Option<&Value>,
) -> Result<(), String> {
    reconcile_document_links_in_zone(conn, content_id, content, None)
}
pub(crate) fn reconcile_document_links_in_zone(
    conn: &Connection,
    content_id: i64,
    content: Option<&Value>,
    zone: Option<super::calendar_time::CalendarTimeZone>,
) -> Result<(), String> {
    fn find<'a>(value: &'a Value, task: &str) -> Option<&'a Value> {
        if value["type"] == "check-list-item" && value["taskId"].as_str() == Some(task) {
            return Some(value);
        }
        if let Some(items) = value.as_array().or_else(|| value["children"].as_array()) {
            for child in items {
                if let Some(found) = find(child, task) {
                    return Some(found);
                }
            }
        }
        None
    }
    let mut stmt=conn.prepare("SELECT l.calendar_event_id,l.task_id,e.start_date,e.start_time,e.all_day,e.detail_content_id FROM doc_task_calendar_link l JOIN calendar_event e ON e.id=l.calendar_event_id WHERE l.content_id=?1").map_err(|e|e.to_string())?;
    let rows = stmt
        .query_map([content_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for (id, task, date, minute, all_day, detail) in rows {
        if let Some(node) = content.and_then(|value| find(value, &task)) {
            let title = super::document_task_header::parse(conn, node)?.0;
            let changed = conn
                .execute(
                    "UPDATE calendar_event SET title=?1,update_time=?2 WHERE id=?3 AND title<>?1",
                    params![title, super::common::now_millis(), id],
                )
                .map_err(|e| e.to_string())?;
            if changed > 0 {
                super::common::write_operation(
                    conn,
                    "calendar_event",
                    "update",
                    id,
                    super::common::now_millis(),
                )?;
            }
        } else {
            conn.execute(
                "DELETE FROM doc_task_calendar_link WHERE calendar_event_id=?1",
                [id],
            )
            .map_err(|e| e.to_string())?;
            let starts = schedule_start(date, minute.unwrap_or(0), all_day != 0, zone)?;
            super::common::write_operation(
                conn,
                "calendar_event",
                "update",
                id,
                super::common::now_millis(),
            )?;
            if starts > super::common::now_millis() {
                if detail > 0 {
                    super::common::release_content_reference(conn, detail)?;
                }
                conn.execute("DELETE FROM calendar_event WHERE id=?1", [id])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

pub(crate) fn release_todo_schedules(conn: &Connection, todo_id: i64) -> Result<(), String> {
    release_todo_schedules_in_zone(conn, todo_id, None)
}
pub(crate) fn release_todo_schedules_in_zone(
    conn: &Connection,
    todo_id: i64,
    zone: Option<super::calendar_time::CalendarTimeZone>,
) -> Result<(), String> {
    let mut statement=conn.prepare("SELECT id,start_date,COALESCE(start_time,0),all_day FROM calendar_event WHERE todo_item_id=?1").map_err(|e|e.to_string())?;
    let rows = statement
        .query_map([todo_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for (id, date, minute, all_day) in rows {
        let start = schedule_start(date, minute, all_day != 0, zone)?;
        if start > super::common::now_millis() {
            super::calendar::delete_event_in_tx(conn, id, None)?;
        } else {
            conn.execute(
                "DELETE FROM todo_schedule_occurrence WHERE calendar_event_id=?1",
                [id],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE calendar_event SET todo_item_id=NULL WHERE id=?1",
                [id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn schedule_start(
    date: i64,
    minute: i64,
    all_day: bool,
    zone: Option<super::calendar_time::CalendarTimeZone>,
) -> Result<i64, String> {
    use chrono::{Duration, TimeZone};
    if all_day {
        return Ok(date);
    }
    if !(0..1440).contains(&minute) {
        return Err("日程时刻无效".into());
    }
    if let Some(zone) = zone {
        let date = zone
            .0
            .timestamp_millis_opt(date)
            .single()
            .ok_or("日程日期无效")?
            .date_naive();
        let local = date.and_hms_opt(0, 0, 0).ok_or("日程日期无效")? + Duration::minutes(minute);
        return zone
            .0
            .from_local_datetime(&local)
            .earliest()
            .map(|time| time.timestamp_millis())
            .ok_or_else(|| "日程处于无效夏令时时刻".into());
    }
    Ok(date + minute * 60_000)
}
#[cfg(test)]
mod schedule_time_tests {
    use super::*;
    use chrono::TimeZone;
    #[test]
    fn linked_event_cutoff_uses_target_day_offset() {
        let zone = super::super::calendar_time::CalendarTimeZone(chrono_tz::America::New_York);
        let midnight = zone
            .0
            .with_ymd_and_hms(2026, 3, 8, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        let expected = zone
            .0
            .with_ymd_and_hms(2026, 3, 8, 3, 30, 0)
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            schedule_start(midnight, 210, false, Some(zone)).unwrap(),
            expected
        );
        assert_ne!(midnight + 210 * 60_000, expected);
    }

    #[test]
    fn delete_group_blocks_system_and_cascades_items() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO todo_group(id,title,sort_index,is_archived,is_system,system_type,create_time,update_time) VALUES(1,'收件箱',-1024,0,1,'inbox',1,1),(2,'临时清单',1024,0,0,NULL,1,1);
             INSERT INTO todo_item(id,group_id,parent_id,title,type,create_time,update_time) VALUES(10,2,NULL,'父项','normal',1,1),(11,2,10,'子项','normal',1,1);",
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        assert!(crate::database::todo::delete_group_in(&tx, 1)
            .unwrap_err()
            .starts_with("TODO_GROUP_INVALID:"));
        let removed = crate::database::todo::delete_group_in(&tx, 2).unwrap();
        assert_eq!(removed, 2);
        let remain_items: i64 = tx
            .query_row("SELECT COUNT(*) FROM todo_item", [], |r| r.get(0))
            .unwrap();
        let remain_group: i64 = tx
            .query_row("SELECT COUNT(*) FROM todo_group WHERE id=2", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!((remain_items, remain_group), (0, 0));
        tx.commit().unwrap();
    }

    #[test]
    fn convert_event_to_todo_transfers_description_and_unlink_keeps_both() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO todo_group(id,title,sort_index,is_archived,is_system,create_time,update_time) VALUES(2,'工作',1024,0,0,1,1);
             INSERT INTO calendar_group(id,name,is_system,order_index,create_time,update_time) VALUES(10,'我的日历',0,0,1,1);
             INSERT INTO calendar(id,group_id,title,color,visible,archived,order_index,create_time,update_time) VALUES(20,10,'默认','blue',1,0,0,1,1);
             INSERT INTO contents(id,content,count,ref_count,create_time,update_time) VALUES(500,'[]',0,1,1,1);
             INSERT INTO calendar_event(id,calendar_id,title,detail_content_id,start_date,end_date,start_time,end_time,all_day,create_time,update_time) VALUES(30,20,'方案评审',500,1765670400000,NULL,600,660,0,1,1);",
        )
        .unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let tx = db.transaction().unwrap();
        let converted = crate::database::todo::convert_event_to_todo_in_tx(
            &tx,
            &crate::database::todo::ConvertEventToTodoPayload {
                event_id: 30,
                group_id: 2,
                priority: Some("high".to_string()),
            },
            zone,
        )
        .unwrap();
        assert_eq!(converted.item.title, "方案评审");
        assert_eq!(converted.item.priority, "high");
        assert_eq!(converted.item.description_content_id, Some(500));
        assert_eq!(converted.event.todo_item_id, Some(converted.item.id));
        assert_eq!(converted.event.detail_content_id, 0);

        let unlinked = crate::database::todo::unlink_schedule_in_tx(&tx, 30, zone).unwrap();
        assert_eq!(unlinked.todo_item_id, None);
        tx.commit().unwrap();
    }

    #[test]
    fn removing_a_todo_detaches_past_events_and_releases_only_future_references() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO calendar_group(id,name,is_system,order_index,create_time,update_time) VALUES(10,'工作',0,0,1,1);
             INSERT INTO calendar(id,group_id,title,color,visible,archived,order_index,create_time,update_time) VALUES(20,10,'默认','blue',1,0,0,1,1);
             INSERT INTO contents(id,content,count,ref_count,create_time,update_time) VALUES(500,'[]',0,2,1,1),(501,'[]',0,2,1,1);
             INSERT INTO calendar_event(id,calendar_id,todo_item_id,title,detail_content_id,start_date,all_day,create_time,update_time)
                VALUES(30,20,1,'已开会',500,1,1,1,1),(31,20,1,'待开会',500,4102444800000,1,1,1);
             INSERT INTO calendar_event_note_link(event_id,content_id,create_time,update_time) VALUES(30,501,1,1),(31,501,1,1);").unwrap();
        let tx = db.transaction().unwrap();
        release_todo_schedules(&tx, 1).unwrap();
        let remaining=tx.query_row(
            "SELECT e.id,e.todo_item_id,c.ref_count,n.ref_count FROM calendar_event e
             JOIN calendar_event_note_link l ON l.event_id=e.id JOIN contents c ON c.id=e.detail_content_id
             JOIN contents n ON n.id=l.content_id WHERE e.id=30",[],
            |r|Ok((r.get::<_,i64>(0)?,r.get::<_,Option<i64>>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?))
        ).unwrap();
        assert_eq!(remaining, (30, None, 1, 1));
        assert!(!tx.query_row("SELECT EXISTS(SELECT 1 FROM calendar_event WHERE id=31 UNION ALL SELECT 1 FROM calendar_event_note_link WHERE event_id=31)",[],|r|r.get::<_,bool>(0)).unwrap());
    }

    #[test]
    fn rejected_future_changes_preserve_the_active_rule_and_reminders() {
        use crate::database::{reminders::stored_todo_reminders, todo::get_item_by_id};
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'工作',1,1);
            INSERT INTO todo_item(id,group_id,title,type,due_at,remind_before,create_time,update_time)
             VALUES(1,1,'阅读','deadline',86400000,-32400000,1,1),(2,1,'评审','deadline',90000000,600000,1,1);
            INSERT INTO item_reminder(owner_type,owner_id,offset_ms) VALUES('todo',1,0);").unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let tx = db.transaction().unwrap();
        let rule = |id: i64, kind: &str| {
            serde_json::from_value(
                json!({"todoItemId":id,"type":kind,"startDate":86400000,"maxOccurrences":1}),
            )
            .unwrap()
        };
        let item = |id| get_item_by_id(&tx, id).unwrap().unwrap();
        assert!(set_rule_in_tx(&tx, 1, 1, "9999-01-01", Some(rule(1, "daily")), zone).is_err());
        assert_eq!(item(1).r#type, "deadline");
        assert_eq!(stored_todo_reminders(&tx, 1).unwrap(), vec![-32400000, 0]);
        assert!(set_rule_in_tx(&tx, 2, 1, "1970-01-02", Some(rule(2, "daily")), zone).is_err());
        assert_eq!(stored_todo_reminders(&tx, 2).unwrap(), vec![600000]);
        let rev = set_rule_in_tx(&tx, 1, 1, "1970-01-02", Some(rule(1, "daily")), zone).unwrap();
        let prior = recurrence_state(&tx, 1).unwrap();
        for change in [Some(rule(1, "weekly")), None] {
            assert!(set_rule_in_tx(&tx, 1, rev, "9999-01-01", change, zone).is_err());
            assert_eq!(item(1).update_time, rev);
            assert_eq!(item(1).recurrence.unwrap().r#type, "daily");
            assert_eq!(recurrence_state(&tx, 1).unwrap(), prior);
            assert_eq!(stored_todo_reminders(&tx, 1).unwrap(), vec![-32400000, 0]);
        }
        let rev = set_rule_in_tx(&tx, 1, rev, "1970-01-03", Some(rule(1, "weekly")), zone).unwrap();
        assert_eq!(stored_todo_reminders(&tx, 1).unwrap(), vec![-32400000, 0]);
        set_rule_in_tx(&tx, 1, rev, "1970-01-04", None, zone).unwrap();
        assert_eq!(item(1).r#type, "deadline");
        assert_eq!(stored_todo_reminders(&tx, 1).unwrap(), vec![-32400000, 0]);
    }

    #[test]
    fn changing_and_stopping_a_legacy_rule_preserves_earlier_completions() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'工作',1,1);
            INSERT INTO todo_item(id,group_id,title,type,create_time,update_time) VALUES(1,1,'巡检','recurring',1,1),(2,1,'阅读','normal',1,1);
            INSERT INTO todo_recurrence(id,todo_item_id,type,interval,start_date,create_time,update_time) VALUES(10,1,'daily',1,0,1,1);
            INSERT INTO todo_recurrence_completion(recurrence_id,scheduled_date,completed_at,create_time) VALUES(10,86400000,123,1);").unwrap();
        let tx = db.transaction().unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let rule = |id| {
            serde_json::from_value(
                json!({"todoItemId":id,"type":"daily","interval":2,"startDate":0}),
            )
            .unwrap()
        };
        let kind = |id: i64| {
            tx.query_row("SELECT type FROM todo_item WHERE id=?1", [id], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        let revision = set_rule_in_tx(&tx, 2, 1, "1970-01-03", Some(rule(2)), zone).unwrap();
        assert_eq!(kind(2), "recurring");
        assert!(revision > 1);
        assert!(set_rule_in_tx(&tx, 2, 1, "1970-01-04", None, zone).is_err());
        let revision = set_rule_in_tx(&tx, 1, 1, "1970-01-03", Some(rule(1)), zone).unwrap();
        assert!(set_rule_in_tx(&tx, 1, revision, "9999-01-01", None, zone).is_err());
        let stopped_revision = set_rule_in_tx(&tx, 1, revision, "1970-01-07", None, zone).unwrap();
        assert_eq!(kind(1), "normal");
        let meta = recurrence_state(&tx, 1).unwrap();
        let days = crate::database::todo_calendar_sync::occurrences_for_metadata(
            &meta,
            0,
            8,
            zone,
            &Default::default(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(days.into_keys().collect::<Vec<_>>(), vec![0, 1, 2, 4]);
        let series = meta["segments"][0]["seriesId"].as_str().unwrap();
        assert_eq!(
            meta["occurrenceState"][format!("{series}/1970-01-02")]["completedAt"],
            123
        );
        let stopped=serde_json::from_value(json!({"todoId":1,"expectedRevision":stopped_revision,"occurrenceDate":"1970-01-07","action":"skip"})).unwrap();
        assert!(assistant_recurrence::update_occurrence_override_in_tx(
            &tx,
            &stopped,
            zone,
            &Default::default()
        )
        .is_err());
    }

    #[test]
    fn update_occurrence_override_persists_reschedule_skip_and_restore() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            r#"INSERT INTO todo_group(id,title,sort_index,is_archived,is_system,create_time,update_time) VALUES(2,'工作',1024,0,0,1,1);
             INSERT INTO todo_item(id,group_id,title,type,create_time,update_time) VALUES(40,2,'周巡检','recurring',100,100);
             INSERT INTO todo_recurrence(id,todo_item_id,type,interval,weekdays,start_date,exclude_holidays,create_time,update_time) VALUES(50,40,'weekly',1,'[1]',1765670400000,0,100,100);
             INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time) VALUES('s1',40,100,'2026-12-01','{"type":"weekly","interval":1,"weekdays":[1],"startDate":"2026-12-01"}',100);"#,
        )
        .unwrap();
        let zone = crate::database::calendar_time::CalendarTimeZone(chrono_tz::UTC);
        let tx = db.transaction().unwrap();
        let apply = |revision: i64, date: &str, action: &str, extra: Value| {
            let mut payload = json!({"todoId":40,"expectedRevision":revision,"occurrenceDate":date,"action":action});
            payload
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assistant_recurrence::update_occurrence_override_in_tx(
                &tx,
                &serde_json::from_value(payload).unwrap(),
                zone,
                &Default::default(),
            )
        };
        let date = "2026-12-14";
        assert!(apply(100, date, "skip", json!({"seriesId":"s2"})).is_err());
        assert!(apply(100, "2026-12-15", "patch", json!({"completed":true})).is_err());
        assert!(apply(
            100,
            date,
            "reschedule",
            json!({"scheduledAt":"2026-12-15T10:00"})
        )
        .is_err());
        // 旧客户端残留的虚假覆盖不能将周二变成有效实例。
        tx.execute(
            "INSERT INTO todo_occurrence_override VALUES(40,100,'s1','2026-12-15','{}',100)",
            [],
        )
        .unwrap();
        assert!(apply(100, "2026-12-15", "restore", json!({})).is_err());
        let res = apply(100, date, "reschedule", json!({"scheduledAt":"2026-12-15"})).unwrap();
        assert_eq!(res["state"]["scheduledAt"], json!("2026-12-15"));
        assert!(res["before"]["beforeState"].is_null());
        assert!(apply(100, date, "undo", res["before"].clone()).is_err());
        let undone = apply(
            res["revision"].as_i64().unwrap(),
            date,
            "undo",
            res["before"].clone(),
        )
        .unwrap();
        assert!(recurrence_state(&tx, 40).unwrap()["occurrenceState"]
            .get("s1/2026-12-14")
            .is_none());
        let completed = apply(
            undone["revision"].as_i64().unwrap(),
            date,
            "patch",
            json!({"completed":true}),
        )
        .unwrap();
        let skipped = apply(
            completed["revision"].as_i64().unwrap(),
            date,
            "skip",
            json!({}),
        )
        .unwrap();
        assert_eq!(skipped["state"]["skipped"], json!(true));
        let restored = apply(
            skipped["revision"].as_i64().unwrap(),
            date,
            "undo",
            skipped["before"].clone(),
        )
        .unwrap();
        assert_eq!(restored["state"], completed["state"]);
        let created: i64 = tx
            .query_row(
                "SELECT create_time FROM todo_recurrence_completion WHERE recurrence_id=50",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(json!(created), completed["state"]["completionCreatedAt"]);
        assert!(apply(
            restored["revision"].as_i64().unwrap(),
            date,
            "undo",
            json!({"seriesId":"s1","beforeState":{"completedAt":42,"skipped":true}})
        )
        .is_err());
        let clear = apply(
            restored["revision"].as_i64().unwrap(),
            date,
            "restore",
            json!({}),
        )
        .unwrap();
        assert_eq!(clear["state"]["skipped"], json!(false));
        assert!(clear["state"].get("scheduledAt").is_none());
        // 补写允许恢复旧格式时刻，撤销不能把历史完成时间改成当前时间。
        let historical =
            json!({"completedAt":234,"scheduledAt":"2026-12-16T10:00:00+08:00","skipped":false});
        tx.execute(
            "UPDATE todo_occurrence_override SET state_json=?1 WHERE occurrence_date='2026-12-14'",
            [historical.to_string()],
        )
        .unwrap();
        let patched = apply(
            clear["revision"].as_i64().unwrap(),
            date,
            "patch",
            json!({"completed":false,"scheduledAt":null}),
        )
        .unwrap();
        assert!(patched["state"]["scheduledAt"].is_null());
        let reset = apply(
            patched["revision"].as_i64().unwrap(),
            date,
            "undo",
            patched["before"].clone(),
        )
        .unwrap();
        assert_eq!(reset["state"], historical);
        let restored_at = tx
            .query_row(
                "SELECT completed_at FROM todo_recurrence_completion WHERE recurrence_id=50",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(restored_at, 234);
        tx.execute("UPDATE todo_occurrence_override SET update_time=update_time+1 WHERE occurrence_date='2026-12-14'",[]).unwrap();
        assert!(apply(
            reset["revision"].as_i64().unwrap(),
            date,
            "undo",
            reset["before"].clone()
        )
        .is_err());
        tx.commit().unwrap();
    }
}
