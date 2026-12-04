use rusqlite::{params, Connection};
use serde_json::Value;
pub(super) fn prepare_bindings(
    conn: &Connection,
    content: &mut Value,
    contracts: &Value,
) -> Result<(), String> {
    fn visit(conn: &Connection, node: &mut Value, contracts: &Value) -> Result<(), String> {
        if let Some(nodes) = node.as_array_mut() {
            for node in nodes {
                visit(conn, node, contracts)?;
            }
            return Ok(());
        }
        let contract = node["tauContract"]
            .as_str()
            .and_then(|id| contracts.get(id));
        if node["type"] == "check-list-item"
            && contract.is_some_and(|c| c["owner"] == "tau.check-list-item")
            && node["taskGroup"].is_object()
        {
            let binding = &node["taskGroup"];
            if binding["unresolved"] != true && !binding["reference"].is_object() {
                let reference = if let (Some(id), Some(birth)) =
                    (binding["id"].as_i64(), binding["createdAt"].as_i64())
                {
                    super::content_contracts::entity_reference(conn, "todo-group", id, birth)?
                } else {
                    None
                };
                if let Some(reference) = reference {
                    node["taskGroup"]["reference"] = reference;
                } else {
                    node["taskGroup"]["reference"] = Value::Null;
                    node["taskGroup"]["unresolved"] = Value::Bool(true);
                }
            }
        }
        if let Some(nodes) = node.get_mut("children") {
            visit(conn, nodes, contracts)?;
        }
        Ok(())
    }
    visit(conn, content, contracts)
}

fn bound_group_id(conn: &Connection, binding: &Value) -> Result<Option<i64>, String> {
    use rusqlite::OptionalExtension;
    if binding["unresolved"] == true {
        return Ok(None);
    }
    if let Some(reference) = binding.get("reference").filter(|value| value.is_object()) {
        if reference["kind"] != "todo-group" {
            return Ok(None);
        }
        return conn.query_row("SELECT g.id FROM todo_group g JOIN entity_identities e ON e.local_id=g.id AND e.created_at=g.create_time JOIN library_identity l ON l.id=1 WHERE e.entity_kind='todo-group' AND e.entity_id=?1 AND l.source_id=?2 AND e.retired_at IS NULL AND g.is_archived=0", params![reference["entityId"].as_str(), reference["sourceId"].as_str()], |r| r.get(0)).optional().map_err(sql_error);
    }
    let Some(id) = binding["id"].as_i64() else {
        return Ok(None);
    };
    conn.query_row("SELECT id FROM todo_group WHERE id=?1 AND is_archived=0 AND (?2 IS NULL OR create_time=?2)", params![id,binding["createdAt"].as_i64()], |r| r.get(0)).optional().map_err(sql_error)
}
fn sql_error(error: rusqlite::Error) -> String {
    error.to_string()
}
pub(super) fn parse(
    conn: &Connection,
    node: &Value,
) -> Result<(String, Option<String>, Option<String>, Option<String>), String> {
    let text = text(&node["children"][0]);
    let mut title = text.clone();
    let mut group = None;
    let binding = &node["taskGroup"];
    if let Some(token) = binding["token"].as_str() {
        if bound_group_id(conn, binding)?.is_some() && title.contains(token) {
            group = Some(token.to_owned());
        }
    }
    let unresolved_binding = (binding["reference"].is_object() || binding["unresolved"] == true)
        && binding["token"]
            .as_str()
            .is_some_and(|token| title.contains(token));
    if group.is_none() && !unresolved_binding {
        let mut stmt=conn.prepare("SELECT title FROM (SELECT title FROM todo_group WHERE is_archived=0 UNION SELECT n.title FROM doc_task_group_names n JOIN todo_group g ON g.id=n.group_id AND g.create_time=n.group_created_at WHERE g.is_archived=0) ORDER BY length(title) DESC").map_err(sql_error)?;
        for name in stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(sql_error)?
        {
            let token = format!("#{}", name.map_err(sql_error)?);
            if title.contains(&token) {
                group = Some(token);
                break;
            }
        }
    }
    if let Some(token) = &group {
        title = title.replacen(token, " ", 1);
    }
    static DATE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern=DATE.get_or_init(||regex::Regex::new(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日").expect("固定日期模式有效"));
    let anchor = &node["taskDateAnchor"];
    let hint = pattern
        .find(&title)
        .map(|value| value.as_str().to_owned())
        .or_else(|| {
            anchor["hint"]
                .as_str()
                .filter(|hint| title.contains(hint))
                .map(str::to_owned)
        });
    let due = if let Some(hint) = &hint {
        let parsed = if hint.contains('T') {
            chrono::DateTime::parse_from_rfc3339(hint).ok().map(|date| {
                date.with_timezone(&chrono::Utc)
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            })
        } else {
            ["%Y-%m-%d", "%Y/%m/%d", "%Y年%m月%d日"]
                .iter()
                .find_map(|format| chrono::NaiveDate::parse_from_str(hint, format).ok())
                .map(|date| date.format("%Y-%m-%d").to_string())
                .or_else(|| {
                    anchor["date"].as_str().and_then(|date| {
                        chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                            .ok()
                            .map(|_| date.to_owned())
                    })
                })
        };
        title = title.replacen(hint, " ", 1);
        parsed
    } else {
        None
    };
    Ok((
        title.split_whitespace().collect::<Vec<_>>().join(" "),
        group,
        hint,
        due,
    ))
}

pub(super) fn group_id(
    conn: &Connection,
    node: &Value,
    token: Option<&str>,
) -> Result<Option<i64>, String> {
    use rusqlite::OptionalExtension;
    let Some(token) = token else {
        return Ok(None);
    };
    let binding = &node["taskGroup"];
    if binding["token"] == token {
        let target = bound_group_id(conn, binding)?;
        if target.is_some() || binding["reference"].is_object() || binding["unresolved"] == true {
            return Ok(target);
        }
    }
    conn.query_row("SELECT id FROM (SELECT id,title,0 AS priority FROM todo_group WHERE is_archived=0 UNION ALL SELECT g.id,n.title,1 FROM doc_task_group_names n JOIN todo_group g ON g.id=n.group_id AND g.create_time=n.group_created_at WHERE g.is_archived=0) WHERE '#'||title=?1 ORDER BY priority,id LIMIT 1",[token],|r|r.get::<_,i64>(0)).optional().map_err(sql_error)
}

fn text(node: &Value) -> String {
    if let Some(value) = node["text"].as_str() {
        return value.to_owned();
    }
    node["children"]
        .as_array()
        .into_iter()
        .flatten()
        .map(text)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn formatted_leaves_do_not_insert_spaces_into_group_or_date_tokens() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(7,'工作',1,1)",
            [],
        )
        .unwrap();
        let node = serde_json::json!({"children":[{"type":"paragraph","children":[{"text":"原","bold":true},{"text":"任务 #工"},{"text":"作 2026-10-28","italic":true}]}]});
        let parsed = parse(&conn, &node).unwrap();
        assert_eq!(parsed.0, "原任务");
        assert_eq!(parsed.1.as_deref(), Some("#工作"));
        assert_eq!(parsed.3.as_deref(), Some("2026-10-28"));
    }
    #[test]
    fn stable_group_binding_survives_local_remapping_and_rejects_reused_name() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute_batch("INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO todo_group(id,title,create_time,update_time)VALUES(7,'工作',1,1),(42,'原工作改名',1,1);INSERT INTO entity_identities(entity_kind,entity_id,local_id,created_at)VALUES('todo-group','new',7,1),('todo-group','original',42,1);").unwrap();
        let node = serde_json::json!({"taskGroup":{"id":7,"token":"#工作","createdAt":1,"reference":{"sourceId":"library","kind":"todo-group","entityId":"original"}},"children":[{"children":[{"text":"处理 #工作"}]}]});
        let parsed = parse(&conn, &node).unwrap();
        assert_eq!(
            group_id(&conn, &node, parsed.1.as_deref()).unwrap(),
            Some(42)
        );
        conn.execute("DELETE FROM todo_group WHERE id=42", [])
            .unwrap();
        assert_eq!(parse(&conn, &node).unwrap().1, None);
        assert_eq!(group_id(&conn, &node, Some("#工作")).unwrap(), None);
    }
    #[test]
    fn legacy_binding_preparation_keeps_original_coordinates_and_does_not_guess_missing_birth() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time)VALUES(7,'工作',1,1)",
            [],
        )
        .unwrap();
        let contracts = serde_json::json!({"check":{"owner":"tau.check-list-item"}});
        let mut nodes = serde_json::json!([{"type":"check-list-item","tauContract":"check","taskGroup":{"id":7,"createdAt":1,"token":"#工作"},"children":[]},{"type":"check-list-item","tauContract":"check","taskGroup":{"id":7,"token":"#旧工作"},"children":[]}]);
        prepare_bindings(&conn, &mut nodes, &contracts).unwrap();
        assert_eq!(nodes[0]["taskGroup"]["id"], 7);
        assert_eq!(nodes[0]["taskGroup"]["reference"]["kind"], "todo-group");
        assert_eq!(nodes[1]["taskGroup"]["id"], 7);
        assert_eq!(nodes[1]["taskGroup"]["token"], "#旧工作");
        assert_eq!(nodes[1]["taskGroup"]["unresolved"], true);
        let prepared = nodes.clone();
        prepare_bindings(&conn, &mut nodes, &contracts).unwrap();
        assert_eq!(nodes, prepared);
    }
}
