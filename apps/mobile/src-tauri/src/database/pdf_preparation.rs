use super::recovery_rows::RecoveryRowStore;
use rusqlite::{types::Value, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value as Json};

const PENDING_BOOKMARKS: &str =
    include_str!("../../../../../packages/db-schema/src/replication/pdf-bookmarks-pending.sql");
const ANNOTATION_PAGE: &str =
    include_str!("../../../../../packages/db-schema/src/replication/pdf-annotations-page.sql");
const SOURCE_PAGE: &str =
    include_str!("../../../../../packages/db-schema/src/replication/pdf-sources-page.sql");

pub(super) fn preparation_source(db: &Connection, generation: &str) -> Result<String, String> {
    if super::history_generation(db)? != generation {
        return Err("DATABASE_REPLACED: 原 PDF 资料库代次已变化".into());
    }
    let source: String = db
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |r| r.get(0),
        )
        .map_err(|_| "旧 PDF 缺少原来源身份，原材料保留")?;
    let tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*'")
        .map_err(|e| e.to_string())?
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for table in tables {
        let predicate = if table == "replica_install_context" {
            " WHERE id<>'main' OR active<>0"
        } else {
            ""
        };
        let occupied: bool = db
            .query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM \"{}\"{predicate})",
                    table.replace('"', "\"\"")
                ),
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if occupied {
            return Err("已有复制会话需显式迁移，原 PDF 和队列保留".into());
        }
    }
    Ok(source)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourceRequest {
    pub scope: super::replica_registration::RegistrationScope,
    after: Option<String>,
    commit: Option<SourceCommit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceCommit {
    id: String,
    source: String,
    fingerprint: String,
    reference: String,
}

pub(super) fn sources(db: &Connection, request: &SourceRequest) -> Result<Json, String> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let source = preparation_source(&tx, &request.scope.generation)?;
    let archive = RecoveryRowStore::new(&tx, &source, &["pdfs"])?;
    let result = if let Some(commit) = &request.commit {
        let id = commit.id.parse::<i64>().map_err(|_| "PDF 编号无效")?;
        if source != commit.source
            || archive.fingerprint("pdfs", &[Value::Integer(id)])? != commit.fingerprint
        {
            return Err("PDF 资源准备期间原行或来源已变化，请重新读取后重试".into());
        }
        if crate::library_resources::read_manifest(&tx, &commit.reference)?.is_none() {
            return Err("PDF 原件清单尚未准备，原来源保留".into());
        }
        let unchanged: bool = tx
            .query_row(
                "SELECT file_path IS ?1 FROM pdfs WHERE id=?2",
                rusqlite::params![commit.reference, id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !unchanged {
            archive.capture(
                "pdfs",
                &[Value::Integer(id)],
                "legacy-pdf-source",
                &format!("pdfs:{id}"),
            )?;
            tx.execute(
                "UPDATE pdfs SET file_path=?1 WHERE id=?2",
                rusqlite::params![commit.reference, id],
            )
            .map_err(|e| e.to_string())?;
        }
        Json::Null
    } else {
        if request
            .after
            .as_ref()
            .is_some_and(|s| s.parse::<i64>().is_err())
        {
            return Err("PDF 分页无效".into());
        }
        let rows = tx
            .prepare(SOURCE_PAGE)
            .map_err(|e| e.to_string())?
            .query_map(
                rusqlite::named_params! { ":after": request.after, ":limit": 16 },
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, bool>(2)?,
                        r.get::<_, Option<bool>>(3)?.unwrap_or(false),
                    ))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut prepared = Vec::new();
        for (id, bytes, invalid, original_unavailable) in rows {
            if invalid {
                return Err("旧 PDF 来源文本损坏，原行和文件保留".into());
            }
            let reference =
                String::from_utf8(bytes).map_err(|_| "旧 PDF 来源文本损坏，原行和文件保留")?;
            if reference.starts_with("tau-resource:")
                && crate::library_resources::read_manifest(&tx, &reference)?.is_none()
            {
                return Err("PDF 资源清单缺失，原引用保留".into());
            }
            let key = id.parse::<i64>().map_err(|e| e.to_string())?;
            prepared.push(json!({"id":id,"reference":reference,"originalUnavailable":original_unavailable,"fingerprint":archive.fingerprint("pdfs", &[Value::Integer(key)])?}));
        }
        json!({"source":source,"rows":prepared})
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AnnotationRequest {
    pub scope: super::replica_registration::RegistrationScope,
    after: Option<String>,
    commit: Option<AnnotationCommit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnotationCommit {
    id: String,
    source: String,
    fingerprint: String,
    value: Option<AnnotationValue>,
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnotationValue {
    annotation_key: String,
    notes: String,
    area_data: Option<String>,
}

pub(super) fn annotations(db: &Connection, request: &AnnotationRequest) -> Result<Json, String> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let source = preparation_source(&tx, &request.scope.generation)?;
    let archive = RecoveryRowStore::new(&tx, &source, &["pdf_annotations"])?;
    let result = if let Some(commit) = &request.commit {
        let id = commit.id.parse::<i64>().map_err(|_| "PDF 批注编号无效")?;
        if source != commit.source
            || archive.fingerprint("pdf_annotations", &[Value::Integer(id)])? != commit.fingerprint
        {
            return Err("PDF 批注准备期间原行或来源已变化，请重新读取后重试".into());
        }
        if let Some(value) = &commit.value {
            if value.annotation_key.is_empty() {
                return Err("PDF 批注稳定键无效".into());
            }
            let notes: Json = serde_json::from_str(&value.notes).map_err(|_| "PDF 批注笔记无效")?;
            let mut identities = std::collections::HashSet::new();
            for note in notes.as_array().ok_or("PDF 批注笔记不是列表")? {
                let id = note["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or("PDF 笔记身份无效")?;
                if !identities.insert(id) {
                    return Err("PDF 笔记身份重复".into());
                }
                super::content_contracts::dictionary(&note["contracts"])?;
                crate::library_resources::check_content_references(
                    &tx,
                    &note["note"],
                    &note["contracts"],
                )?;
            }
            if let Some(raw) = &value.area_data {
                let area: Json = serde_json::from_str(raw).map_err(|_| "PDF 区域批注无效")?;
                if !area.is_object() {
                    return Err("PDF 区域批注不是对象".into());
                }
                if let Some(reference) = area
                    .get("captureUrl")
                    .and_then(Json::as_str)
                    .filter(|s| !s.is_empty())
                {
                    if crate::library_resources::read_manifest(&tx, reference)?.is_none() {
                        return Err("PDF 截图清单尚未准备".into());
                    }
                }
            }
            let owner: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pdf_annotations a JOIN pdfs p ON p.id=a.pdf_id WHERE a.id=?1)", [id], |r| r.get(0)).map_err(|e| e.to_string())?;
            if !owner {
                return Err("PDF 批注拥有者已变化，原行保留".into());
            }
            let unchanged: bool = tx.query_row("SELECT annotation_key IS ?1 AND notes IS ?2 AND area_data IS ?3 FROM pdf_annotations WHERE id=?4", rusqlite::params![value.annotation_key, value.notes, value.area_data, id], |r| r.get(0)).map_err(|e| e.to_string())?;
            if !unchanged {
                archive.capture(
                    "pdf_annotations",
                    &[Value::Integer(id)],
                    "legacy-pdf-annotation",
                    &format!("pdf_annotations:{id}"),
                )?;
                tx.execute("UPDATE pdf_annotations SET annotation_key=?1,notes=?2,area_data=?3 WHERE id=?4", rusqlite::params![value.annotation_key,value.notes,value.area_data,id]).map_err(|e| e.to_string())?;
            }
        } else {
            let reason = commit
                .reason
                .as_deref()
                .filter(|r| matches!(*r, "orphan-pdf-annotation" | "invalid-pdf-annotation"))
                .ok_or("PDF 批注保全原因无效")?;
            archive.capture(
                "pdf_annotations",
                &[Value::Integer(id)],
                reason,
                &format!("pdf_annotations:{id}"),
            )?;
            tx.execute("DELETE FROM pdf_annotations WHERE id=?1", [id])
                .map_err(|e| e.to_string())?;
        }
        Json::Null
    } else {
        if request
            .after
            .as_ref()
            .is_some_and(|s| s.parse::<i64>().is_err())
        {
            return Err("PDF 批注分页无效".into());
        }
        let rows = tx.prepare(ANNOTATION_PAGE).map_err(|e| e.to_string())?
            .query_map(rusqlite::named_params! { ":after": request.after, ":limit": 16 }, |r| {
                let mut invalid = r.get::<_, i64>(6)?;
                let mut text = |index| -> rusqlite::Result<Option<String>> {
                    let bytes: Option<Vec<u8>> = r.get(index)?;
                    Ok(bytes.and_then(|bytes| match String::from_utf8(bytes) { Ok(value) => Some(value), Err(_) => { invalid = 1; None } }))
                };
                let key = text(1)?; let annotation = text(2)?; let notes = text(3)?; let area = text(4)?;
                Ok(json!({ "id":r.get::<_, String>(0)?, "annotationKey":key, "annotation":annotation, "notes":notes, "areaData":area, "orphan":r.get::<_, i64>(5)?, "invalid":invalid }))
            }).map_err(|e| e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?;
        let mut prepared = Vec::new();
        for mut row in rows {
            let id = row["id"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .map_err(|e| e.to_string())?;
            row["fingerprint"] =
                json!(archive.fingerprint("pdf_annotations", &[Value::Integer(id)])?);
            prepared.push(row);
        }
        json!({"source":source,"rows":prepared})
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

pub(super) fn prepare_bookmarks(db: &Connection, generation: &str) -> Result<(), String> {
    loop {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let actual: Option<String> = tx
            .query_row(
                "SELECT value FROM schema_meta WHERE key='local_generation'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if actual.as_deref() != Some(generation) {
            return Err("DATABASE_REPLACED: 原 PDF 书签资料库代次已变化".into());
        }
        let rows = tx
            .prepare(PENDING_BOOKMARKS)
            .map_err(|e| e.to_string())?
            .query_map([17], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        if rows.is_empty() {
            return Ok(());
        }
        let source = preparation_source(&tx, generation)?;
        let archive = RecoveryRowStore::new(&tx, &source, &["pdf_bookmarks"])?;
        for (id, orphan) in rows.iter().take(16) {
            archive.capture(
                "pdf_bookmarks",
                &[Value::Integer(*id)],
                if *orphan {
                    "orphan-pdf-bookmark"
                } else {
                    "invalid-pdf-bookmark"
                },
                &format!("pdf_bookmarks:{id}"),
            )?;
            tx.execute("DELETE FROM pdf_bookmarks WHERE id=?1", [id])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        if rows.len() <= 16 {
            return Ok(());
        }
    }
}
