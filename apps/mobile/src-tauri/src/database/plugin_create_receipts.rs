use super::recovery_rows::canonical_json;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(super) struct Receipt {
    pub hash: String,
    pub entity: String,
    pub id: i64,
    pub created: i64,
    pub operation: String,
    pub retired: bool,
    pub input: Option<Value>,
}
pub(super) fn read(conn: &Connection, plugin: &str, key: &str) -> Result<Option<Receipt>, String> {
    let row = conn.query_row("SELECT input_hash,entity,entity_id,created_at,operation_id,retired,input_value FROM plugin_create_receipts WHERE plugin_id=?1 AND request_id=?2",params![plugin,key],|r|Ok((Receipt{hash:r.get(0)?,entity:r.get(1)?,id:r.get(2)?,created:r.get(3)?,operation:r.get(4)?,retired:r.get(5)?,input:None},r.get::<_,Option<String>>(6)?))).optional().map_err(|e|e.to_string())?;
    row.map(|(mut saved, input)| {
        saved.input = input
            .map(|input| {
                serde_json::from_str::<Value>(&input)
                    .map_err(|e| e.to_string())
                    .and_then(|value| {
                        value
                            .get("input")
                            .cloned()
                            .ok_or_else(|| "创建回执参数无效".into())
                    })
            })
            .transpose()?;
        Ok(saved)
    })
    .transpose()
}
pub(super) fn matches(saved: &Receipt, input: Option<&Value>, hash: &str) -> bool {
    match (saved.input.as_ref(), input) {
        (Some(before), Some(after)) => before == after,
        _ => saved.hash == hash,
    }
}
pub(super) fn exists(conn: &Connection, saved: &Receipt) -> Result<bool, String> {
    if saved.retired {
        return Ok(false);
    }
    let table = match saved.entity.as_str() {
        "todo" => "todo_item",
        "event" => "calendar_event",
        "todo-list" => "todo_group",
        "calendar" => "calendar",
        _ => return Err("创建回执类型无效".into()),
    };
    conn.query_row(
        &format!("SELECT 1 FROM {table} WHERE id=?1 AND create_time=?2"),
        params![saved.id, saved.created],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|v| v.is_some())
    .map_err(|e| e.to_string())
}
pub(super) fn save(
    conn: &Connection,
    plugin: &str,
    key: &str,
    saved: &Receipt,
) -> Result<(), String> {
    let (input, contract) = if let Some(input) = &saved.input {
        if !input.is_object() {
            return Err("创建回执参数无效".into());
        }
        let mut references = match saved.entity.as_str() {
            "todo" => {
                json!([{"path":["input","listId"],"kind":"todo-list"},{"path":["input","parentId"],"kind":"todo"}])
            }
            "event" => json!([{"path":["input","calendarId"],"kind":"calendar"}]),
            "todo-list" | "calendar" => json!([]),
            _ => return Err("创建回执类型无效".into()),
        };
        if ["todo", "event"].contains(&saved.entity.as_str()) {
            references.as_array_mut().unwrap().push(json!({"path":["input",if saved.entity == "todo" {"description"} else {"notes"},"copyOf"],"kind":"content"}));
        }
        (
            Some(canonical_json(
                &json!({"entity":saved.entity,"input":input}),
            )),
            Some(super::plugin_storage::declaration(
                &json!({"version":1,"references":references}),
            )?),
        )
    } else {
        (None, None)
    };
    conn.execute("INSERT INTO plugin_create_receipts(plugin_id,request_id,input_hash,entity,entity_id,created_at,operation_id,retired,input_value,input_contract) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![plugin,key,saved.hash,saved.entity,saved.id,saved.created,saved.operation,saved.retired,input,contract]).map_err(|e|e.to_string())?;
    Ok(())
}
