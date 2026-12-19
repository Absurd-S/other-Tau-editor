use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use super::common::{
    db_err, insert_content_record, now_millis, parse_id_array, release_content_reference,
    serialize_id_array, trigger_reconcile, write_operation,
};
use super::schema;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: i64,
    pub title: String,
    pub desc_text: String,
    pub children: Vec<i64>,
    pub archived: bool,
    pub pinned: bool,
    pub create_time: i64,
    pub update_time: i64,
    pub item_count: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListResponse {
    pub items: Vec<Project>,
    pub total: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectItem {
    pub id: i64,
    pub title: String,
    pub tags: Vec<String>,
    pub children: Vec<i64>,
    pub parents: Vec<i64>,
    pub projects: Vec<i64>,
    pub project_item_type: String,
    pub ref_type: String,
    pub ref_id: i64,
    pub content_id: Option<i64>,
    pub count: i64,
    pub create_time: i64,
    pub update_time: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectPayload {
    pub title: String,
    pub desc: Option<String>,
    pub desc_nodes: Option<Value>,
    pub desc_contracts: Option<Value>,
    pub resource_scope: Option<crate::library_resources::ResourceScope>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectPayload {
    pub id: i64,
    pub title: Option<String>,
    pub desc: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub desc_nodes: Option<Value>,
    pub desc_contracts: Option<Value>,
    pub resource_scope: Option<crate::library_resources::ResourceScope>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectItemPayload {
    pub resource_scope: Option<crate::library_resources::ResourceScope>,
    pub project_id: i64,
    pub parent_id: Option<i64>,
    pub title: String,
    pub tags: Option<Vec<String>>,
    pub item_type: Option<String>,
    pub ref_type: Option<String>,
    pub ref_id: Option<i64>,
    /// 仅 document 类型生效：导入时直接带正文，缺省为空段落
    pub content: Option<Value>,
    pub contracts: Option<Value>,
    pub count: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocumentMutationResult {
    pub project_id: i64,
    pub parent_id: i64,
    pub document_id: i64,
    pub content_id: i64,
    pub index: usize,
    pub still_mounted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkProjectItemPayload {
    pub project_id: i64,
    pub parent_id: i64,
    pub source_type: String,
    pub source_id: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveProjectItemAtPayload {
    pub project_id: i64,
    pub parent_id: i64,
    pub document_id: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveProjectItemPayload {
    pub project_id: i64,
    pub parent_id: i64,
    pub document_id: i64,
    pub document_title: String,
    pub target_project_id: i64,
    pub target_document_id: i64,
    pub placement: String,
    pub target_parent_id: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectItemPayload {
    pub id: i64,
    pub title: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIdPayload {
    pub id: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListPayload {
    pub offset: Option<i64>,
    pub limit: Option<i64>,
}

fn parse_project_row(row: &Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project {
        id: row.get(0)?,
        title: row.get(1)?,
        desc_text: super::common::json_content_plain_text(row.get::<_, Option<String>>(2)?),
        children: parse_id_array(row.get(3)?),
        archived: row.get::<_, i64>(4)? == 1,
        pinned: row.get::<_, i64>(5)? == 1,
        create_time: row.get(6)?,
        update_time: row.get(7)?,
        item_count: row.get(8)?,
    })
}

fn parse_item_row(row: &Row<'_>) -> rusqlite::Result<ProjectItem> {
    Ok(ProjectItem {
        id: row.get(0)?,
        title: row.get(1)?,
        tags: serde_json::from_str(&row.get::<_, String>(12)?).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                12,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        children: parse_id_array(row.get(2)?),
        parents: parse_id_array(row.get(3)?),
        projects: parse_id_array(row.get(4)?),
        project_item_type: row
            .get::<_, Option<String>>(5)?
            .unwrap_or_else(|| "document".to_string()),
        ref_type: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
        ref_id: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
        content_id: row.get(8)?,
        count: row.get::<_, Option<i64>>(9)?.unwrap_or(0),
        create_time: row.get(10)?,
        update_time: row.get(11)?,
    })
}

fn query_project_by_id(conn: &Connection, id: i64) -> Result<Option<Project>, String> {
    conn.query_row(
        "SELECT p.id, p.title, p.desc, p.children, p.archived, p.pinned, p.create_time, p.update_time,
            (SELECT COUNT(*) FROM project_item pi WHERE EXISTS(SELECT 1 FROM json_each(COALESCE(pi.projects,'[]')) WHERE value=p.id))
         FROM project p WHERE p.id = ?1 LIMIT 1",
        params![id],
        parse_project_row,
    )
    .optional()
    .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query project", e))
}

fn description_json(text: String) -> String {
    serde_json::json!([{ "type": "paragraph", "children": [{ "type": "formatted", "text": text }] }]).to_string()
}

fn description_for_write(
    conn: &Connection,
    text: Option<String>,
    nodes: Option<Value>,
    contracts: Option<Value>,
) -> Result<(Option<String>, Option<String>), String> {
    if let Some(nodes) = nodes {
        let contracts = contracts.ok_or("项目描述缺少契约，原行保留")?;
        super::content_contracts::validate_inline(&nodes, &contracts)?;
        crate::library_resources::check_content_references(conn, &nodes, &contracts)?;
        return Ok((Some(nodes.to_string()), Some(contracts.to_string())));
    }
    if contracts.is_some() {
        return Err("项目描述缺少正文，原行保留".into());
    }
    if let Some(text) = text {
        let captured: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM replica_capture_state s,json_each(s.configuration,'$.tables') t WHERE t.value='project')", [], |r|r.get(0)).map_err(|e|e.to_string())?;
        if captured {
            return Err("项目描述尚未通过契约准备入口，原行保留".into());
        }
        return Ok((Some(description_json(text)), Some("{}".into())));
    }
    Ok((None, None))
}

pub(super) fn next_project_id(conn: &Connection) -> Result<i64, String> {
    // 序列与桌面共用：id 在项目 / 数据库 / Vibe Learning 三张表间全局唯一且不复用
    let id: i64 = conn.query_row("SELECT MAX(COALESCE((SELECT MAX(id) FROM project),0),COALESCE((SELECT MAX(id) FROM database_item),0),COALESCE((SELECT MAX(id) FROM vibe_learning_project),0),COALESCE((SELECT MAX(seq) FROM sqlite_sequence WHERE name IN ('project','database_item','vibe_learning_project')),0),COALESCE((SELECT CAST(value AS INTEGER) FROM migration_meta WHERE key='project:id-seq'),0))+1", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if id > 9_007_199_254_740_991 {
        return Err("PROJECT_ID_EXHAUSTED: 项目 ID 超出安全范围".into());
    }
    conn.execute("INSERT INTO migration_meta(key,value) VALUES('project:id-seq',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [id.to_string()]).map_err(|e| e.to_string())?;
    Ok(id)
}

#[cfg(test)]
mod project_model_tests {
    use super::*;

    #[test]
    fn application_attachment_notifies_every_shared_project() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch("INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[10]',1,1),(2,'乙','[10]',1,1); INSERT INTO project_item(id,title,children,parents,projects,create_time,update_time) VALUES(10,'父','[]','[]','[1,2]',1,1),(11,'子','[]','[]','[]',1,1);").unwrap();
        attach_item(&conn, 1, Some(10), 11).unwrap();
        assert_eq!(
            conn.query_row("SELECT projects FROM project_item WHERE id=11", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "[1,2]"
        );
        assert_eq!(conn.query_row("SELECT COUNT(DISTINCT operation_id) FROM operation WHERE operation_content_type='project' AND operation_action='update'",[],|row|row.get::<_,i64>(0)).unwrap(),2);
        assert!(conn
            .query_row("SELECT update_time>1 FROM project WHERE id=2", [], |row| {
                row.get::<_, bool>(0)
            })
            .unwrap());
        detach_item_from_parent(&conn, Some(10), 11, 1).unwrap();
        assert_eq!(load_item_children(&conn, 10).unwrap(), Vec::<i64>::new());
    }
    #[test]
    fn unlinking_last_media_project_preserves_library_source_body_and_conversation() {
        for (kind, source, entries, owner) in [
            (
                "audio-note",
                "audio_note_sources",
                "audio_note_entries",
                "source_id",
            ),
            (
                "video-note",
                "video_notes",
                "video_note_item",
                "video_note_id",
            ),
        ] {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main.sql"
            ))
            .unwrap();
            conn.execute_batch("INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[10]',1,1),(2,'乙','[10,20]',1,1);
                INSERT INTO project_item(id,title,children,parents,projects,project_item_type,ref_id,create_time,update_time) VALUES(10,'媒体','[]','[]','[1,2]','document',1,1,1);
                INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(100,1,1,'[]',0,2);
                INSERT INTO project_item(id,title,children,parents,projects,project_item_type,content_id,create_time,update_time) VALUES(20,'共用正文','[]','[]','[2]','document',100,1,1);").unwrap();
            conn.execute(
                "UPDATE project_item SET project_item_type=?1 WHERE id=10",
                [kind],
            )
            .unwrap();
            conn.execute(&format!("INSERT INTO {source}(id,create_time,update_time,meta_info) VALUES(1,1,1,'{{}}')"), []).unwrap();
            conn.execute(&format!("INSERT INTO {entries}(create_time,update_time,{owner},content_id,title) VALUES(1,1,1,100,'笔记')"), []).unwrap();
            conn.execute("INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time) VALUES('conversation',?1,'1','conversation.jsonl',1,1)", [format!("{kind}-chat")]).unwrap();
            conn.execute_batch("INSERT INTO web_note(create_time,update_time,project_item_id,content_id,title)VALUES(1,1,10,100,'伴读');INSERT INTO web_view_preference VALUES(10,100);UPDATE contents SET ref_count=ref_count+1 WHERE id=100;").unwrap();
            assert_eq!(detach_or_delete_subtree(&conn, None, 10, 1).unwrap(), 0);
            assert_eq!(
                conn.query_row(&format!("SELECT COUNT(*) FROM {source}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(detach_or_delete_subtree(&conn, None, 10, 2).unwrap(), 1);
            assert_eq!(
                conn.query_row(&format!("SELECT COUNT(*) FROM {source}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row(&format!("SELECT COUNT(*) FROM {entries}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row("SELECT ref_count FROM contents WHERE id=100", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                2
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM chat_session WHERE id='conversation'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM web_note", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert_eq!(
                conn.query_row("SELECT count(*) FROM web_view_preference", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn inline_description_contracts_roundtrip_and_enabled_capture_rejects_unprepared_text() {
        use sha2::{Digest, Sha256};
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute(
            "INSERT INTO replica_capture_state VALUES('main',?1,1)",
            [serde_json::json!({"tables":["project"]}).to_string()],
        )
        .unwrap();
        assert!(
            description_for_write(&conn, Some("尚未准备".into()), None, None)
                .unwrap_err()
                .contains("准备入口")
        );
        let contract = serde_json::json!({"format":2,"domain":"editor-node","owner":"host.paragraph","type":"paragraph","dataVersion":1,"kind":"block","isVoid":false,"textFields":[],"structuredFields":[],"resources":[]});
        let id = format!("{:x}", Sha256::digest(contract.to_string().as_bytes()));
        let contracts = serde_json::json!({id.clone():contract.clone()});
        let nodes = serde_json::json!([{"type":"paragraph","collabId":"description-node","tauContract":id,"children":[{"text":"保留完整说明"}]}]);
        let (body, dictionary) = description_for_write(
            &conn,
            Some("旧纯文本参数".into()),
            Some(nodes.clone()),
            Some(contracts.clone()),
        )
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&body.unwrap()).unwrap(),
            nodes
        );
        assert_eq!(
            serde_json::from_str::<Value>(&dictionary.unwrap()).unwrap(),
            contracts
        );
        assert!(description_for_write(
            &conn,
            None,
            Some(nodes),
            Some(serde_json::json!({"wrong":contract}))
        )
        .unwrap_err()
        .contains("CONTENT_CONTRACT_INVALID"));
    }

    #[test]
    fn detail_count_and_id_sequence_remain_compatible_with_desktop() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch("INSERT INTO project(id,title,desc,children,create_time,update_time) VALUES(3,'项目','[]','[]',1,1); INSERT INTO migration_meta(key,value) VALUES('project:id-seq','12');").unwrap();
        assert_eq!(
            query_project_by_id(&conn, 3).unwrap().unwrap().item_count,
            0
        );
        assert_eq!(next_project_id(&conn).unwrap(), 13);
        assert_eq!(next_project_id(&conn).unwrap(), 14);
        let desc: serde_json::Value =
            serde_json::from_str(&description_json("说明".into())).unwrap();
        assert_eq!(desc[0]["children"][0]["text"], "说明");
    }

    #[test]
    fn link_card_increments_ref_count_and_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch(
            "INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[]',1,1);
             INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(50,1,1,'[{\"type\":\"paragraph\",\"children\":[{\"type\":\"formatted\",\"text\":\"卡片首行\"}]}]',4,1);
             INSERT INTO cards(id,create_time,update_time,tags,content_id) VALUES(7,1,1,'[]',50);",
        )
        .unwrap();

        let payload = LinkProjectItemPayload {
            project_id: 1,
            parent_id: 0,
            source_type: "card".to_string(),
            source_id: 7,
        };
        let first = link_project_item_in_tx(&conn, &payload).unwrap();
        assert_eq!(first.changed, Some(true));
        assert_eq!(first.content_id, 50);
        assert_eq!(first.index, 0);
        assert_eq!(
            conn.query_row("SELECT ref_count FROM contents WHERE id=50", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            conn.query_row(
                "SELECT title FROM project_item WHERE id=?1",
                [first.document_id],
                |r| { r.get::<_, String>(0) }
            )
            .unwrap(),
            "卡片首行"
        );

        let second = link_project_item_in_tx(&conn, &payload).unwrap();
        assert_eq!(second.changed, Some(false));
        assert_eq!(second.document_id, first.document_id);
        assert_eq!(
            conn.query_row("SELECT ref_count FROM contents WHERE id=50", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn link_document_propagates_subtree_and_blocks_cycle() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch(
            "INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[10]',1,1),(2,'乙','[]',1,1);
             INSERT INTO project_item(id,title,children,parents,projects,project_item_type,create_time,update_time)
             VALUES(10,'父','[11]','[]','[1]','document',1,1),(11,'子','[]','[10]','[1]','document',1,1);",
        )
        .unwrap();

        // 禁止把父文档关联到自身或子文档下
        let cycle = link_project_item_in_tx(
            &conn,
            &LinkProjectItemPayload {
                project_id: 1,
                parent_id: 11,
                source_type: "document".to_string(),
                source_id: 10,
            },
        );
        assert!(cycle.is_err());

        // 关联到项目 2 根目录，子树节点 11 的 projects 同步更新为 [1,2]
        let linked = link_project_item_in_tx(
            &conn,
            &LinkProjectItemPayload {
                project_id: 2,
                parent_id: 0,
                source_type: "document".to_string(),
                source_id: 10,
            },
        )
        .unwrap();
        assert_eq!(linked.changed, Some(true));
        assert_eq!(
            conn.query_row("SELECT projects FROM project_item WHERE id=11", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "[1,2]"
        );
    }

    #[test]
    fn move_document_across_projects_and_validates_constraints() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch(
            "INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[10,12]',1,1),(2,'乙','[20]',1,1);
             INSERT INTO project_item(id,title,children,parents,projects,project_item_type,create_time,update_time)
             VALUES(10,'调研','[11]','[]','[1]','document',1,1),
                   (11,'附记','[]','[10]','[1]','document',1,1),
                   (12,'其他','[]','[]','[1]','document',1,1),
                   (20,'目标目录','[]','[]','[2]','document',1,1);",
        )
        .unwrap();

        // 标题不匹配拒绝
        let mismatch = move_project_item_in_tx(
            &conn,
            &MoveProjectItemPayload {
                project_id: 1,
                parent_id: 0,
                document_id: 10,
                document_title: "错误标题".to_string(),
                target_project_id: 2,
                target_document_id: 20,
                placement: "inside".to_string(),
                target_parent_id: None,
            },
        );
        assert!(mismatch.is_err());

        // 禁止移入后代
        let cycle = move_project_item_in_tx(
            &conn,
            &MoveProjectItemPayload {
                project_id: 1,
                parent_id: 0,
                document_id: 10,
                document_title: "调研".to_string(),
                target_project_id: 1,
                target_document_id: 11,
                placement: "inside".to_string(),
                target_parent_id: None,
            },
        );
        assert!(cycle.is_err());

        // 跨项目移入目标目录 20，子树 projects 刷新为 [2]
        let moved = move_project_item_in_tx(
            &conn,
            &MoveProjectItemPayload {
                project_id: 1,
                parent_id: 0,
                document_id: 10,
                document_title: "调研".to_string(),
                target_project_id: 2,
                target_document_id: 20,
                placement: "inside".to_string(),
                target_parent_id: None,
            },
        )
        .unwrap();
        assert_eq!(moved.project_id, 2);
        assert_eq!(moved.parent_id, 20);
        assert_eq!(moved.index, 0);
        assert_eq!(
            query_project_by_id(&conn, 1).unwrap().unwrap().children,
            vec![12]
        );
        assert_eq!(load_item_children(&conn, 20).unwrap(), vec![10]);
        assert_eq!(
            conn.query_row("SELECT projects FROM project_item WHERE id=11", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "[2]"
        );

        // 同级排序：把 10 移到项目 2 根目录下 20 之前
        let reordered = move_project_item_in_tx(
            &conn,
            &MoveProjectItemPayload {
                project_id: 2,
                parent_id: 20,
                document_id: 10,
                document_title: "调研".to_string(),
                target_project_id: 2,
                target_document_id: 20,
                placement: "before".to_string(),
                target_parent_id: None,
            },
        )
        .unwrap();
        assert_eq!(reordered.parent_id, 0);
        assert_eq!(reordered.index, 0);
        assert_eq!(
            query_project_by_id(&conn, 2).unwrap().unwrap().children,
            vec![10, 20]
        );
    }

    #[test]
    fn remove_at_preserves_shared_mount_and_deletes_last_mount() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn.execute_batch(
            "INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'甲','[10]',1,1),(2,'乙','[10]',1,1);
             INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(80,1,1,'[]',0,1);
             INSERT INTO project_item(id,title,children,parents,projects,project_item_type,content_id,create_time,update_time)
             VALUES(10,'共享','[11]','[]','[1,2]','document',80,1,1),
                   (11,'子节点','[]','[10]','[1,2]','document',NULL,1,1);",
        )
        .unwrap();

        let detached = remove_project_item_at_in_tx(
            &conn,
            &RemoveProjectItemAtPayload {
                project_id: 1,
                parent_id: 0,
                document_id: 10,
            },
        )
        .unwrap();
        assert!(detached.still_mounted);
        assert_eq!(
            conn.query_row("SELECT projects FROM project_item WHERE id=11", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "[2]"
        );
        assert_eq!(
            conn.query_row("SELECT parents FROM project_item WHERE id=11", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "[10]"
        );

        let deleted = remove_project_item_at_in_tx(
            &conn,
            &RemoveProjectItemAtPayload {
                project_id: 2,
                parent_id: 0,
                document_id: 10,
            },
        )
        .unwrap();
        assert!(!deleted.still_mounted);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM project_item", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

fn load_item_children(tx: &Connection, item_id: i64) -> Result<Vec<i64>, String> {
    let raw = tx
        .query_row(
            "SELECT children FROM project_item WHERE id = ?1 LIMIT 1",
            params![item_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query item children", e))?;
    Ok(parse_id_array(raw.flatten()))
}

/// 目录变化同时推进项目版本与提交日志，供列表和插件订阅使用。
pub(super) fn touch_projects(
    conn: &Connection,
    projects: &std::collections::BTreeSet<i64>,
) -> Result<(), String> {
    for id in projects {
        if conn
            .execute(
                "UPDATE project SET update_time=MAX(update_time+1,?1) WHERE id=?2",
                params![now_millis(), id],
            )
            .map_err(|e| e.to_string())?
            > 0
        {
            write_operation(conn, "project", "update", *id, now_millis())?;
        }
    }
    Ok(())
}

/// 把 child 追加到 parent.children（parent 为 None 时挂到 project.children），并回写 parents/projects
fn attach_item(
    tx: &Connection,
    project_id: i64,
    parent_id: Option<i64>,
    child_id: i64,
) -> Result<(), String> {
    let now = now_millis();
    let mut affected = std::collections::BTreeSet::from([project_id]);
    if let Some(parent) = parent_id {
        let projects: Option<String> = tx
            .query_row(
                "SELECT projects FROM project_item WHERE id=?1",
                [parent],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        affected.extend(parse_id_array(projects));
    }
    if let Some(pid) = parent_id {
        let mut children = load_item_children(tx, pid)?;
        if !children.contains(&child_id) {
            children.push(child_id);
        }
        tx.execute(
            "UPDATE project_item SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(&children), now, pid],
        )
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "attach to parent", e))?;
    } else {
        let raw = tx
            .query_row(
                "SELECT children FROM project WHERE id = ?1 LIMIT 1",
                params![project_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query project children", e))?;
        let mut children = parse_id_array(raw.flatten());
        if !children.contains(&child_id) {
            children.push(child_id);
        }
        tx.execute(
            "UPDATE project SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(&children), now, project_id],
        )
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "attach to project", e))?;
    }
    let (mut parents, mut projects) = {
        let row = tx
            .query_row(
                "SELECT parents, projects FROM project_item WHERE id = ?1 LIMIT 1",
                params![child_id],
                |row| {
                    Ok((
                        parse_id_array(row.get::<_, Option<String>>(0)?),
                        parse_id_array(row.get::<_, Option<String>>(1)?),
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query item parents", e))?;
        row.unwrap_or_else(|| (Vec::new(), Vec::new()))
    };
    if let Some(pid) = parent_id {
        if !parents.contains(&pid) {
            parents.push(pid);
        }
    }
    for project in &affected {
        if !projects.contains(project) {
            projects.push(*project);
        }
    }
    tx.execute(
        "UPDATE project_item SET parents = ?1, projects = ?2 WHERE id = ?3",
        params![
            serialize_id_array(&parents),
            serialize_id_array(&projects),
            child_id
        ],
    )
    .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "update item parents", e))?;
    if let Some(parent) = parent_id {
        write_operation(tx, "project-item", "update", parent, now)?;
    }
    touch_projects(tx, &affected)
}

fn detach_item_from_parent(
    tx: &Connection,
    parent_id: Option<i64>,
    child_id: i64,
    project_id: i64,
) -> Result<(), String> {
    let now = now_millis();
    let mut affected = std::collections::BTreeSet::from([project_id]);
    if let Some(parent) = parent_id {
        let projects: Option<String> = tx
            .query_row(
                "SELECT projects FROM project_item WHERE id=?1",
                [parent],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        affected.extend(parse_id_array(projects));
    }
    if let Some(pid) = parent_id {
        let children = load_item_children(tx, pid)?;
        let next: Vec<i64> = children.into_iter().filter(|id| *id != child_id).collect();
        tx.execute(
            "UPDATE project_item SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(&next), now, pid],
        )
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "detach from parent", e))?;
    } else {
        let raw = tx
            .query_row(
                "SELECT children FROM project WHERE id = ?1 LIMIT 1",
                params![project_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query project children", e))?;
        let children = parse_id_array(raw.flatten());
        let next: Vec<i64> = children.into_iter().filter(|id| *id != child_id).collect();
        tx.execute(
            "UPDATE project SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(&next), now, project_id],
        )
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "detach from project", e))?;
    }
    if let Some(parent) = parent_id {
        write_operation(tx, "project-item", "update", parent, now)?;
    }
    touch_projects(tx, &affected)
}

/// 收集 root_ids 及其全部后代（沿 children JSON 递归）
fn collect_subtree(tx: &Connection, root_ids: &[i64]) -> Result<Vec<i64>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut queue: Vec<i64> = root_ids.to_vec();
    let mut order = Vec::new();
    while let Some(id) = queue.pop() {
        if !seen.insert(id) {
            continue;
        }
        order.push(id);
        for child in load_item_children(tx, id)? {
            if !seen.contains(&child) {
                queue.push(child);
            }
        }
    }
    Ok(order)
}

/// 重新计算一组子树根及其后代的 projects 归属，并记录受影响的项目 ID。
fn recompute_subtree_memberships(
    tx: &Connection,
    roots: &[i64],
    affected_projects: &mut std::collections::BTreeSet<i64>,
) -> Result<(), String> {
    if roots.is_empty() {
        return Ok(());
    }
    let subtree = collect_subtree(tx, roots)?;
    if subtree.is_empty() {
        return Ok(());
    }
    let subtree_set: std::collections::HashSet<i64> = subtree.iter().copied().collect();
    let mut parents_map: std::collections::HashMap<i64, Vec<i64>> =
        std::collections::HashMap::with_capacity(subtree.len());
    let mut children_map: std::collections::HashMap<i64, Vec<i64>> =
        std::collections::HashMap::with_capacity(subtree.len());
    let mut old_projects_map: std::collections::HashMap<i64, Vec<i64>> =
        std::collections::HashMap::with_capacity(subtree.len());
    let mut computed: std::collections::HashMap<i64, std::collections::BTreeSet<i64>> =
        std::collections::HashMap::with_capacity(subtree.len());

    let mut external_cache: std::collections::HashMap<i64, Vec<i64>> =
        std::collections::HashMap::new();

    for &id in &subtree {
        let row = tx
            .query_row(
                "SELECT parents, children, projects FROM project_item WHERE id = ?1 LIMIT 1",
                params![id],
                |row| {
                    Ok((
                        parse_id_array(row.get::<_, Option<String>>(0)?),
                        parse_id_array(row.get::<_, Option<String>>(1)?),
                        parse_id_array(row.get::<_, Option<String>>(2)?),
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "read subtree item", e))?;
        let Some((parents, children, old_projects)) = row else {
            continue;
        };
        for &p in &old_projects {
            affected_projects.insert(p);
        }
        let mut init = std::collections::BTreeSet::new();
        // 直接挂在哪些项目根目录
        let mut stmt = tx
            .prepare(
                "SELECT id FROM project WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(children, '[]')) WHERE CAST(value AS INTEGER) = ?1)",
            )
            .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "prepare root project lookup", e))?;
        let direct_rows = stmt
            .query_map(params![id], |row| row.get::<_, i64>(0))
            .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "query direct projects", e))?;
        for row in direct_rows {
            init.insert(
                row.map_err(|e| db_err("PROJECT_UPDATE_FAILED", "read direct project", e))?,
            );
        }
        // 来自子树外父节点的项目归属
        for &parent_id in &parents {
            if subtree_set.contains(&parent_id) {
                continue;
            }
            let parent_projects = if let Some(cached) = external_cache.get(&parent_id) {
                cached.clone()
            } else {
                let raw = tx
                    .query_row(
                        "SELECT projects FROM project_item WHERE id = ?1 LIMIT 1",
                        params![parent_id],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "read external parent", e))?
                    .flatten();
                let parsed = parse_id_array(raw);
                external_cache.insert(parent_id, parsed.clone());
                parsed
            };
            init.extend(parent_projects);
        }
        parents_map.insert(id, parents);
        children_map.insert(id, children);
        old_projects_map.insert(id, old_projects);
        computed.insert(id, init);
    }

    // 沿子树有向边传播归属直到不动点
    loop {
        let mut changed = false;
        for &id in &subtree {
            let Some(current) = computed.get(&id).cloned() else {
                continue;
            };
            let Some(children) = children_map.get(&id) else {
                continue;
            };
            for &child in children {
                if let Some(child_set) = computed.get_mut(&child) {
                    for &p in &current {
                        if child_set.insert(p) {
                            changed = true;
                        }
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }

    let now = now_millis();
    for &id in &subtree {
        let Some(next_set) = computed.get(&id) else {
            continue;
        };
        let Some(old_vec) = old_projects_map.get(&id) else {
            continue;
        };
        let old_set: std::collections::BTreeSet<i64> = old_vec.iter().copied().collect();
        if &old_set != next_set {
            let next_vec: Vec<i64> = next_set.iter().copied().collect();
            for &p in &next_vec {
                affected_projects.insert(p);
            }
            tx.execute(
                "UPDATE project_item SET projects = ?1, update_time = ?2 WHERE id = ?3",
                params![serialize_id_array(&next_vec), now, id],
            )
            .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "update subtree projects", e))?;
            write_operation(tx, "project-item", "update", id, now)?;
        }
    }
    let _ = parents_map;
    Ok(())
}

/// 删除子树：仍被任意项目根目录或子树外父节点可达的项保留并重算归属，其余连同 contents 一并删除
fn detach_or_delete_subtree(
    tx: &Connection,
    root_parent: Option<i64>,
    root_id: i64,
    owner_project_id: i64,
) -> Result<i64, String> {
    let now = now_millis();

    // 1. 先脱离根节点与直接父级/项目根的连接
    detach_item_from_parent(tx, root_parent, root_id, owner_project_id)?;
    if let Some(rp) = root_parent {
        let parents_raw = tx
            .query_row(
                "SELECT parents FROM project_item WHERE id = ?1 LIMIT 1",
                params![root_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_DELETE_FAILED", "query root parents", e))?
            .flatten();
        let next_parents: Vec<i64> = parse_id_array(parents_raw)
            .into_iter()
            .filter(|&p| p != rp)
            .collect();
        tx.execute(
            "UPDATE project_item SET parents = ?1, update_time = ?2 WHERE id = ?3",
            params![serialize_id_array(&next_parents), now, root_id],
        )
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "prune root parent", e))?;
    }

    // 2. 收集子树并识别仍从外部可达（挂在任意项目根或存在子树外父节点）的存活集合
    let subtree = collect_subtree(tx, &[root_id])?;
    let subtree_set: std::collections::HashSet<i64> = subtree.iter().copied().collect();
    let mut external_roots: Vec<i64> = Vec::new();
    for &id in &subtree {
        let at_root: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM project WHERE EXISTS(SELECT 1 FROM json_each(COALESCE(children, '[]')) WHERE CAST(value AS INTEGER) = ?1))",
                params![id],
                |row| row.get(0),
            )
            .map_err(|e| db_err("PROJECT_DELETE_FAILED", "check root mount", e))?;
        if at_root {
            external_roots.push(id);
            continue;
        }
        let parents_raw = tx
            .query_row(
                "SELECT parents FROM project_item WHERE id = ?1 LIMIT 1",
                params![id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_DELETE_FAILED", "check item parents", e))?
            .flatten();
        if parse_id_array(parents_raw)
            .into_iter()
            .any(|p| !subtree_set.contains(&p))
        {
            external_roots.push(id);
        }
    }

    let surviving: std::collections::HashSet<i64> = if external_roots.is_empty() {
        std::collections::HashSet::new()
    } else {
        collect_subtree(tx, &external_roots)?.into_iter().collect()
    };

    // 3. 删除不可达节点（自底向上）
    let mut deleted_ids: std::collections::HashSet<i64> = std::collections::HashSet::new();
    let mut deleted = 0i64;
    for id in subtree.iter().rev().copied() {
        if surviving.contains(&id) {
            continue;
        }
        let row = tx
            .query_row(
                "SELECT content_id FROM project_item WHERE id = ?1 LIMIT 1",
                params![id],
                |row| row.get::<_, Option<i64>>(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_DELETE_FAILED", "query item refs", e))?;
        let Some(content_id) = row else {
            continue;
        };
        let web_contents = tx
            .prepare("SELECT content_id FROM web_note WHERE project_item_id=?1")
            .map_err(|e| e.to_string())?
            .query_map([id], |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM web_note WHERE project_item_id=?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM web_view_preference WHERE project_item_id=?1",
            [id],
        )
        .map_err(|e| e.to_string())?;
        for body in web_contents {
            release_content_reference(tx, body)?;
        }
        tx.execute("DELETE FROM project_item WHERE id = ?1", params![id])
            .map_err(|e| db_err("PROJECT_DELETE_FAILED", "delete item", e))?;
        write_operation(tx, "project-item", "delete", id, now)?;
        if let Some(content_id) = content_id {
            release_content_reference(tx, content_id)?;
        }
        deleted_ids.insert(id);
        deleted += 1;
    }

    // 4. 清理存活节点的悬挂父子引用，并重算其 projects 归属
    if !surviving.is_empty() {
        for &id in &subtree {
            if !surviving.contains(&id) {
                continue;
            }
            let row = tx
                .query_row(
                    "SELECT parents, children FROM project_item WHERE id = ?1 LIMIT 1",
                    params![id],
                    |row| {
                        Ok((
                            parse_id_array(row.get::<_, Option<String>>(0)?),
                            parse_id_array(row.get::<_, Option<String>>(1)?),
                        ))
                    },
                )
                .optional()
                .map_err(|e| db_err("PROJECT_DELETE_FAILED", "read surviving item", e))?;
            let Some((parents, children)) = row else {
                continue;
            };
            let next_parents: Vec<i64> = parents
                .iter()
                .copied()
                .filter(|p| !deleted_ids.contains(p))
                .collect();
            let next_children: Vec<i64> = children
                .iter()
                .copied()
                .filter(|c| !deleted_ids.contains(c))
                .collect();
            if next_parents.len() != parents.len() || next_children.len() != children.len() {
                tx.execute(
                    "UPDATE project_item SET parents = ?1, children = ?2, update_time = ?3 WHERE id = ?4",
                    params![
                        serialize_id_array(&next_parents),
                        serialize_id_array(&next_children),
                        now,
                        id
                    ],
                )
                .map_err(|e| db_err("PROJECT_DELETE_FAILED", "prune surviving refs", e))?;
            }
        }
        let mut affected = std::collections::BTreeSet::new();
        recompute_subtree_memberships(tx, &external_roots, &mut affected)?;
        affected.remove(&owner_project_id);
        if !affected.is_empty() {
            touch_projects(tx, &affected)?;
        }
    }
    Ok(deleted)
}

#[tauri::command]
pub fn project_list(
    app: AppHandle,
    payload: Option<ProjectListPayload>,
) -> Result<ProjectListResponse, String> {
    let conn = schema::open_active_database(&app)?;
    let total: i64 = conn
        .query_row("SELECT COUNT(1) FROM project", [], |row| row.get(0))
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "count projects", e))?;
    let offset = payload.as_ref().and_then(|p| p.offset).unwrap_or(0).max(0);
    let limit = payload
        .as_ref()
        .and_then(|p| p.limit)
        .unwrap_or(40)
        .clamp(1, 200);
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, p.desc, p.children, p.archived, p.pinned,
                    p.create_time, p.update_time,
                    (SELECT COUNT(1) FROM project_item pi
                     WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(pi.projects, '[]'))
                                   WHERE CAST(json_each.value AS INTEGER) = p.id)) AS item_count
             FROM project p
             ORDER BY p.pinned DESC, p.update_time DESC, p.id DESC LIMIT ?1 OFFSET ?2",
        )
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "prepare list query", e))?;
    let rows = stmt
        .query_map(params![limit, offset], parse_project_row)
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query projects", e))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| db_err("PROJECT_QUERY_FAILED", "parse project row", e))?);
    }
    Ok(ProjectListResponse { items, total })
}

#[tauri::command]
pub fn project_get(
    app: AppHandle,
    payload: ProjectIdPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<Project, String> {
    let conn = super::common::open_scoped_database(&app, context.as_ref())?;
    conn.query_row(
        "SELECT p.id, p.title, p.desc, p.children, p.archived, p.pinned,
                p.create_time, p.update_time,
                (SELECT COUNT(1) FROM project_item pi
                 WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(pi.projects, '[]'))
                               WHERE CAST(json_each.value AS INTEGER) = p.id))
         FROM project p WHERE p.id = ?1",
        params![payload.id],
        parse_project_row,
    )
    .map_err(|e| db_err("PROJECT_QUERY_FAILED", "get project", e))
}

#[tauri::command]
pub fn project_item_list(
    app: AppHandle,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<Vec<ProjectItem>, String> {
    let conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let mut stmt = conn
        .prepare(
            "SELECT pi.id, pi.title, pi.children, pi.parents, pi.projects, pi.project_item_type,
                    pi.ref_type, pi.ref_id, pi.content_id, COALESCE(c.count, 0), pi.create_time, pi.update_time, pi.tags
             FROM project_item pi
             LEFT JOIN content_snapshots c ON c.id = pi.content_id
             ORDER BY pi.create_time ASC",
        )
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "prepare items query", e))?;
    let rows = stmt
        .query_map([], parse_item_row)
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query items", e))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| db_err("PROJECT_QUERY_FAILED", "parse item row", e))?);
    }
    Ok(items)
}

#[tauri::command]
pub fn project_create(app: AppHandle, payload: CreateProjectPayload) -> Result<Project, String> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err("PROJECT_INVALID: title must not be empty".to_string());
    }
    let mut conn = schema::open_active_database(&app)?;
    crate::library_resources::check_write_scope(
        &conn,
        conn.database_name(),
        payload.resource_scope.as_ref(),
    )?;
    let (desc, contracts) = description_for_write(
        &conn,
        Some(payload.desc.unwrap_or_default()),
        payload.desc_nodes,
        payload.desc_contracts,
    )?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_CREATE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let project_id = next_project_id(&tx)?;
    tx.execute(
        "
        INSERT INTO project (title, desc, desc_contracts, children, archived, pinned, create_time, update_time, id)
        VALUES (?1, ?2, ?5, '[]', 0, 0, ?3, ?3, ?4)
        ",
        params![
            title,
            desc,
            now,
            project_id,
            contracts
        ],
    )
    .map_err(|e| db_err("PROJECT_CREATE_FAILED", "insert project", e))?;
    write_operation(&tx, "project", "insert", project_id, now)?;
    let project = query_project_by_id(&tx, project_id)?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_CREATE_FAILED", "commit transaction", e))?;
    Ok(project)
}

#[tauri::command]
pub fn project_update(
    app: AppHandle,
    payload: UpdateProjectPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<Project, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    crate::library_resources::check_write_scope(
        &conn,
        conn.database_name(),
        payload.resource_scope.as_ref(),
    )?;
    let (desc, contracts) = description_for_write(
        &conn,
        payload.desc,
        payload.desc_nodes,
        payload.desc_contracts,
    )?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "begin transaction", e))?;
    let current = query_project_by_id(&tx, payload.id)?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    let now = now_millis();
    tx.execute(
        "
        UPDATE project SET title = ?1, desc = COALESCE(?2,desc), desc_contracts=COALESCE(?7,desc_contracts), pinned = ?3, archived = ?4, update_time = ?5
        WHERE id = ?6
        ",
        params![
            payload.title.unwrap_or(current.title),
            desc,
            if payload.pinned.unwrap_or(current.pinned) {
                1
            } else {
                0
            },
            if payload.archived.unwrap_or(current.archived) {
                1
            } else {
                0
            },
            now,
            payload.id,
            contracts
        ],
    )
    .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "update project", e))?;
    write_operation(&tx, "project", "update", payload.id, now)?;
    let project = query_project_by_id(&tx, payload.id)?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "commit transaction", e))?;
    Ok(project)
}

#[tauri::command]
pub fn project_delete(
    app: AppHandle,
    payload: ProjectIdPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<i64, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "begin transaction", e))?;
    let children_raw = tx
        .query_row(
            "SELECT children FROM project WHERE id = ?1 LIMIT 1",
            params![payload.id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "query project", e))?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    let root_ids = parse_id_array(children_raw);
    let now = now_millis();
    let mut deleted = 0i64;
    for root_id in root_ids {
        deleted += detach_or_delete_subtree(&tx, None, root_id, payload.id)?;
    }
    tx.execute("DELETE FROM project WHERE id = ?1", params![payload.id])
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "delete project", e))?;
    write_operation(&tx, "project", "delete", payload.id, now)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_DELETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(deleted)
}

#[tauri::command]
pub fn project_item_create(
    app: AppHandle,
    payload: CreateProjectItemPayload,
) -> Result<ProjectItem, String> {
    let title = payload.title.trim().to_string();
    if title.is_empty() {
        return Err("PROJECT_ITEM_INVALID: title must not be empty".to_string());
    }
    let mut conn = schema::open_active_database(&app)?;
    crate::library_resources::check_write_scope(
        &conn,
        conn.database_name(),
        payload.resource_scope.as_ref(),
    )?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_CREATE_FAILED", "begin transaction", e))?;
    // 校验项目与父节点存在且属于同一棵树，避免跨项目污染冗余关系。
    query_project_by_id(&tx, payload.project_id)?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    if let Some(parent_id) = payload.parent_id {
        let parent_projects: Option<String> = tx
            .query_row(
                "SELECT projects FROM project_item WHERE id = ?1 LIMIT 1",
                params![parent_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("PROJECT_ITEM_CREATE_FAILED", "query parent", e))?;
        let Some(parent_projects) = parent_projects else {
            return Err("PROJECT_ITEM_NOT_FOUND: parent item does not exist".to_string());
        };
        if !parse_id_array(Some(parent_projects)).contains(&payload.project_id) {
            return Err("PROJECT_ITEM_INVALID: parent belongs to another project".to_string());
        }
    }
    let item_type = payload.item_type.unwrap_or_else(|| "document".to_string());
    let ref_type = payload.ref_type.clone().unwrap_or_default();
    let ref_id = payload.ref_id.unwrap_or(0);
    let now = now_millis();
    let count = payload.count.unwrap_or(0);
    // document 类型自持正文，其余类型挂引用
    let content_id = if item_type == "document" && ref_type.is_empty() {
        let content = payload.content.unwrap_or_else(|| {
            serde_json::json!([{ "type": "paragraph", "children": [{ "type": "formatted", "text": "" }] }])
        });
        Some(insert_content_record(
            &tx,
            &content,
            payload.contracts.as_ref(),
            count,
            now,
        )?)
    } else {
        None
    };
    let tags = payload.tags.unwrap_or_default();
    let tags_json = serde_json::json!(&tags).to_string();
    tx.execute(
        "
        INSERT INTO project_item
        (title, tags, children, parents, projects, project_item_type, ref_type, ref_id, content_id, white_board_content_id, create_time, update_time)
        VALUES (?1, ?7, '[]', '[]', '[]', ?2, ?3, ?4, ?5, NULL, ?6, ?6)
        ",
        params![title, item_type, ref_type, ref_id, content_id, now, tags_json],
    )
    .map_err(|e| db_err("PROJECT_ITEM_CREATE_FAILED", "insert item", e))?;
    let item_id = tx.last_insert_rowid();
    write_operation(&tx, "project-item", "insert", item_id, now)?;
    attach_item(&tx, payload.project_id, payload.parent_id, item_id)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_CREATE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(ProjectItem {
        id: item_id,
        title,
        tags,
        children: Vec::new(),
        parents: payload.parent_id.map(|p| vec![p]).unwrap_or_default(),
        projects: vec![payload.project_id],
        project_item_type: item_type,
        ref_type,
        ref_id,
        content_id,
        count: if content_id.is_some() { count } else { 0 },
        create_time: now,
        update_time: now,
    })
}

#[tauri::command]
pub fn project_item_update(
    app: AppHandle,
    payload: UpdateProjectItemPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<i64, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_UPDATE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let changed = tx
        .execute(
            "UPDATE project_item SET title = COALESCE(?1, title), update_time = ?2, tags = COALESCE(?4, tags) WHERE id = ?3",
            params![payload.title, now, payload.id, payload.tags.map(|tags| serde_json::json!(tags).to_string())],
        )
        .map_err(|e| db_err("PROJECT_ITEM_UPDATE_FAILED", "update item", e))?;
    if changed > 0 {
        write_operation(&tx, "project-item", "update", payload.id, now)?;
    }
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_UPDATE_FAILED", "commit transaction", e))?;
    Ok(changed as i64)
}

#[tauri::command]
pub fn project_item_delete(app: AppHandle, payload: ProjectIdPayload) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "begin transaction", e))?;
    let row = tx
        .query_row(
            "SELECT parents, projects FROM project_item WHERE id = ?1 LIMIT 1",
            params![payload.id],
            |row| {
                Ok((
                    parse_id_array(row.get::<_, Option<String>>(0)?),
                    parse_id_array(row.get::<_, Option<String>>(1)?),
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "query item", e))?
        .ok_or_else(|| "PROJECT_ITEM_NOT_FOUND: item does not exist".to_string())?;
    let (parents, projects) = row;
    let owner_project = projects.first().copied().unwrap_or(0);
    let parent_id = parents.first().copied();
    let deleted = detach_or_delete_subtree(&tx, parent_id, payload.id, owner_project)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(deleted)
}

// 一次读取目录，批量删除嵌套挂载时沿扁平化后的边重建父引用。
pub(super) fn remove_media_mounts(
    tx: &Connection,
    refs: &[super::media_notes::MediaNoteRef],
    now: i64,
) -> Result<(), String> {
    use std::collections::{BTreeSet, HashMap, HashSet};
    let targets: HashSet<_> = refs
        .iter()
        .map(|r| (r.kind.project_item_type(), r.id))
        .collect();
    let mut removed = HashMap::new();
    let mut nodes = HashMap::new();
    let mut projects = BTreeSet::new();
    let mut stmt=tx.prepare("SELECT id,children,parents,projects,project_item_type,ref_type,ref_id,content_id FROM project_item").map_err(|e|e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let id: i64 = row.get(0).map_err(|e| e.to_string())?;
        let children = parse_id_array(row.get(1).map_err(|e| e.to_string())?);
        let parents = parse_id_array(row.get(2).map_err(|e| e.to_string())?);
        let target = row.get::<_, Option<i64>>(6).map_err(|e| e.to_string())?;
        if target.is_some_and(|value| {
            [4, 5].iter().any(|&col| {
                row.get::<_, String>(col)
                    .is_ok_and(|kind| targets.contains(&(kind.as_str(), value)))
            })
        }) {
            removed.insert(id, row.get::<_, Option<i64>>(7).map_err(|e| e.to_string())?);
            projects.extend(parse_id_array(row.get(3).map_err(|e| e.to_string())?));
        }
        nodes.insert(id, (children, parents));
    }
    if removed.is_empty() {
        return Ok(());
    }
    let promote = |ids: &[i64]| {
        let mut pending = ids.iter().copied().rev().collect::<Vec<_>>();
        let mut seen = HashSet::new();
        let mut result = Vec::new();
        while let Some(id) = pending.pop() {
            if !seen.insert(id) {
                continue;
            }
            if let Some((children, _)) = nodes.get(&id) {
                if removed.contains_key(&id) {
                    pending.extend(children.iter().rev().copied())
                } else {
                    result.push(id)
                }
            }
        }
        result
    };
    let mut roots = tx
        .prepare("SELECT id,children FROM project")
        .map_err(|e| e.to_string())?;
    for root in roots
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, parse_id_array(r.get(1)?))))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?
    {
        let (project, children) = root;
        if children.iter().any(|id| removed.contains_key(id)) {
            set_children_at(tx, project, 0, &promote(&children), now)?;
            projects.insert(project);
        }
    }
    let mut new_parents: HashMap<i64, BTreeSet<i64>> = HashMap::new();
    for (&id, (children, _)) in &nodes {
        if removed.contains_key(&id) || !children.iter().any(|child| removed.contains_key(child)) {
            continue;
        }
        let next = promote(children);
        set_children_at(tx, 0, id, &next, now)?;
        for child in next {
            new_parents.entry(child).or_default().insert(id);
        }
    }
    for (id, (_, mut parents)) in nodes {
        if removed.contains_key(&id) {
            continue;
        }
        let old = parents.clone();
        parents.retain(|p| !removed.contains_key(p));
        for parent in new_parents.remove(&id).unwrap_or_default() {
            if !parents.contains(&parent) {
                parents.push(parent)
            }
        }
        if parents != old {
            tx.execute(
                "UPDATE project_item SET parents=?1,update_time=MAX(update_time+1,?2) WHERE id=?3",
                params![serialize_id_array(&parents), now, id],
            )
            .map_err(|e| e.to_string())?;
            write_operation(tx, "project-item", "update", id, now)?;
        }
    }
    for (id, body) in removed {
        tx.execute("DELETE FROM project_item WHERE id=?1", [id])
            .map_err(|e| e.to_string())?;
        if let Some(body) = body {
            release_content_reference(tx, body)?;
        }
        write_operation(tx, "project-item", "delete", id, now)?;
    }
    touch_projects(tx, &projects)
}

fn children_at(tx: &Connection, project_id: i64, parent_id: i64) -> Result<Vec<i64>, String> {
    let project = query_project_by_id(tx, project_id)?
        .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
    if parent_id == 0 {
        return Ok(project.children);
    }
    let row = tx
        .query_row(
            "SELECT projects, children FROM project_item WHERE id = ?1 LIMIT 1",
            params![parent_id],
            |row| {
                Ok((
                    parse_id_array(row.get::<_, Option<String>>(0)?),
                    parse_id_array(row.get::<_, Option<String>>(1)?),
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query parent children", e))?;
    let Some((projects, children)) = row else {
        return Err("PROJECT_ITEM_NOT_FOUND: 父文档不在指定项目中".to_string());
    };
    if !projects.contains(&project_id) {
        return Err("PROJECT_ITEM_INVALID: 父文档不在指定项目中".to_string());
    }
    Ok(children)
}

fn set_children_at(
    tx: &Connection,
    project_id: i64,
    parent_id: i64,
    children: &[i64],
    now: i64,
) -> Result<(), String> {
    if parent_id == 0 {
        tx.execute(
            "UPDATE project SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(children), now, project_id],
        )
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "update project children", e))?;
    } else {
        tx.execute(
            "UPDATE project_item SET children = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3",
            params![serialize_id_array(children), now, parent_id],
        )
        .map_err(|e| db_err("PROJECT_UPDATE_FAILED", "update parent children", e))?;
        write_operation(tx, "project-item", "update", parent_id, now)?;
    }
    Ok(())
}

fn is_descendant(
    tx: &Connection,
    ancestor_id: i64,
    maybe_descendant_id: i64,
) -> Result<bool, String> {
    let subtree = collect_subtree(tx, &[ancestor_id])?;
    Ok(subtree.iter().skip(1).any(|&id| id == maybe_descendant_id))
}

fn content_fallback_title(
    tx: &Connection,
    content_id: i64,
    fallback: &str,
) -> Result<String, String> {
    let raw = tx
        .query_row(
            "SELECT content FROM content_snapshots WHERE id = ?1 LIMIT 1",
            params![content_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_QUERY_FAILED", "query content title", e))?
        .flatten();
    let plain = super::common::json_content_plain_text(raw);
    let trimmed = plain.trim();
    if trimmed.is_empty() {
        return Ok(fallback.to_string());
    }
    let first_line = trimmed.lines().next().unwrap_or(trimmed).trim();
    let title: String = first_line.chars().take(30).collect();
    if title.is_empty() {
        Ok(fallback.to_string())
    } else {
        Ok(title)
    }
}

fn link_project_item_in_tx(
    tx: &Connection,
    payload: &LinkProjectItemPayload,
) -> Result<ProjectDocumentMutationResult, String> {
    let children = children_at(tx, payload.project_id, payload.parent_id)?;
    let parent_opt = (payload.parent_id != 0).then_some(payload.parent_id);

    if payload.source_type == "document" {
        let row = tx
            .query_row(
                "SELECT project_item_type, content_id FROM project_item WHERE id = ?1 LIMIT 1",
                params![payload.source_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?
                            .unwrap_or_else(|| "document".to_string()),
                        row.get::<_, Option<i64>>(1)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "query source document", e))?;
        let Some((item_type, content_id)) = row else {
            return Err("PROJECT_ITEM_NOT_FOUND: 来源项目文档不存在".to_string());
        };
        if item_type != "document" {
            return Err("PROJECT_ITEM_INVALID: 来源项目文档不存在".to_string());
        }
        let cid = content_id.unwrap_or(0);
        if let Some(index) = children.iter().position(|&id| id == payload.source_id) {
            return Ok(ProjectDocumentMutationResult {
                project_id: payload.project_id,
                parent_id: payload.parent_id,
                document_id: payload.source_id,
                content_id: cid,
                index,
                still_mounted: true,
                changed: Some(false),
            });
        }
        if payload.parent_id == payload.source_id
            || (payload.parent_id != 0 && is_descendant(tx, payload.source_id, payload.parent_id)?)
        {
            return Err("PROJECT_ITEM_INVALID: 不能将文档关联到自身或子文档下".to_string());
        }
        attach_item(tx, payload.project_id, parent_opt, payload.source_id)?;
        let mut affected = std::collections::BTreeSet::new();
        recompute_subtree_memberships(tx, &[payload.source_id], &mut affected)?;
        if !affected.is_empty() {
            touch_projects(tx, &affected)?;
        }
        return Ok(ProjectDocumentMutationResult {
            project_id: payload.project_id,
            parent_id: payload.parent_id,
            document_id: payload.source_id,
            content_id: cid,
            index: children.len(),
            still_mounted: true,
            changed: Some(true),
        });
    }

    if payload.source_type != "card" && payload.source_type != "article" {
        return Err("PROJECT_ITEM_INVALID: 无效的关联来源".to_string());
    }
    let source = if payload.source_type == "card" {
        tx.query_row(
            "SELECT c.id, '' FROM cards e JOIN contents c ON c.id = e.content_id WHERE e.id = ?1 LIMIT 1",
            params![payload.source_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "query source card", e))?
    } else {
        tx.query_row(
            "SELECT c.id, e.title FROM articles e JOIN contents c ON c.id = e.content_id WHERE e.id = ?1 AND e.is_delete = 0 LIMIT 1",
            params![payload.source_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "query source article", e))?
    };
    let Some((content_id, source_title)) = source else {
        return Err(if payload.source_type == "card" {
            "PROJECT_ITEM_NOT_FOUND: 来源卡片或正文不存在".to_string()
        } else {
            "PROJECT_ITEM_NOT_FOUND: 来源文章或正文不存在".to_string()
        });
    };

    // 幂等检查：目标目录下已有相同 (ref_type, ref_id, content_id) 挂载
    let existing = tx
        .query_row(
            "SELECT i.id, CAST(edge.key AS INTEGER) FROM json_each(?1) edge
             JOIN project_item i ON i.id = CAST(edge.value AS INTEGER)
             WHERE i.ref_type = ?2 AND i.ref_id = ?3 AND i.content_id = ?4
             ORDER BY CAST(edge.key AS INTEGER) LIMIT 1",
            params![
                serialize_id_array(&children),
                payload.source_type,
                payload.source_id,
                content_id
            ],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as usize)),
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "check existing link", e))?;
    if let Some((document_id, index)) = existing {
        return Ok(ProjectDocumentMutationResult {
            project_id: payload.project_id,
            parent_id: payload.parent_id,
            document_id,
            content_id,
            index,
            still_mounted: true,
            changed: Some(false),
        });
    }

    let now = now_millis();
    let title = if !source_title.trim().is_empty() {
        source_title.trim().to_string()
    } else {
        content_fallback_title(
            tx,
            content_id,
            if payload.source_type == "card" {
                "未命名卡片"
            } else {
                "未命名文章"
            },
        )?
    };

    tx.execute(
        "UPDATE contents SET ref_count = ref_count + 1, update_time = ?2 WHERE id = ?1",
        params![content_id, now],
    )
    .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "increment content ref_count", e))?;
    tx.execute(
        "DELETE FROM content_pending_releases WHERE content_id = ?1",
        params![content_id],
    )
    .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "clear pending release", e))?;
    write_operation(tx, "content", "update", content_id, now)?;

    tx.execute(
        "INSERT INTO project_item
         (title, tags, children, parents, projects, project_item_type, ref_type, ref_id, content_id, white_board_content_id, create_time, update_time)
         VALUES (?1, '[]', '[]', '[]', '[]', 'document', ?2, ?3, ?4, NULL, ?5, ?5)",
        params![title, payload.source_type, payload.source_id, content_id, now],
    )
    .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "insert linked project item", e))?;
    let document_id = tx.last_insert_rowid();
    write_operation(tx, "project-item", "insert", document_id, now)?;
    attach_item(tx, payload.project_id, parent_opt, document_id)?;

    Ok(ProjectDocumentMutationResult {
        project_id: payload.project_id,
        parent_id: payload.parent_id,
        document_id,
        content_id,
        index: children.len(),
        still_mounted: true,
        changed: Some(true),
    })
}

fn remove_project_item_at_in_tx(
    tx: &Connection,
    payload: &RemoveProjectItemAtPayload,
) -> Result<ProjectDocumentMutationResult, String> {
    let source = children_at(tx, payload.project_id, payload.parent_id)?;
    let Some(source_index) = source.iter().position(|&id| id == payload.document_id) else {
        return Err("PROJECT_ITEM_NOT_FOUND: 文档已不在指定位置，请重新读取目录".to_string());
    };
    let row = tx
        .query_row(
            "SELECT project_item_type, content_id FROM project_item WHERE id = ?1 LIMIT 1",
            params![payload.document_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?
                        .unwrap_or_else(|| "document".to_string()),
                    row.get::<_, Option<i64>>(1)?,
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "query document", e))?;
    let Some((item_type, content_id)) = row else {
        return Err("PROJECT_ITEM_NOT_FOUND: 文档已不在指定位置，请重新读取目录".to_string());
    };
    if item_type != "document" {
        return Err("PROJECT_ITEM_INVALID: 指定条目不是项目文档".to_string());
    }
    let root_parent = (payload.parent_id != 0).then_some(payload.parent_id);
    detach_or_delete_subtree(tx, root_parent, payload.document_id, payload.project_id)?;
    let still_mounted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM project_item WHERE id = ?1)",
            params![payload.document_id],
            |row| row.get(0),
        )
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "check still mounted", e))?;
    Ok(ProjectDocumentMutationResult {
        project_id: payload.project_id,
        parent_id: payload.parent_id,
        document_id: payload.document_id,
        content_id: content_id.unwrap_or(0),
        index: source_index,
        still_mounted,
        changed: None,
    })
}

fn move_project_item_in_tx(
    tx: &Connection,
    payload: &MoveProjectItemPayload,
) -> Result<ProjectDocumentMutationResult, String> {
    let source = children_at(tx, payload.project_id, payload.parent_id)?;
    let Some(source_index) = source.iter().position(|&id| id == payload.document_id) else {
        return Err("PROJECT_ITEM_NOT_FOUND: 文档已不在指定位置，请重新读取目录".to_string());
    };
    let row = tx
        .query_row(
            "SELECT title, content_id, parents FROM project_item WHERE id = ?1 LIMIT 1",
            params![payload.document_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    parse_id_array(row.get::<_, Option<String>>(2)?),
                ))
            },
        )
        .optional()
        .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "query source document", e))?;
    let Some((title, content_id, mut parents)) = row else {
        return Err("PROJECT_ITEM_NOT_FOUND: 文档已不在指定位置，请重新读取目录".to_string());
    };
    if title != payload.document_title {
        return Err(
            "PROJECT_ITEM_INVALID: 源文档 ID 与标题不匹配，请重新核对要移动的文档及其当前标题"
                .to_string(),
        );
    }
    if payload.target_document_id == payload.document_id {
        return Err("PROJECT_ITEM_INVALID: 不能相对于文档自身移动".to_string());
    }

    let (target_parent_id, insert_index) = match payload.placement.as_str() {
        "inside" => {
            if payload.target_parent_id.is_some() {
                return Err(
                    "PROJECT_ITEM_INVALID: inside 不接受 targetParentId，请直接指定要移入的 targetDocumentId"
                        .to_string(),
                );
            }
            let target_children =
                children_at(tx, payload.target_project_id, payload.target_document_id)?;
            let filtered_len = target_children
                .iter()
                .filter(|&&id| id != payload.document_id)
                .count();
            (payload.target_document_id, filtered_len)
        }
        "before" | "after" => {
            if payload.target_document_id == 0 {
                return Err("PROJECT_ITEM_INVALID: 项目根目录只支持 inside".to_string());
            }
            let target_project = query_project_by_id(tx, payload.target_project_id)?
                .ok_or_else(|| "PROJECT_NOT_FOUND: project does not exist".to_string())?;
            let anchor_parents_raw = tx
                .query_row(
                    "SELECT parents FROM project_item WHERE id = ?1 LIMIT 1",
                    params![payload.target_document_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "query anchor document", e))?;
            let Some(anchor_parents_raw) = anchor_parents_raw else {
                return Err("PROJECT_ITEM_NOT_FOUND: 目标文档不存在，请重新读取目录".to_string());
            };
            let resolved_parent = if let Some(tp) = payload.target_parent_id {
                tp
            } else {
                let mut candidate_parents = Vec::new();
                for p in parse_id_array(anchor_parents_raw) {
                    let parent_row = tx
                        .query_row(
                            "SELECT projects, children FROM project_item WHERE id = ?1 LIMIT 1",
                            params![p],
                            |row| {
                                Ok((
                                    parse_id_array(row.get::<_, Option<String>>(0)?),
                                    parse_id_array(row.get::<_, Option<String>>(1)?),
                                ))
                            },
                        )
                        .optional()
                        .map_err(|e| {
                            db_err("PROJECT_ITEM_MOVE_FAILED", "query anchor parent", e)
                        })?;
                    if let Some((p_projects, p_children)) = parent_row {
                        if p_projects.contains(&payload.target_project_id)
                            && p_children.contains(&payload.target_document_id)
                        {
                            candidate_parents.push(p);
                        }
                    }
                }
                if target_project
                    .children
                    .contains(&payload.target_document_id)
                {
                    candidate_parents.push(0);
                }
                if candidate_parents.is_empty() {
                    return Err(
                        "PROJECT_ITEM_NOT_FOUND: 目标文档不在指定项目中，请重新读取目录"
                            .to_string(),
                    );
                }
                if candidate_parents.len() > 1 {
                    return Err(
                        "PROJECT_ITEM_INVALID: 目标文档在该项目有多处挂载，请用 targetParentId 指定目标挂载的父文档"
                            .to_string(),
                    );
                }
                candidate_parents[0]
            };
            let filtered: Vec<i64> = children_at(tx, payload.target_project_id, resolved_parent)?
                .into_iter()
                .filter(|&id| id != payload.document_id)
                .collect();
            let Some(anchor_index) = filtered
                .iter()
                .position(|&id| id == payload.target_document_id)
            else {
                return Err(
                    "PROJECT_ITEM_NOT_FOUND: 目标文档已不在指定父目录，请重新读取目录".to_string(),
                );
            };
            let offset = if payload.placement == "after" { 1 } else { 0 };
            (resolved_parent, anchor_index + offset)
        }
        _ => {
            return Err(
                "PROJECT_ITEM_INVALID: placement 必须是 before、after 或 inside".to_string(),
            )
        }
    };

    if target_parent_id == payload.document_id
        || (target_parent_id != 0 && is_descendant(tx, payload.document_id, target_parent_id)?)
    {
        return Err(
            "PROJECT_ITEM_INVALID: 不能移动到该位置，请核对目标是否为自己或后代".to_string(),
        );
    }

    let same_dir = payload.parent_id == target_parent_id
        && (target_parent_id != 0 || payload.project_id == payload.target_project_id);
    let target_children_before = children_at(tx, payload.target_project_id, target_parent_id)?;
    if !same_dir && target_children_before.contains(&payload.document_id) {
        return Err("PROJECT_ITEM_INVALID: 目标位置已挂载此文档".to_string());
    }

    if !same_dir || insert_index != source_index {
        let now = now_millis();
        let mut affected =
            std::collections::BTreeSet::from([payload.project_id, payload.target_project_id]);
        for parent in [payload.parent_id, target_parent_id] {
            if parent != 0 {
                let raw = tx
                    .query_row(
                        "SELECT projects FROM project_item WHERE id = ?1 LIMIT 1",
                        params![parent],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "query parent projects", e))?
                    .flatten();
                affected.extend(parse_id_array(raw));
            }
        }

        // 从源目录摘除
        let next_source: Vec<i64> = source
            .into_iter()
            .filter(|&id| id != payload.document_id)
            .collect();
        set_children_at(tx, payload.project_id, payload.parent_id, &next_source, now)?;

        // 插入目标目录指定位置
        let mut next_target: Vec<i64> =
            children_at(tx, payload.target_project_id, target_parent_id)?
                .into_iter()
                .filter(|&id| id != payload.document_id)
                .collect();
        let bounded = insert_index.min(next_target.len());
        next_target.insert(bounded, payload.document_id);
        set_children_at(
            tx,
            payload.target_project_id,
            target_parent_id,
            &next_target,
            now,
        )?;

        // 更新 document.parents
        if payload.parent_id != 0 {
            parents.retain(|&p| p != payload.parent_id);
        }
        if target_parent_id != 0 && !parents.contains(&target_parent_id) {
            parents.push(target_parent_id);
        }
        tx.execute(
            "UPDATE project_item SET parents = ?1, update_time = ?2 WHERE id = ?3",
            params![serialize_id_array(&parents), now, payload.document_id],
        )
        .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "update document parents", e))?;
        write_operation(tx, "project-item", "update", payload.document_id, now)?;

        recompute_subtree_memberships(tx, &[payload.document_id], &mut affected)?;
        touch_projects(tx, &affected)?;
    }

    Ok(ProjectDocumentMutationResult {
        project_id: payload.target_project_id,
        parent_id: target_parent_id,
        document_id: payload.document_id,
        content_id: content_id.unwrap_or(0),
        index: insert_index,
        still_mounted: true,
        changed: None,
    })
}

#[tauri::command]
pub fn project_item_link(
    app: AppHandle,
    payload: LinkProjectItemPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<ProjectDocumentMutationResult, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "begin transaction", e))?;
    let result = link_project_item_in_tx(&tx, &payload)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_LINK_FAILED", "commit transaction", e))?;
    if result.changed == Some(true) {
        trigger_reconcile(&app);
    }
    Ok(result)
}

#[tauri::command]
pub fn project_item_remove_at(
    app: AppHandle,
    payload: RemoveProjectItemAtPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<ProjectDocumentMutationResult, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "begin transaction", e))?;
    let result = remove_project_item_at_in_tx(&tx, &payload)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_DELETE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(result)
}

#[tauri::command]
pub fn project_item_move(
    app: AppHandle,
    payload: MoveProjectItemPayload,
    context: Option<super::common::DatabaseCommandContext>,
) -> Result<ProjectDocumentMutationResult, String> {
    let mut conn = super::common::open_scoped_database(&app, context.as_ref())?;
    let tx = conn
        .transaction()
        .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "begin transaction", e))?;
    let result = move_project_item_in_tx(&tx, &payload)?;
    tx.commit()
        .map_err(|e| db_err("PROJECT_ITEM_MOVE_FAILED", "commit transaction", e))?;
    trigger_reconcile(&app);
    Ok(result)
}
