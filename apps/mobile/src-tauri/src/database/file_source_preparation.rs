use super::{pdf_preparation::preparation_source, recovery_rows::RecoveryRowStore};
use rusqlite::{types::Value, Connection, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value as Json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    pub scope: super::replica_registration::RegistrationScope,
    table: String,
    column: Option<String>,
    after: Option<String>,
    commit: Option<Commit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    id: String,
    source: String,
    fingerprint: String,
    metadata: String,
}

pub(super) fn prepare(db: &Connection, request: &Request) -> Result<Json, String> {
    let table = match request.table.as_str() {
        "diary_entries" => "diary_entries",
        "articles" => "articles",
        "audio_note_sources" => "audio_note_sources",
        "video_notes" => "video_notes",
        "web_link" => "web_link",
        "transcriptions" => "transcriptions",
        "resource_sync_blacklist" => "resource_sync_blacklist",
        "data_tables" => "data_tables",
        "project" => "project",
        "database_item" => "database_item",
        "vibe_learning_project" => "vibe_learning_project",
        "flashcards" => "flashcards",
        _ => return Err("媒体来源表无效".into()),
    };
    let column = if table == "diary_entries" {
        match request.column.as_deref() {
            Some("weather") => "weather",
            Some("mood") => "mood",
            _ => return Err("日记来源字段无效".into()),
        }
    } else if table == "flashcards" {
        match request.column.as_deref() {
            Some("prompt") => "prompt",
            Some("detail") => "detail",
            _ => return Err("闪卡题面字段无效".into()),
        }
    } else {
        ""
    };
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let source = preparation_source(&tx, &request.scope.generation)?;
    if table == "diary_entries" {
        tx.execute_batch(include_str!(
            "../../../../../packages/db-schema/src/diary/prepare-legacy.sql"
        ))
        .map_err(|e| e.to_string())?;
    }
    let tables = [table];
    let archive = RecoveryRowStore::new(&tx, &source, &tables)?;
    let result = if let Some(commit) = &request.commit {
        let id = commit.id.parse::<i64>().map_err(|e| e.to_string())?;
        if source != commit.source
            || archive.fingerprint(table, &[Value::Integer(id)])? != commit.fingerprint
        {
            return Err("媒体准备期间原行或来源已变化，原件保留".into());
        }
        let meta: Json = serde_json::from_str(&commit.metadata).map_err(|e| e.to_string())?;
        let location = match meta["type"].as_str() {
            Some("local") => meta["filePath"].as_str(),
            Some("recording") => meta["resourcePath"].as_str(),
            Some("remote") => meta["url"].as_str(),
            Some("image") => meta["value"].as_str(),
            Some(_) => None,
            None => return Err("媒体来源类型无效".into()),
        };
        if let Some(reference) = location {
            if reference.starts_with("tau-resource:")
                && crate::library_resources::read_manifest(&tx, reference)?.is_none()
            {
                return Err("媒体原件清单未准备，原行保留".into());
            }
            if !reference.is_empty()
                && !reference.starts_with("tau-resource:")
                && !((meta["type"] == "remote" || meta["type"] == "image")
                    && (reference.starts_with("https://") || reference.starts_with("http://")))
            {
                return Err("媒体来源尚未托管，原行保留".into());
            }
        }
        archive.capture(
            table,
            &[Value::Integer(id)],
            "legacy-media-source",
            &format!("{table}:{id}"),
        )?;
        if [
            "project",
            "database_item",
            "vibe_learning_project",
            "flashcards",
        ]
        .contains(&table)
        {
            super::content_contracts::validate_inline(&meta["content"], &meta["contracts"])?;
            crate::library_resources::check_content_references(
                &tx,
                &meta["content"],
                &meta["contracts"],
            )?;
            let update = if table == "flashcards" {
                format!("UPDATE flashcards SET {column}=?1,{column}_contracts=?2 WHERE id=?3")
            } else {
                format!("UPDATE {table} SET desc=?1,desc_contracts=?2 WHERE id=?3")
            };
            tx.execute(
                &update,
                rusqlite::params![
                    meta["content"].to_string(),
                    meta["contracts"].to_string(),
                    id
                ],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "data_tables" {
            let columns = meta["columns"].as_array().ok_or("表格列定义无效")?;
            let rows = meta["rows"].as_array().ok_or("表格行定义无效")?;
            let original: String = tx
                .query_row("SELECT columns FROM data_tables WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .map_err(|e| e.to_string())?;
            if serde_json::from_str::<Json>(&original).map_err(|e| e.to_string())? != json!(columns)
            {
                return Err("表格资源准备不能更改列定义，原件保留".into());
            }
            tx.execute(
                "UPDATE data_tables SET rows=?1 WHERE id=?2",
                rusqlite::params![json!(rows).to_string(), id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "resource_sync_blacklist" {
            let reference = location.ok_or("排除资源身份缺失")?;
            let id_value = reference
                .strip_prefix("tau-resource:")
                .ok_or("排除资源尚未规范化")?;
            tx.execute(
                "UPDATE resource_sync_blacklist SET resource_id=?1 WHERE id=?2",
                rusqlite::params![id_value, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "diary_entries" {
            tx.execute(
                &format!("UPDATE diary_entries SET {column}=?1 WHERE id=?2"),
                rusqlite::params![commit.metadata, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "articles" {
            tx.execute(
                "UPDATE articles SET banner_bg=?1 WHERE id=?2",
                rusqlite::params![location.ok_or("文章封面地址缺失")?, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "web_link" {
            let reference = location.ok_or("网页来源地址缺失")?;
            tx.execute(
                "UPDATE web_link SET url=?1 WHERE id=?2",
                rusqlite::params![reference, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "transcriptions" {
            tx.execute("UPDATE transcriptions SET source_path=?1,ref_count=COALESCE(ref_count,1) WHERE id=?2", rusqlite::params![location.ok_or("转录来源地址缺失")?,id]).map_err(|e|e.to_string())?;
        } else {
            tx.execute(&format!("UPDATE {table} SET meta_info=?1,speakers=CASE WHEN speakers IS NULL OR speakers='' THEN '{{}}' ELSE speakers END WHERE id=?2"), rusqlite::params![commit.metadata,id]).map_err(|e|e.to_string())?;
        }
        Json::Null
    } else {
        let after = request
            .after
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|e| e.to_string())?;
        let diary_selection =
            format!("id,CAST(COALESCE({column},'{{\"type\":\"absent\"}}') AS BLOB),'{{}}'");
        let flashcard_selection = format!("id,CAST(json_object('type','inline','raw',{column},'contracts',json({column}_contracts)) AS BLOB),'{{}}'");
        let selection = if table == "flashcards" {
            flashcard_selection.as_str()
        } else if ["project", "database_item", "vibe_learning_project"].contains(&table) {
            "id,CAST(json_object('type','inline','content',json(COALESCE(desc,'[]')),'contracts',json(desc_contracts)) AS BLOB),'{}'"
        } else if table == "data_tables" {
            "id,CAST(json_object('type','table','columns',json(columns),'rows',json(rows)) AS BLOB),'{}'"
        } else if table == "diary_entries" {
            diary_selection.as_str()
        } else if table == "articles" {
            "id,CAST(json_object('type','local','filePath',COALESCE(banner_bg,'')) AS BLOB),'{}'"
        } else if table == "web_link" {
            "id,CAST(json_object('type',source_type,CASE WHEN source_type='local' THEN 'filePath' ELSE 'url' END,url) AS BLOB),'{}'"
        } else if table == "resource_sync_blacklist" {
            "id,CAST(json_object('type','local','filePath',CASE WHEN resource_id IS NULL THEN '~/.editor/resources/'||file_name ELSE 'tau-resource:'||resource_id END) AS BLOB),'{}'"
        } else if table == "transcriptions" {
            "id,CAST(json_object('type',CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'remote' ELSE 'local' END,CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'url' ELSE 'filePath' END,source_path) AS BLOB),CASE WHEN ref_count IS NULL THEN '' ELSE '{}' END"
        } else {
            "id,CAST(meta_info AS BLOB),speakers"
        };
        let mut statement = tx
            .prepare(&format!(
                "SELECT {selection} FROM {table} WHERE (?1 IS NULL OR id>?1) ORDER BY id LIMIT 16"
            ))
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([after], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut page = Vec::new();
        for (id, bytes, speakers) in rows {
            let metadata = String::from_utf8(bytes).map_err(|_| "媒体来源文本损坏，原行保留")?;
            page.push(json!({"id":id.to_string(),"metadata":metadata,"speakers":speakers,"fingerprint":archive.fingerprint(table,&[Value::Integer(id)])?}));
        }
        json!({"source":source,"rows":page})
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}
