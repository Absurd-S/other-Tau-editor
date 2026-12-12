use rusqlite::{params, Connection, OptionalExtension};
use tauri::AppHandle;

use super::pomodoro_common::format_db_error;
use super::pomodoro_types::{
    PomodoroBindTarget, PomodoroDailySummary, PomodoroDailySummaryPayload, PomodoroRangePayload,
    PomodoroSummary, PomodoroSummaryByTargetPayload,
};
use crate::database::schema;

// ── 统计（口径对齐桌面端：end_time IS NOT NULL 的已结束会话） ──

#[tauri::command]
pub fn pomodoro_summary_today(
    app: AppHandle,
    payload: PomodoroRangePayload,
) -> Result<PomodoroSummary, String> {
    let conn = schema::open_active_database(&app)?;
    let row = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions \
             WHERE end_time IS NOT NULL AND end_time >= ?1 AND end_time <= ?2",
            params![payload.start, payload.end],
            |row| {
                Ok(PomodoroSummary {
                    count: row.get(0)?,
                    focus_ms: row.get(1)?,
                })
            },
        )
        .optional()
        .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "summary today", e))?;
    Ok(row.unwrap_or(PomodoroSummary {
        count: 0,
        focus_ms: 0,
    }))
}

#[tauri::command]
pub fn pomodoro_summary_total(app: AppHandle) -> Result<PomodoroSummary, String> {
    let conn = schema::open_active_database(&app)?;
    let row = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions WHERE end_time IS NOT NULL",
            [],
            |row| Ok(PomodoroSummary { count: row.get(0)?, focus_ms: row.get(1)? }),
        )
        .optional()
        .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "summary total", e))?;
    Ok(row.unwrap_or(PomodoroSummary {
        count: 0,
        focus_ms: 0,
    }))
}

#[tauri::command]
pub fn pomodoro_summary_daily(
    app: AppHandle,
    payload: PomodoroDailySummaryPayload,
) -> Result<Vec<PomodoroDailySummary>, String> {
    let conn = schema::open_active_database(&app)?;
    let mut result = vec![];
    for &day_start in &payload.day_starts {
        let day_end = day_start + 24 * 60 * 60 * 1000 - 1;
        let (count, focus_ms) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions \
                 WHERE end_time IS NOT NULL AND end_time >= ?1 AND end_time <= ?2",
                params![day_start, day_end],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .unwrap_or((0, 0));
        result.push(PomodoroDailySummary {
            day_start,
            count,
            focus_ms,
        });
    }
    Ok(result)
}

pub(crate) fn summary_by_target_in_conn(
    conn: &Connection,
    target: &PomodoroBindTarget,
) -> Result<PomodoroSummary, String> {
    let row = match target {
        PomodoroBindTarget::Todo { todo_id } => conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions \
                 WHERE end_time IS NOT NULL AND bound_todo_id = ?1",
                params![todo_id],
                |row| {
                    Ok(PomodoroSummary {
                        count: row.get(0)?,
                        focus_ms: row.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "summary by todo", e))?,
        PomodoroBindTarget::Event { event_id } => {
            // 若日程由待办投影而来，汇总同时覆盖从待办页或从日程页发起的专注记录且不重复计数
            let linked_todo_id: Option<i64> = conn
                .query_row(
                    "SELECT todo_item_id FROM calendar_event WHERE id = ?1",
                    params![event_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "lookup event todo", e))?
                .flatten()
                .filter(|id| *id > 0);
            match linked_todo_id {
                Some(todo_id) => conn
                    .query_row(
                        "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions \
                         WHERE end_time IS NOT NULL AND (bound_event_id = ?1 OR bound_todo_id = ?2)",
                        params![event_id, todo_id],
                        |row| {
                            Ok(PomodoroSummary {
                                count: row.get(0)?,
                                focus_ms: row.get(1)?,
                            })
                        },
                    )
                    .optional()
                    .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "summary by event", e))?,
                None => conn
                    .query_row(
                        "SELECT COUNT(*), COALESCE(SUM(focus_ms), 0) FROM pomodoro_sessions \
                         WHERE end_time IS NOT NULL AND bound_event_id = ?1",
                        params![event_id],
                        |row| {
                            Ok(PomodoroSummary {
                                count: row.get(0)?,
                                focus_ms: row.get(1)?,
                            })
                        },
                    )
                    .optional()
                    .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "summary by event", e))?,
            }
        }
    };
    Ok(row.unwrap_or(PomodoroSummary {
        count: 0,
        focus_ms: 0,
    }))
}

#[tauri::command]
pub fn pomodoro_summary_by_target(
    app: AppHandle,
    payload: PomodoroSummaryByTargetPayload,
) -> Result<PomodoroSummary, String> {
    let conn = schema::open_active_database(&app)?;
    summary_by_target_in_conn(&conn, &payload.target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_by_target_aggregates_todo_and_event_without_double_count() {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO calendar (id, create_time, update_time, title, color, archived) VALUES (1, 1, 1, '工作', '#000', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO calendar_event (id, create_time, update_time, calendar_id, title, start_date, todo_item_id)
             VALUES (10, 1, 1, 1, '发版准备', 1000, 7)",
            [],
        )
        .unwrap();
        // 两条已结束会话：一条只绑 todo=7，一条从日程发起同时带 event=10 & todo=7；外加一条未结束的应被排除
        conn.execute(
            "INSERT INTO pomodoro_sessions (preset_id, start_time, end_time, focus_ms, status, create_time, update_time, bound_event_id, bound_todo_id, bound_title)
             VALUES (1, 1, 100, 1500000, 'completed', 1, 100, NULL, 7, '发版准备'),
                    (1, 200, 300, 900000, 'completed', 200, 300, 10, 7, '发版准备'),
                    (1, 400, NULL, 600000, 'running', 400, 400, 10, 7, '发版准备')",
            [],
        )
        .unwrap();
        let todo_sum =
            summary_by_target_in_conn(&conn, &PomodoroBindTarget::Todo { todo_id: 7 }).unwrap();
        assert_eq!(todo_sum.count, 2);
        assert_eq!(todo_sum.focus_ms, 2_400_000);

        let event_sum =
            summary_by_target_in_conn(&conn, &PomodoroBindTarget::Event { event_id: 10 }).unwrap();
        assert_eq!(event_sum.count, 2);
        assert_eq!(event_sum.focus_ms, 2_400_000);
    }
}
