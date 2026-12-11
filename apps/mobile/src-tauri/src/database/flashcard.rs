// 闪卡数据库命令 facade。具体实现按职责拆分到各子模块，保持导出路径与 command 名称不变。

#[path = "flashcard_cards.rs"]
mod flashcard_cards;
#[path = "flashcard_common.rs"]
mod flashcard_common;
#[path = "flashcard_decks.rs"]
mod flashcard_decks;
#[path = "flashcard_review.rs"]
mod flashcard_review;
#[path = "flashcard_schedule.rs"]
mod flashcard_schedule;
#[path = "flashcard_types.rs"]
mod flashcard_types;

pub use flashcard_cards::*;
pub use flashcard_decks::*;
pub use flashcard_review::*;

#[tauri::command]
pub fn plugin_flashcards(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    token: String,
    database: String,
    plugin_id: String,
    method: String,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    crate::provider_settings::validate_plugin_id(&plugin_id)?;
    let result = crate::plugin_transport::with_database(&token, &database, || {
        let mut conn = crate::database::schema::open_active_database(&app)?;
        if conn.database_name() != database {
            return Err("插件工作区已失效".into());
        }
        plugin_call(&mut conn, &method, payload)
    })?;
    if method != "listDecks" {
        crate::database::reconcile::trigger_reconcile(&app, &database);
    }
    Ok(result)
}

pub(super) fn plugin_call(
    conn: &mut rusqlite::Connection,
    method: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    match method {
        "listDecks" => serde_json::to_value(flashcard_decks::list_decks(conn)?),
        "createDeck" => serde_json::to_value(flashcard_decks::create_deck(
            conn,
            serde_json::from_value(payload).map_err(|e| e.to_string())?,
        )?),
        "createCard" => serde_json::to_value(flashcard_cards::create_card(
            conn,
            serde_json::from_value(payload).map_err(|e| e.to_string())?,
        )?),
        "createCards" => serde_json::to_value(flashcard_cards::create_cards(
            conn,
            serde_json::from_value(payload).map_err(|e| e.to_string())?,
        )?),
        "getCard" => serde_json::to_value(flashcard_common::query_card_by_id(
            conn,
            payload.as_i64().ok_or("闪卡编号无效")?,
        )?),
        "updateCard" => serde_json::to_value(flashcard_cards::update_card(
            conn,
            serde_json::from_value(payload).map_err(|e| e.to_string())?,
        )?),
        _ => return Err("移动端尚未开放此闪卡操作".into()),
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
pub(super) fn stress_native_writes(
    conn: &mut rusqlite::Connection,
    mut question: serde_json::Value,
) -> Result<Vec<&'static str>, String> {
    use serde::de::DeserializeOwned;
    use serde_json::json;
    fn payload<T: DeserializeOwned>(value: serde_json::Value) -> Result<T, String> {
        serde_json::from_value(value).map_err(|error| error.to_string())
    }
    let mut paths = Vec::new();
    let deck = flashcard_decks::create_deck(
        conn,
        payload(json!({"name":"all native transaction paths"}))?,
    )?;
    paths.push("createDeck");
    question["deckId"] = json!(deck.id);
    question["type"] = json!("qa");
    question["data"] = json!({"answer":"retained native answer"});
    let cards = flashcard_cards::create_cards(conn, payload(json!([question.clone(), question]))?)?;
    paths.push("createCards");
    let card = cards.first().ok_or("native pressure card missing")?;
    flashcard_cards::update_card(
        conn,
        payload(json!({"id":card.id,"tags":["native paths"]}))?,
    )?;
    paths.push("updateCard");
    let review = flashcard_review::submit_review(
        conn,
        payload(
            json!({"cardId":card.id,"deckId":deck.id,"rating":"normal","notes":"native path review"}),
        )?,
    )?;
    paths.push("submitReview");
    flashcard_review::undo_review_on_conn(conn, review.undo, flashcard_common::now_millis())?;
    paths.push("undoReview");
    let reset = flashcard_cards::reset_card_progress(conn, card.id)?;
    paths.push("resetProgress");
    flashcard_cards::restore_card_progress(conn, reset.previous)?;
    paths.push("restoreProgress");
    flashcard_cards::bury_card(
        conn,
        payload(json!({"cardId":card.id,"buriedUntil":flashcard_common::now_millis()+3_600_000}))?,
    )?;
    paths.push("buryCard");
    flashcard_cards::unbury_cards(conn, payload(json!({"cardIds":[card.id]}))?)?;
    paths.push("unburyCards");
    let scheduled =
        flashcard_cards::reschedule_cards(conn, payload(json!({"cardIds":[card.id],"days":3}))?)?;
    paths.push("rescheduleCards");
    flashcard_cards::restore_rescheduled(conn, payload(json!({"snapshots":scheduled.previous}))?)?;
    paths.push("restoreRescheduled");
    flashcard_cards::delete_card(conn, payload(json!({"id":card.id}))?)?;
    paths.push("deleteCard");
    flashcard_decks::delete_deck(conn, payload(json!({"id":deck.id}))?)?;
    paths.push("deleteDeck");
    Ok(paths)
}

#[cfg(test)]
mod plugin_tests {
    use super::*;
    use serde_json::json;

    fn database() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn every_native_write_keeps_durable_capture_before_cross_device_conversion() {
        let mut db = database();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)").unwrap();
        crate::database::capture::configure(
            &mut db,
            &crate::database::capture::CaptureConfiguration {
                source_id: "source".into(),
                generation: "generation".into(),
                epoch: "epoch".into(),
                actor: "native".into(),
                profile_hash: "a".repeat(64),
                tables: vec![
                    "flashcard_decks".into(),
                    "flashcard_reviews".into(),
                    "flashcards".into(),
                ],
            },
        )
        .unwrap();
        let paths = stress_native_writes(
            &mut db,
            json!({"prompt":[],"promptContracts":{},"detail":[],"detailContracts":{}}),
        )
        .unwrap();
        let captures: usize = db
            .query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            captures,
            paths.len(),
            "each native transaction must retain its own input"
        );
        for table in ["flashcard_decks", "flashcards", "flashcard_reviews"] {
            assert_eq!(
                db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn extracted_review_command_keeps_native_capture_and_business_rollback_on_raw_connection() {
        let mut db = database();
        let deck = plugin_call(&mut db, "createDeck", json!({"name":"review capture"})).unwrap();
        let card = plugin_call(
            &mut db,
            "createCard",
            json!({"deckId":deck["id"],"type":"qa","prompt":[],"data":{"answer":"answer"}}),
        )
        .unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)").unwrap();
        crate::database::capture::configure(
            &mut db,
            &crate::database::capture::CaptureConfiguration {
                source_id: "source".into(),
                generation: "generation".into(),
                epoch: "epoch".into(),
                actor: "native".into(),
                profile_hash: "a".repeat(64),
                tables: vec![
                    "flashcard_decks".into(),
                    "flashcard_reviews".into(),
                    "flashcards".into(),
                ],
            },
        )
        .unwrap();
        db.execute_batch("CREATE TEMP TRIGGER fail_review_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'review capture fault');END").unwrap();
        let request = || {
            serde_json::from_value(
                json!({"cardId":card["id"],"deckId":deck["id"],"rating":"normal"}),
            )
            .unwrap()
        };
        assert!(submit_review(&mut db, request())
            .unwrap_err()
            .contains("review capture fault"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM flashcard_reviews", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT review_count FROM flashcards", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER fail_review_capture")
            .unwrap();
        submit_review(&mut db, request()).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let update = || serde_json::from_value(json!({"id":card["id"],"tags":["edited"]})).unwrap();
        db.execute_batch("CREATE TEMP TRIGGER fail_edit_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'edit capture fault');END").unwrap();
        assert!(flashcard_cards::update_card(&mut db, update())
            .unwrap_err()
            .contains("edit capture fault"));
        assert_eq!(
            db.query_row("SELECT tags FROM flashcards", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "[]"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute_batch("DROP TRIGGER fail_edit_capture").unwrap();
        let edited = flashcard_cards::update_card(&mut db, update()).unwrap();
        assert_eq!(edited.tags, vec!["edited"]);
        assert_eq!(edited.review_count, 1);
        let unprepared = serde_json::from_value(json!({"id":card["id"],"prompt":[]})).unwrap();
        assert!(flashcard_cards::update_card(&mut db, unprepared)
            .unwrap_err()
            .contains("契约"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    fn deck(conn: &mut rusqlite::Connection) -> i64 {
        plugin_call(conn, "createDeck", json!({"name":"学习"})).unwrap()["id"]
            .as_i64()
            .unwrap()
    }
    #[test]
    fn plugin_flashcard_decks_and_cards_stay_in_given_database() {
        let mut first = database();
        let mut second = database();
        let id = deck(&mut first);
        let card = plugin_call(
            &mut first,
            "createCard",
            json!({"deckId":id,"type":"qa","prompt":[],"data":{"answer":"答案"}}),
        )
        .unwrap();
        assert_eq!(card["deckId"], id);
        first.execute_batch("INSERT INTO vibe_learning_project(id,title,create_time,update_time)VALUES(1,'source',1,1);INSERT INTO vl_quiz_set(id,project_id,name,create_time,update_time)VALUES(1,1,'source',1,1);INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,data,create_time,update_time)VALUES(91,1,'qa','[]','{}',1,1)").unwrap();
        let card_id = card["id"].as_i64().unwrap();
        first
            .execute(
                "UPDATE flashcards SET source_quiz_item_id=91 WHERE id=?1",
                [card_id],
            )
            .unwrap();
        let linked = flashcard_common::query_card_by_id(&first, card_id).unwrap();
        assert_eq!(
            serde_json::to_value(linked).unwrap()["sourceQuizItemId"],
            91
        );
        assert_eq!(
            plugin_call(&mut second, "listDecks", json!({})).unwrap(),
            json!([])
        );
        assert!(plugin_call(
            &mut second,
            "createCard",
            json!({"deckId":id,"type":"qa","prompt":[]})
        )
        .is_err());
        assert!(plugin_call(&mut first, "generate", json!({})).is_err());
    }
    #[test]
    fn plugin_flashcard_reference_identity_failure_rolls_back_card_and_counts() {
        let mut conn = database();
        let id = deck(&mut conn);
        conn.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,10,10,'[]',0,1)", []).unwrap();
        let input = json!({"deckId":id,"type":"qa","prompt":[],"references":[{"refType":"content","contentId":1,"contentCreatedAt":10,"title":"正确"},{"refType":"content","contentId":1,"contentCreatedAt":11,"title":"旧身份"}]});
        assert!(plugin_call(&mut conn, "createCard", input)
            .unwrap_err()
            .contains("身份"));
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM flashcards", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT ref_count FROM contents WHERE id=1", [], |row| row
                .get::<_, i64>(
                0
            ))
            .unwrap(),
            1
        );
    }
    #[test]
    fn plugin_flashcard_custom_reference_owns_a_new_content_record() {
        let mut conn = database();
        let id = deck(&mut conn);
        let card = plugin_call(&mut conn, "createCard", json!({"deckId":id,"type":"qa","prompt":[],"references":[{"refType":"custom","customContent":[],"contracts":{},"count":0,"title":"资料"}]})).unwrap();
        assert_eq!(card["references"][0]["refType"], "custom");
        assert_eq!(
            conn.query_row("SELECT ref_count FROM contents", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
    #[test]
    fn logical_candidate_creation_rolls_back_all_children() {
        let mut conn = database();
        let deck = deck(&mut conn);
        let result = plugin_call(
            &mut conn,
            "createCards",
            json!([
                {"deckId":deck,"type":"qa","prompt":[],"data":{"answer":"A"}},
                {"deckId":-1,"type":"qa","prompt":[],"data":{"answer":"B"}}
            ]),
        );
        assert!(result.is_err());
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM flashcards", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
        let cards = plugin_call(
            &mut conn,
            "createCards",
            json!([
                {"deckId":deck,"type":"qa","prompt":[],"data":{"answer":"A"}},
                {"deckId":deck,"type":"qa","prompt":[],"data":{"answer":"B"}}
            ]),
        )
        .unwrap();
        assert_eq!(
            cards
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c["data"]["answer"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["A", "B"]
        );
    }
}
