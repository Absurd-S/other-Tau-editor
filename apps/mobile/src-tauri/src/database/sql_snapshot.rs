use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value[field]
        .as_str()
        .ok_or_else(|| format!("SQL恢复规则缺少{field}"))
}
fn strings(value: &Value) -> Result<Vec<&str>, String> {
    value
        .as_array()
        .ok_or("SQL恢复规则字段无效")?
        .iter()
        .map(|value| value.as_str().ok_or_else(|| "SQL恢复规则列名无效".into()))
        .collect()
}
fn target<'a>(reference: &'a Value, row: &Value) -> Result<Option<&'a str>, String> {
    if let Some(discriminator) = reference["discriminator"].as_str() {
        let key = row[discriminator].as_str().ok_or("SQL恢复类型无效")?;
        let variant = reference["variants"]
            .get(key)
            .ok_or("SQL恢复目标类型未声明")?;
        if variant.is_null() {
            return Ok(None);
        }
        return variant
            .as_str()
            .map(Some)
            .ok_or_else(|| "SQL恢复目标无效".into());
    }
    Ok(Some(text(reference, "table")?))
}
fn allocate(
    conn: &Connection,
    table: &Value,
    source: &str,
    previous: &Value,
) -> Result<Value, String> {
    if previous.is_string() {
        return Ok(json!(uuid::Uuid::new_v4().to_string()));
    }
    let column = strings(&table["primaryKey"])?;
    if column.len() != 1 || previous.as_i64().is_none() {
        return Err("SQL恢复缺少单一编号".into());
    }
    let name = text(table, "name")?;
    let id:i64=conn.query_row(&format!("SELECT MAX(COALESCE((SELECT MAX({}) FROM {}),0),COALESCE((SELECT seq FROM sqlite_sequence WHERE name=?1),0),COALESCE((SELECT seq FROM sqlite_sequence WHERE name=?2),0))+1",quoted(column[0]),quoted(source)),params![source,name],|row|row.get(0)).map_err(|error|error.to_string())?;
    if id <= 0 || previous.as_i64() == Some(id) {
        return Err("SQL恢复必须分配新编号".into());
    }
    for name in [source, name] {
        conn.execute(
            "UPDATE sqlite_sequence SET seq=?1 WHERE name=?2",
            params![id, name],
        )
        .map_err(|error| error.to_string())?;
        conn.execute("INSERT INTO sqlite_sequence(name,seq) SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name=?1)",params![name,id]).map_err(|error|error.to_string())?;
    }
    Ok(json!(id))
}

pub(crate) fn rekey(
    conn: &Connection,
    before: &Value,
    after: &Value,
    aliases: &[(&str, &str)],
    identities: &[&str],
) -> Result<(Value, Vec<Value>), String> {
    let hash: Option<String> = conn
        .query_row(
            "SELECT profile_hash FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some(hash) = hash else {
        return Ok((before.clone(), vec![]));
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM schema_meta WHERE key=?1",
            [format!("replica:profile:{hash}")],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let profile: Value = serde_json::from_str(&raw.ok_or("同步存储规则尚未就绪，恢复原件保留")?)
        .map_err(|_| "同步存储规则损坏")?;
    if profile["hash"].as_str() != Some(hash.as_str()) {
        return Err("同步存储规则与当前资料库不符".into());
    }
    let tables: BTreeMap<_, _> = profile["tables"]
        .as_array()
        .ok_or("同步规则缺少表")?
        .iter()
        .map(|table| Ok((text(table, "name")?.to_owned(), table)))
        .collect::<Result<_, String>>()?;
    let canonical = |name: &str| {
        aliases
            .iter()
            .find(|(source, _)| *source == name)
            .map(|(_, name)| *name)
            .unwrap_or(name)
            .to_owned()
    };
    let mut rows = before.as_object().ok_or("恢复行无效")?.clone();
    rows.retain(|name, _| tables.contains_key(&canonical(name)));
    let original = rows.clone();
    let mut mapped = Vec::<Value>::new();
    loop {
        let count = mapped.len();
        for (source, list) in &original {
            let name = canonical(source);
            let table = tables[&name];
            if identities.contains(&source.as_str()) {
                continue;
            }
            let primary = strings(&table["primaryKey"])?;
            if primary.len() != 1 {
                continue;
            }
            for row in list.as_array().ok_or("恢复行列表无效")? {
                let previous = &row[primary[0]];
                if after[source]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item[primary[0]] == *previous)
                    || mapped
                        .iter()
                        .any(|item| item["table"] == name && item["previousId"] == *previous)
                {
                    continue;
                }
                let identity = text(table, "identity")?;
                let mut changed = identity == "allocated";
                if identity == "keyed" {
                    let keys = strings(&table["keyFields"])?;
                    for field in table["fields"].as_array().ok_or("恢复字段无效")? {
                        if !keys.contains(&text(field, "id")?) || field["reference"].is_null() {
                            continue;
                        }
                        let reference = &field["reference"];
                        let columns = strings(&field["columns"])?;
                        if columns.iter().all(|column| row.get(*column).is_none()) {
                            continue;
                        }
                        let Some(target) = target(reference, row)? else {
                            continue;
                        };
                        let target_table = tables.get(target).ok_or("恢复目标未声明")?;
                        let key = strings(&target_table["primaryKey"])?;
                        let target_columns = strings(&reference["columns"])?;
                        if columns.len() != target_columns.len()
                            || columns.iter().any(|column| row.get(*column).is_none())
                        {
                            return Err("SQL恢复引用列不完整".into());
                        }
                        if key.len() == 1 {
                            if let Some(index) =
                                target_columns.iter().position(|column| *column == key[0])
                            {
                                changed |= mapped.iter().any(|item| {
                                    item["table"] == target
                                        && item["previousId"] == row[columns[index]]
                                });
                            }
                        }
                    }
                }
                if changed {
                    mapped.push(json!({"table":name,"id":allocate(conn,table,source,previous)?,"previousId":previous,"identity":identity}));
                }
            }
        }
        if count == mapped.len() {
            break;
        }
    }
    if mapped.is_empty() {
        return Ok((before.clone(), mapped));
    }
    for (source, list) in &mut rows {
        let name = canonical(source);
        let primary = strings(&tables[&name]["primaryKey"])?;
        if primary.len() != 1 {
            continue;
        }
        for row in list.as_array_mut().ok_or("恢复行列表无效")? {
            if let Some(change) = mapped
                .iter()
                .find(|item| item["table"] == name && item["previousId"] == row[primary[0]])
            {
                row[primary[0]] = change["id"].clone()
            }
        }
    }
    let limit = rows
        .values()
        .filter_map(Value::as_array)
        .map(Vec::len)
        .sum::<usize>();
    for _ in 0..=limit {
        let previous = rows.clone();
        for (source, list) in &mut rows {
            let table = tables[&canonical(source)];
            for (index, row) in list
                .as_array_mut()
                .ok_or("恢复行列表无效")?
                .iter_mut()
                .enumerate()
            {
                let old = &original[source][index];
                for field in table["fields"].as_array().ok_or("恢复字段无效")? {
                    let reference = &field["reference"];
                    if reference.is_null() {
                        continue;
                    }
                    let columns = strings(&field["columns"])?;
                    if columns.iter().all(|column| old.get(*column).is_none()) {
                        continue;
                    }
                    let Some(target) = target(reference, old)? else {
                        continue;
                    };
                    let target_table = tables.get(target).ok_or("恢复目标未声明")?;
                    let target_columns = strings(&reference["columns"])?;
                    if columns.len() != target_columns.len()
                        || columns.iter().any(|column| old.get(*column).is_none())
                    {
                        return Err("SQL恢复引用列不完整".into());
                    }
                    let primary = strings(&target_table["primaryKey"])?;
                    if primary.len() == 1 {
                        if let Some(slot) = target_columns
                            .iter()
                            .position(|column| *column == primary[0])
                        {
                            if let Some(change) = mapped.iter().find(|item| {
                                item["table"] == target && item["previousId"] == old[columns[slot]]
                            }) {
                                row[columns[slot]] = change["id"].clone()
                            }
                        }
                    }
                    if target_columns.len() > 1 {
                        for (parent, parents) in &original {
                            if canonical(parent) != target {
                                continue;
                            }
                            if let Some(index) = parents
                                .as_array()
                                .ok_or("恢复目标行无效")?
                                .iter()
                                .position(|candidate| {
                                    target_columns.iter().zip(&columns).all(|(target, column)| {
                                        candidate
                                            .get(*target)
                                            .is_some_and(|value| value == &old[*column])
                                    })
                                })
                            {
                                for (target, column) in target_columns.iter().zip(&columns) {
                                    row[*column] = previous[parent][index][*target].clone()
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }
        if rows == previous {
            return Ok((Value::Object(rows), mapped));
        }
    }
    Err("恢复引用不能稳定映射，原件保留".into())
}
