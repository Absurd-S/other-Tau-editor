use super::recovery_rows::{canonical_json, RecoveryRowStore};
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(super) fn declaration_required(conn: &Connection) -> Result<bool, String> {
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state')", [], |row| row.get(0)).map_err(|e|e.to_string())?;
    if !exists {
        return Ok(false);
    }
    conn.query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
        row.get(0)
    })
    .map_err(|e| e.to_string())
}

pub(super) fn assert_declaration(
    conn: &Connection,
    incoming: Option<&Value>,
) -> Result<(), String> {
    if incoming.is_none_or(Value::is_null) && declaration_required(conn)? {
        return Err("PLUGIN_STORAGE_DECLARATION_REQUIRED: 此资料库已启用自动同步，请在插件页更新或启用插件完成存储声明迁移；当前旧版本只可读取".into());
    }
    Ok(())
}

pub(super) fn assert_mutation(
    conn: &Connection,
    current: Option<&str>,
    incoming: Option<&Value>,
) -> Result<(), String> {
    assert_declaration(conn, incoming)?;
    if declaration_required(conn)? {
        assert_version(current, incoming)?;
    }
    Ok(())
}

pub(super) fn readiness(conn: &Connection) -> Result<Value, String> {
    let mut statement = conn
        .prepare(include_str!(
            "../../../../../packages/db-schema/src/plugin-storage-readiness.sql"
        ))
        .map_err(|e| e.to_string())?;
    let rows=statement.query_map([], |row| {
        let mut item=json!({"pluginId":row.get::<_,String>(0)?,"entities":row.get::<_,i64>(1)?,"records":row.get::<_,i64>(2)?,"operations":row.get::<_,i64>(3)?,"total":row.get::<_,i64>(4)?});
        if row.get::<_,bool>(5)? { item["localReadOnly"]=json!(true); }
        Ok(item)
    }).map_err(|e|e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|_|"PLUGIN_STORAGE_READINESS_INVALID: 插件存储预检材料无效，原数据保留".to_string())?;
    Ok(json!({"declarationRequired": declaration_required(conn)?,"undeclared":rows}))
}

pub(super) fn confirm_readonly(tx: &Transaction<'_>, plugins: &[String]) -> Result<(), String> {
    if declaration_required(tx)? {
        return Err("PLUGIN_STORAGE_SELECTION_INVALID: 已启用资料库不能更换首次准备选择".into());
    }
    let ready = readiness(tx)?;
    let pending: std::collections::HashSet<&str> = ready["undeclared"]
        .as_array()
        .ok_or("插件准备清单无效")?
        .iter()
        .filter_map(|item| item["pluginId"].as_str())
        .collect();
    let mut selected = plugins.to_vec();
    selected.sort();
    selected.dedup();
    if selected.len() != plugins.len()
        || selected.iter().any(|id| {
            id.is_empty() || id.encode_utf16().count() > 128 || !pending.contains(id.as_str())
        })
    {
        return Err("PLUGIN_STORAGE_SELECTION_INVALID: 插件准备清单已变化，请刷新".into());
    }
    tx.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES('replica_plugin_local_readonly',?1,0) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",[serde_json::to_string(&selected).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;
    Ok(())
}

pub(super) fn revision(fields: &[&str]) -> String {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update(format!("{}:", field.len()).as_bytes());
        hash.update(field.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

fn location(scope: &Value) -> Result<(&'static str, &'static str, &'static str, &str), String> {
    let name = scope["name"]
        .as_str()
        .filter(|name| !name.is_empty() && name.len() <= 128)
        .ok_or("插件存储范围无效")?;
    if !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'_' | b'-'))
    {
        return Err("插件存储范围无效".into());
    }
    match scope["type"].as_str() {
        Some("entity") => Ok(("plugin_entities", "kind", "meta", name)),
        Some("record") => Ok(("plugin_records", "collection", "data", name)),
        _ => Err("插件存储范围无效".into()),
    }
}

struct StoredLocation {
    table: &'static str,
    selector: String,
    field: String,
    storage: String,
    logical_key: String,
    condition: String,
    prefix: &'static str,
}
fn storage_locations(scope: &Value) -> Result<Vec<StoredLocation>, String> {
    let (table, selector, field, _) = location(scope)?;
    let mut locations = vec![StoredLocation {
        table,
        selector: selector.into(),
        field: field.into(),
        storage: "storage_contract".into(),
        logical_key: if table == "plugin_entities" {
            "\"key\""
        } else {
            "NULL"
        }
        .into(),
        condition: "1".into(),
        prefix: "",
    }];
    if table == "plugin_entities" {
        let field = |name: &str| {
            format!("json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{{}}' END,'$.row.{name}')")
        };
        locations.push(StoredLocation {
            table: "plugin_operations",
            selector: field("kind"),
            field: field("meta"),
            storage: field("storage_contract"),
            logical_key: field("key"),
            condition: format!(
                "entity='plugin-entity' AND action='delete' AND {}=plugin_id",
                field("plugin_id")
            ),
            prefix: "operation:",
        });
    }
    Ok(locations)
}

pub(super) fn declaration(value: &Value) -> Result<String, String> {
    let object = value.as_object().ok_or("插件存储声明无效")?;
    let version = object
        .get("version")
        .map(|value| value.as_u64().ok_or("插件存储版本无效"))
        .transpose()?
        .unwrap_or(1);
    if version == 0 || version > 9_007_199_254_740_991 {
        return Err("插件存储版本无效".into());
    }
    let empty = Vec::new();
    let references = object
        .get("references")
        .map(|value| value.as_array().ok_or("插件存储引用无效"))
        .transpose()?
        .unwrap_or(&empty);
    let resources = object
        .get("resources")
        .map(|value| value.as_array().ok_or("插件存储资源无效"))
        .transpose()?
        .unwrap_or(&empty);
    if references.len() > 32 || resources.len() > 16 {
        return Err("插件存储声明过多".into());
    }
    for reference in references {
        let path = reference["path"]
            .as_array()
            .filter(|path| !path.is_empty() && path.len() <= 16)
            .ok_or("插件引用路径无效")?;
        if reference["kind"].as_str().is_none()
            || path.iter().any(|part| {
                part.as_str().is_none_or(|part| {
                    part.is_empty() || ["__proto__", "constructor", "prototype"].contains(&part)
                })
            })
        {
            return Err("插件引用声明无效".into());
        }
    }
    for resource in resources {
        if resource["path"].as_str().is_none_or(str::is_empty)
            || !["image", "video", "audio", "file"]
                .contains(&resource["kind"].as_str().unwrap_or(""))
        {
            return Err("插件资源声明无效".into());
        }
    }
    Ok(canonical_json(
        &json!({"version":version,"references":references,"resources":resources}),
    ))
}

pub(super) fn assert_version(
    current: Option<&str>,
    incoming: Option<&Value>,
) -> Result<(), String> {
    let Some(incoming) = incoming else {
        return if current.is_some() {
            Err("插件未声明当前数据版本，原值保留".into())
        } else {
            Ok(())
        };
    };
    let next = declaration(incoming)?;
    let current = current.ok_or("插件旧值尚未迁移")?;
    let previous: Value = serde_json::from_str(current).map_err(|_| "插件旧存储声明损坏")?;
    if declaration(&previous)? != next {
        return Err("插件存储声明已变化，请先完成插件提供的迁移".into());
    }
    Ok(())
}

fn key(table: &str, id: &str) -> Result<SqlValue, String> {
    if table != "plugin_records" {
        Ok(SqlValue::Integer(
            id.parse::<i64>().map_err(|_| "插件实体编号无效")?,
        ))
    } else {
        Ok(SqlValue::Text(id.into()))
    }
}

pub(super) fn source(conn: &Connection) -> Result<String, String> {
    let tx = super::capture::transaction(conn).map_err(|error| error.to_string())?;
    let source = super::content_contracts::ensure_source(&tx, super::common::now_millis())?
        .ok_or("插件资料来源缺失")?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(source)
}

pub(super) fn pending(
    conn: &Connection,
    source: &str,
    plugin: &str,
    scope: &Value,
    version: u64,
) -> Result<Value, String> {
    let (_, _, _, name) = location(scope)?;
    let locations = storage_locations(scope)?;
    if version == 0 || version > 9_007_199_254_740_991 {
        return Err("插件存储版本无效".into());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let allowed: Vec<_> = locations.iter().map(|location| location.table).collect();
    let originals = RecoveryRowStore::new(&tx, source, &allowed)?;
    let mut rows = Vec::new();
    let encoding: String = tx
        .query_row("PRAGMA encoding", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    for location in locations {
        let table = location.table;
        let selector = location.selector;
        let field = location.field;
        let stored = location.storage;
        let sql = format!("SELECT CAST(id AS TEXT),CAST({field} AS BLOB),{stored},{} FROM {table}
            WHERE {} AND plugin_id=?1 AND {selector}=?2 AND ({stored} IS NULL OR
            CASE WHEN json_valid({stored}) THEN COALESCE(json_extract({stored},'$.version'),0) ELSE 0 END<>?3) ORDER BY id LIMIT ?4",location.logical_key,location.condition);
        let values = tx
            .prepare(&sql)
            .map_err(|error| error.to_string())?
            .query_map(params![plugin, name, version, 64 - rows.len()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        for (id, bytes, stored, logical_key) in values {
            let raw = if encoding == "UTF-8" {
                String::from_utf8(bytes).map_err(|_| "插件原文本编码无效，原行保留")?
            } else {
                if bytes.len() % 2 != 0 {
                    return Err("插件原文本编码无效，原行保留".into());
                }
                let units: Vec<u16> = bytes
                    .chunks_exact(2)
                    .map(|pair| {
                        if encoding == "UTF-16le" {
                            u16::from_le_bytes([pair[0], pair[1]])
                        } else {
                            u16::from_be_bytes([pair[0], pair[1]])
                        }
                    })
                    .collect();
                String::from_utf16(&units).map_err(|_| "插件原文本编码无效，原行保留")?
            };
            let version = match stored {
                None => 0,
                Some(stored) => {
                    let parsed: Value =
                        serde_json::from_str(&stored).map_err(|_| "插件旧声明损坏，原行保留")?;
                    let normalized: Value = serde_json::from_str(&declaration(&parsed)?)
                        .map_err(|error| error.to_string())?;
                    normalized["version"].as_u64().ok_or("插件旧声明版本无效")?
                }
            };
            let mut row = json!({"id":format!("{}{id}",location.prefix),"raw":raw,"version":version,"revision":originals.fingerprint(table,&[key(table,&id)?])?});
            if let Some(key) = logical_key {
                row["key"] = json!(key);
            }
            rows.push(row);
        }
    }
    Ok(json!(rows))
}

pub(super) fn commit_captured(
    conn: &Connection,
    source: &str,
    plugin: &str,
    request: &Value,
) -> Result<Value, String> {
    let tx =
        super::capture::transaction_with_behavior(conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
    let before = crate::database::plugin_events::head(&tx)?;
    let result = commit(&tx, source, plugin, request)?;
    crate::database::plugin_events::mark_plugin(&tx, plugin, before)?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(result)
}

pub(super) fn commit(
    tx: &Transaction<'_>,
    source: &str,
    plugin: &str,
    request: &Value,
) -> Result<Value, String> {
    let (_, _, _, name) = location(&request["scope"])?;
    let locations = storage_locations(&request["scope"])?;
    let storage = declaration(&request["declaration"])?;
    let declaration: Value = serde_json::from_str(&storage).map_err(|error| error.to_string())?;
    let version = declaration["version"].as_u64().ok_or("插件存储版本无效")?;
    let updates = request["updates"]
        .as_array()
        .filter(|updates| !updates.is_empty() && updates.len() <= 64)
        .ok_or("插件迁移页无效")?;
    let allowed: Vec<_> = locations.iter().map(|location| location.table).collect();
    let originals = RecoveryRowStore::new_local(tx, source, &allowed)?;
    let mut seen = std::collections::HashSet::new();
    for update in updates {
        let original = &update["original"];
        let migrated = &update["migrated"];
        let id = original["id"].as_str().ok_or("插件迁移编号无效")?;
        if !seen.insert(id) {
            return Err("插件迁移编号重复".into());
        }
        let location = locations
            .iter()
            .find(|location| !location.prefix.is_empty() && id.starts_with(location.prefix))
            .unwrap_or(&locations[0]);
        let table = location.table;
        let selector = &location.selector;
        let stored = &location.storage;
        let address = key(table, &id[location.prefix.len()..])?;
        let row = tx
            .query_row(
                &format!(
                    "SELECT plugin_id,{selector},{stored} FROM {table} WHERE {} AND id=?1",
                    location.condition
                ),
                [&address],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|error| error.to_string())?
            .ok_or("插件迁移原行不存在")?;
        if row.0 != plugin || row.1 != name {
            return Err("插件迁移原行不属于当前范围".into());
        }
        if originals.fingerprint(table, std::slice::from_ref(&address))?
            != original["revision"].as_str().unwrap_or("")
        {
            return Err("插件旧值已变化，原资料保留".into());
        }
        let previous = match row.2 {
            None => 0,
            Some(stored) => serde_json::from_str::<Value>(&stored).map_err(|_| "插件原声明损坏")?
                ["version"]
                .as_u64()
                .unwrap_or(1),
        };
        if Some(previous) != original["version"].as_u64() || previous >= version {
            return Err("插件迁移不能降级或覆盖同一版本".into());
        }
        if !migrated["value"].is_object() {
            return Err("插件迁移结果必须是对象".into());
        }
        let value = canonical_json(&migrated["value"]);
        if value.encode_utf16().count() > 64 * 1024 {
            return Err("插件迁移结果超过64KB".into());
        }
        let logical_key = migrated
            .get("key")
            .map(|value| {
                value
                    .as_str()
                    .filter(|key| !key.is_empty() && key.encode_utf16().count() <= 200)
                    .ok_or("插件迁移逻辑键无效")
            })
            .transpose()?;
        if logical_key.is_some() && request["scope"]["type"] != "entity" {
            return Err("记录没有实体逻辑键".into());
        }
        originals.capture(
            table,
            std::slice::from_ref(&address),
            "plugin-storage-version",
            &format!(
                "{plugin}:{}:{name}",
                request["scope"]["type"].as_str().unwrap_or("")
            ),
        )?;
        if !location.prefix.is_empty() {
            tx.execute("UPDATE plugin_operations SET payload=json_set(payload,'$.row.meta',?1,'$.row.storage_contract',?2) WHERE id=?3",params![value,storage,address]).map_err(|error|error.to_string())?;
            if let Some(key) = logical_key {
                tx.execute("UPDATE plugin_operations SET payload=json_set(payload,'$.row.key',?1) WHERE id=?2",params![key,address]).map_err(|error|error.to_string())?;
            }
        } else if table == "plugin_entities" {
            let field = &location.field;
            tx.execute(&format!("UPDATE {table} SET {field}=?1,storage_contract=?2,\"key\"=COALESCE(?3,\"key\") WHERE id=?4"),params![value,storage,logical_key,address]).map_err(|error|error.to_string())?;
        } else {
            let field = &location.field;
            tx.execute(
                &format!("UPDATE {table} SET {field}=?1,storage_contract=?2 WHERE id=?3"),
                params![value, storage, address],
            )
            .map_err(|error| error.to_string())?;
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn undeclared_runtime_is_writable_before_enrollment_and_readonly_after_enrollment() {
        let mut conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        let request = json!({"method":"record.insert","id":"old","collection":"any","data":{"private":"local"}});
        {
            let tx = conn.transaction().unwrap();
            super::super::plugin_records::write(&tx, "legacy.alpha", &request).unwrap();
            tx.commit().unwrap();
        }
        let before = conn
            .query_row(
                "SELECT data FROM plugin_records WHERE id='old'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(
            readiness(&conn).unwrap(),
            json!({"declarationRequired":false,"undeclared":[{"pluginId":"legacy.alpha","entities":0,"records":1,"operations":0,"total":1}]})
        );
        {
            let tx = conn.transaction().unwrap();
            assert!(confirm_readonly(&tx, &["other".into()]).is_err());
            confirm_readonly(&tx, &["legacy.alpha".into()]).unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(
            readiness(&conn).unwrap()["undeclared"][0]["localReadOnly"],
            json!(true)
        );
        conn.execute_batch("INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',0,0,0,x'00',x'00')").unwrap();
        {
            let tx = conn.transaction().unwrap();
            assert!(confirm_readonly(&tx, &[]).is_err());
        }
        for request in [
            json!({"method":"record.insert","id":"new","collection":"any","data":{}}),
            json!({"method":"record.update","id":"old","collection":"any","data":{}}),
            json!({"method":"record.delete","id":"old","collection":"any"}),
        ] {
            let tx = conn.transaction().unwrap();
            assert!(
                super::super::plugin_records::write(&tx, "legacy.alpha", &request)
                    .unwrap_err()
                    .contains("PLUGIN_STORAGE_DECLARATION_REQUIRED")
            );
        }
        assert_eq!(
            conn.query_row(
                "SELECT data FROM plugin_records WHERE id='old'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            before
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM plugin_records", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let tx = conn.transaction().unwrap();
        super::super::plugin_records::write(&tx,"legacy.alpha",&json!({"method":"record.insert","id":"declared","collection":"any","storage":{"version":1},"data":{}})).unwrap();
        super::super::plugin_records::write(&tx,"legacy.alpha",&json!({"method":"record.delete","id":"declared","collection":"any","storage":{"version":1}})).unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn plugin_declaration_schema_upgrade_keeps_raw_values_and_unconfirmed_input() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute_batch("DROP INDEX idx_plugin_entities_undeclared; DROP INDEX idx_plugin_records_undeclared;
    ALTER TABLE plugin_entities DROP COLUMN storage_contract; ALTER TABLE plugin_records DROP COLUMN storage_contract;
            INSERT INTO plugin_entities(id,plugin_id,kind,key,content_id,meta,create_time,update_time) VALUES(7,'legacy','note','old',0,CAST(x'00FF80' AS TEXT),9007199254740993,2);
            INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('old','legacy','notes',CAST(x'7B0020' AS TEXT),9007199254740993,2);
            INSERT INTO replica_inbox VALUES('plugin-queued',x'00FF80',NULL,'received',NULL);
            UPDATE schema_meta SET value='44' WHERE key='main_schema_version'").unwrap();
        let rows = |conn: &Connection| {
            let entity = conn.query_row("SELECT CAST(meta AS BLOB),create_time,update_time FROM plugin_entities WHERE id=7",[],|row|Ok((row.get::<_,Vec<u8>>(0)?,row.get::<_,i64>(1)?,row.get::<_,i64>(2)?))).unwrap();
            let record = conn.query_row("SELECT CAST(data AS BLOB),create_time,update_time FROM plugin_records WHERE id='old'",[],|row|Ok((row.get::<_,Vec<u8>>(0)?,row.get::<_,i64>(1)?,row.get::<_,i64>(2)?))).unwrap();
            let queue = conn
                .query_row(
                    "SELECT payload,status FROM replica_inbox WHERE encoding_id='plugin-queued'",
                    [],
                    |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, String>(1)?)),
                )
                .unwrap();
            (entity, record, queue)
        };
        let original = rows(&conn);
        conn.execute_batch("CREATE TRIGGER reject_plugin_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'plugin-upgrade-failure');END").unwrap();
        assert!(super::super::migrator::ensure_main_schema(&conn)
            .unwrap_err()
            .contains("plugin-upgrade-failure"));
        assert_eq!(rows(&conn), original);
        for table in ["plugin_entities", "plugin_records"] {
            assert_eq!(conn.query_row(&format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name='storage_contract'"),[],|row|row.get::<_,i64>(0)).unwrap(),0);
        }
        conn.execute_batch("DROP TRIGGER reject_plugin_upgrade")
            .unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        assert_eq!(rows(&conn), original);
        for table in ["plugin_entities", "plugin_records"] {
            assert_eq!(
                conn.query_row(
                    &format!("SELECT storage_contract FROM {table}"),
                    [],
                    |row| row.get::<_, Option<String>>(0)
                )
                .unwrap(),
                None
            );
        }
        let changes = conn.total_changes();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        assert_eq!(conn.total_changes(), changes);
    }

    #[test]
    fn plugin_migration_preserves_raw_rows_and_retries_after_transaction_failure() {
        for encoding in ["UTF-8", "UTF-16le", "UTF-16be"] {
            let mut conn = Connection::open_in_memory().unwrap();
            conn.pragma_update(None, "encoding", encoding).unwrap();
            super::super::migrator::ensure_main_schema(&conn).unwrap();
            conn.execute_batch("ALTER TABLE plugin_records ADD COLUMN vendor_old BLOB")
                .unwrap();
            for id in ["a", "b"] {
                conn.execute("INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time,vendor_old) VALUES(?1,'example','custom',?2,9007199254740993,10,X'00FF80')",params![id,format!(" {{\"owner\":\"{id}\",\"label\":\"旧值\"}}\n")]).unwrap();
            }
            let scope = json!({"type":"record","name":"custom"});
            let page = pending(&conn, "library", "example", &scope, 1).unwrap();
            assert_eq!(page[0]["raw"], " {\"owner\":\"a\",\"label\":\"旧值\"}\n");
            let updates:Vec<_>=page.as_array().unwrap().iter().map(|original|json!({"original":original,"migrated":{"value":{"renamedOwner":original["id"],"label":"旧值"}}})).collect();
            let request = json!({"scope":scope,"declaration":{"version":1},"updates":updates});
            conn.execute_batch("INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',0,0,0,x'00',x'00')").unwrap();
            conn.execute_batch("CREATE TEMP TRIGGER fail_migration BEFORE UPDATE ON plugin_records WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'migration failed');END").unwrap();
            {
                let tx = conn.transaction().unwrap();
                assert!(commit(&tx, "library", "example", &request)
                    .unwrap_err()
                    .contains("migration failed"));
            }
            assert_eq!(
                pending(&conn, "library", "example", &scope, 1).unwrap(),
                page
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM local_recovery_records", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            conn.execute_batch("DROP TRIGGER fail_migration").unwrap();
            {
                let tx = conn.transaction().unwrap();
                assert!(commit(&tx, "library", "other", &request)
                    .unwrap_err()
                    .contains("当前范围"));
            }
            {
                let tx = conn.transaction().unwrap();
                commit(&tx, "library", "example", &request).unwrap();
                tx.commit().unwrap();
            }
            assert_eq!(
                pending(&conn, "library", "example", &scope, 1).unwrap(),
                json!([])
            );
            let values:Vec<_>=conn.prepare("SELECT json_extract(data,'$.renamedOwner'),create_time,vendor_old FROM plugin_records ORDER BY id").unwrap().query_map([],|row|Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?,row.get::<_,Vec<u8>>(2)?))).unwrap().collect::<Result<_,_>>().unwrap();
            assert_eq!(
                values,
                vec![
                    ("a".into(), 9_007_199_254_740_993, vec![0, 255, 128]),
                    ("b".into(), 9_007_199_254_740_993, vec![0, 255, 128])
                ]
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM local_recovery_records", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                2
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM recovery_records", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn enrolled_migration_commit_failure_rolls_back_private_originals_and_capture_queue() {
        let mut conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON; INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1); INSERT INTO schema_meta VALUES('local_generation','generation',1); INSERT INTO plugin_records(id,plugin_id,collection,data,storage_contract,create_time,update_time) VALUES('record','arbitrary.storage','values',' {\"old\":\"preserve\"} ', '{\"version\":1}',1,1); CREATE TABLE migration_failure(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES plugin_entities(id) DEFERRABLE INITIALLY DEFERRED);").unwrap();
        let configuration = super::super::capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["plugin_records".into()],
        };
        super::super::capture::configure(&mut conn, &configuration).unwrap();
        conn.execute_batch("INSERT INTO replica_state VALUES('main','source','epoch','profile','native',0,0,0,x'00',x'00'); CREATE TEMP TRIGGER fail_migration_commit AFTER UPDATE ON plugin_records BEGIN INSERT INTO migration_failure VALUES(1,987654);END;").unwrap();
        let scope = json!({"type":"record","name":"values"});
        let original = pending(&conn, "source", "arbitrary.storage", &scope, 2).unwrap();
        let request = json!({"scope":scope,"declaration":{"version":2},"updates":[{"original":original[0],"migrated":{"value":{"new":"preserve"}}}]});
        assert!(
            commit_captured(&conn, "source", "arbitrary.storage", &request)
                .unwrap_err()
                .contains("FOREIGN KEY")
        );
        assert_eq!(
            pending(&conn, "source", "arbitrary.storage", &scope, 2).unwrap(),
            original
        );
        for table in [
            "local_recovery_records",
            "local_recovery_record_parts",
            "replica_capture_batches",
            "migration_failure",
        ] {
            assert_eq!(
                conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        conn.execute_batch("DROP TRIGGER fail_migration_commit")
            .unwrap();
        commit_captured(&conn, "source", "arbitrary.storage", &request).unwrap();
        let packet: String = conn
            .query_row("SELECT id FROM local_recovery_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        let archive = RecoveryRowStore::new_local(&conn, "source", &["plugin_records"]).unwrap();
        archive.verify(&packet).unwrap();
        assert_eq!(
            archive.peek_text(&packet, "data", 1024).unwrap(),
            Some(" {\"old\":\"preserve\"} ".into())
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM recovery_records", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            1
        );
        let mut statement = conn
            .prepare("SELECT bytes FROM replica_capture_parts ORDER BY part")
            .unwrap();
        let bytes = statement
            .query_map([], |row| row.get::<_, Vec<u8>>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .concat();
        let changes = super::super::replica_native::inspect(&bytes).unwrap();
        assert!(!changes.is_empty());
        assert!(changes
            .iter()
            .all(|change| change.table() == "plugin_records"));
    }
}
