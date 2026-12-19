//! 移动端随机漫步（random-walk）：与桌面端共用主库表 `walk_visits` 与 `walk_daily_decks`，
//! 零 Schema 变更，抽样口径与存储格式完全对齐桌面端，纯本地 SQL 运行、零 AI 依赖。

use std::collections::HashSet;

use chrono::{Local, NaiveDate, TimeZone, Weekday};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use super::common::{open_scoped_database, DatabaseCommandContext};

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

const DECK_SIZE: usize = 5;
const MIN_WORDS: usize = 30;
const TITLE_CHARS: usize = 80;
const FIRST_LINE_CHARS: usize = 140;
const MAX_PREVIEW_PARAGRAPHS: usize = 12;
const MAX_PREVIEW_BLOCKS: usize = 16;
const DAY_MS: f64 = 86_400_000.0;
const DEFAULT_NEIGHBOR_LIMIT: usize = 3;
const MAX_NEIGHBOR_LIMIT: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct WalkRef {
    pub kind: String,
    pub id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum WalkReason {
    Random,
    Stale { days: i64 },
    OnThisDay { years: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWalkEntry {
    #[serde(rename = "ref")]
    item_ref: WalkRef,
    reason: WalkReason,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkItem {
    #[serde(rename = "ref")]
    pub item_ref: WalkRef,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotation_type: Option<String>,
    pub create_time: i64,
    pub update_time: i64,
    pub last_seen_time: Option<i64>,
    pub reason: WalkReason,
    pub content_id: Option<i64>,
    pub words: i64,
    pub is_top: bool,
    pub first_line: String,
    pub paragraphs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<Value>>,
    #[serde(default)]
    pub truncated: bool,
    pub excerpt: Option<String>,
    pub note: Option<String>,
    pub source: Option<String>,
    pub diary_date: Option<String>,
    pub diary_type: Option<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkDailyDeck {
    pub date: String,
    pub items: Vec<WalkItem>,
    pub cursor: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkNeighbor {
    #[serde(rename = "ref")]
    pub item_ref: WalkRef,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotation_type: Option<String>,
    /// "link" | "tag"
    pub relation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_tag: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct WalkCandidate {
    pub kind: String,
    pub id: i64,
    pub create_time: i64,
    pub update_time: i64,
    pub last_seen_time: Option<i64>,
    pub date_key: String,
}

#[derive(Debug, Clone)]
pub(crate) struct WalkSample {
    pub candidate: WalkCandidate,
    pub reason: WalkReason,
}

fn is_valid_kind(kind: &str) -> bool {
    KINDS.contains(&kind)
}

fn validate_kinds(kinds: &[String]) -> Result<(), String> {
    if kinds.iter().any(|kind| !is_valid_kind(kind)) {
        return Err("WALK_KIND_INVALID".into());
    }
    Ok(())
}

fn parse_walk_ref(kind: &str, id: i64) -> Result<WalkRef, String> {
    if !is_valid_kind(kind) || !(1..=MAX_SAFE_INTEGER).contains(&id) {
        return Err("漫步实体地址无效".to_string());
    }
    Ok(WalkRef {
        kind: kind.to_string(),
        id,
    })
}

fn parse_bias(raw: &str) -> Result<&'static str, String> {
    match raw {
        "random" => Ok("random"),
        "stale" => Ok("stale"),
        "on-this-day" => Ok("on-this-day"),
        _ => Err("漫步偏好无效".to_string()),
    }
}

fn parse_date(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    if bytes.len() == 10
        && NaiveDate::parse_from_str(raw, "%Y-%m-%d").is_ok()
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        Ok(raw.to_string())
    } else {
        Err("漫步日期无效".to_string())
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn format_local_date(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string())
}

fn normalize_diary_day(raw_day: Option<&str>, fallback_ms: i64) -> String {
    let day = raw_day.unwrap_or_default();
    if let Ok(date) = parse_date(day) {
        return date;
    }
    let normalized = day.split_once('-').and_then(|(year, part)| {
        if year.len() != 4 || !year.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let year = year.parse().ok()?;
        let number = part.strip_prefix('W').unwrap_or(part);
        if number.len() != 2 || !number.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let number = number.parse().ok()?;
        if part.starts_with('W') {
            NaiveDate::from_isoywd_opt(year, number, Weekday::Mon)
        } else {
            NaiveDate::from_ymd_opt(year, number, 1)
        }
    });
    normalized
        .map(|date| date.to_string())
        .unwrap_or_else(|| format_local_date(fallback_ms))
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() > max_chars {
        let prefix: String = flat.chars().take(max_chars).collect();
        format!("{prefix}…")
    } else {
        flat
    }
}

fn sql_error(error: rusqlite::Error) -> String {
    format!("WALK_DATABASE_ERROR: {error}")
}

fn collect_inline_text(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                out.push_str(text);
                return;
            }
            if map.get("type").and_then(Value::as_str) == Some("content-link") {
                if let Some(title) = map
                    .get("contentTitle")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    out.push_str(title);
                    return;
                }
            }
            if let Some(Value::Array(children)) = map.get("children") {
                for child in children {
                    collect_inline_text(child, out);
                }
            }
        }
        Value::Array(items) => {
            for child in items {
                collect_inline_text(child, out);
            }
        }
        _ => {}
    }
}

fn extract_slate_paragraphs(blocks: &[Value], max_paragraphs: usize) -> Vec<String> {
    blocks
        .iter()
        .filter_map(|block| {
            let mut line = String::new();
            collect_inline_text(block, &mut line);
            let cleaned = line.split_whitespace().collect::<Vec<_>>().join(" ");
            (!cleaned.is_empty()).then_some(cleaned)
        })
        .take(max_paragraphs)
        .collect()
}

// 长文只为预览范围内的块分配 JSON 树，余下的块仅校验格式。
fn extract_slate_preview(raw: &str, max_blocks: usize) -> Result<(Vec<Value>, bool), String> {
    struct Preview(usize);
    impl<'de> serde::de::Visitor<'de> for Preview {
        type Value = (Vec<Value>, bool);
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("Slate block array")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> Result<Self::Value, A::Error> {
            let mut blocks = Vec::new();
            while blocks.len() < self.0 {
                let Some(block) = seq.next_element::<Value>()? else {
                    return Ok((blocks, false));
                };
                if !block.is_object() {
                    return Err(serde::de::Error::custom("invalid Slate block"));
                }
                blocks.push(block);
            }
            let mut truncated = false;
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                truncated = true;
            }
            Ok((blocks, truncated))
        }
    }
    let mut de = serde_json::Deserializer::from_str(raw);
    let preview = serde::Deserializer::deserialize_seq(&mut de, Preview(max_blocks))
        .map_err(|e| format!("WALK_CONTENT_INVALID: {e}"))?;
    de.end().map_err(|e| format!("WALK_CONTENT_INVALID: {e}"))?;
    Ok(preview)
}

fn resolve_direct_reason(candidate: &WalkCandidate, now: i64, today: &str) -> WalkReason {
    if is_on_this_day(candidate, today) {
        let today_year = today
            .get(0..4)
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let cand_year = candidate
            .date_key
            .get(0..4)
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        WalkReason::OnThisDay {
            years: (today_year - cand_year).max(1),
        }
    } else {
        WalkReason::Stale {
            days: walk_stale_days(candidate, now).floor() as i64,
        }
    }
}

fn pdf_annotation_note(notes: Option<&str>) -> String {
    let Some(value) = notes.and_then(|raw| serde_json::from_str::<Value>(raw).ok()) else {
        return String::new();
    };
    let Some(blocks) = value
        .get(0)
        .and_then(|first| first.get("note"))
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    extract_slate_paragraphs(blocks, usize::MAX).join(" ")
}

fn unit_from_uuid(id: uuid::Uuid) -> f64 {
    // UUID v4 的高位含固定版本和变体位，低 53 位均为随机位。
    ((id.as_u128() as u64 & ((1u64 << 53) - 1)) as f64) / ((1u64 << 53) as f64)
}

fn random_unit_f64() -> f64 {
    unit_from_uuid(uuid::Uuid::new_v4())
}

pub(crate) fn walk_stale_days(candidate: &WalkCandidate, now: i64) -> f64 {
    let last_touch = candidate
        .last_seen_time
        .unwrap_or(0)
        .max(candidate.update_time);
    (now.saturating_sub(last_touch) as f64 / DAY_MS).max(0.0)
}

fn is_on_this_day(candidate: &WalkCandidate, today: &str) -> bool {
    if candidate.date_key.len() != 10
        || today.len() != 10
        || !candidate.date_key.is_ascii()
        || !today.is_ascii()
    {
        return false;
    }
    let same_md = &candidate.date_key[5..10] == &today[5..10];
    let cand_year = candidate.date_key[0..4].parse::<i64>().unwrap_or(0);
    let today_year = today[0..4].parse::<i64>().unwrap_or(0);
    same_md && cand_year > 0 && cand_year < today_year
}

/// 加权无放回抽样（纯函数，完全对齐桌面端 random-walk-sampling.ts）
pub(crate) fn sample_walk_with_rng<F>(
    candidates: &[WalkCandidate],
    count: usize,
    bias_in: &str,
    now: i64,
    today: &str,
    exclude: &[WalkRef],
    mut rng: F,
) -> Vec<WalkSample>
where
    F: FnMut() -> f64,
{
    let excluded: HashSet<(&str, i64)> = exclude.iter().map(|r| (r.kind.as_str(), r.id)).collect();
    let mut pool: Vec<&WalkCandidate> = candidates
        .iter()
        .filter(|c| !excluded.contains(&(c.kind.as_str(), c.id)))
        .collect();

    let mut bias = bias_in;
    if bias == "on-this-day" {
        if pool.iter().any(|c| is_on_this_day(c, today)) {
            pool.retain(|c| is_on_this_day(c, today));
        } else {
            bias = "stale";
        }
    }

    let mut weights: Vec<f64> = if bias == "random" {
        vec![1.0; pool.len()]
    } else {
        pool.iter()
            .map(|c| (walk_stale_days(c, now) + 2.0).ln())
            .collect()
    };

    let today_year = today
        .get(0..4)
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);

    let mut picked = Vec::with_capacity(count.min(pool.len()));
    while picked.len() < count && !pool.is_empty() {
        let total: f64 = weights.iter().sum();
        let mut dart = rng().clamp(0.0, 0.999_999_999) * total;
        let mut index = pool.len() - 1;
        for (i, &w) in weights.iter().enumerate() {
            dart -= w;
            if dart <= 0.0 {
                index = i;
                break;
            }
        }
        let candidate = pool.remove(index).clone();
        weights.remove(index);
        let reason = match bias {
            "on-this-day" => {
                let cand_year = candidate
                    .date_key
                    .get(0..4)
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(today_year);
                WalkReason::OnThisDay {
                    years: (today_year - cand_year).max(0),
                }
            }
            "stale" => WalkReason::Stale {
                days: walk_stale_days(&candidate, now).floor() as i64,
            },
            _ => WalkReason::Random,
        };
        picked.push(WalkSample { candidate, reason });
    }
    picked
}

const KINDS: [&str; 5] = [
    "card",
    "article",
    "project-item",
    "diary-moment",
    "pdf-annotation",
];

// PDF 文字的回退规则与展示、入池计数共用。无效旧批注只丢弃不可读字段。
const PDF_QUOTE: &str = "CASE WHEN json_valid(e.annotation_payload) THEN
    CASE WHEN json_type(e.annotation_payload,'$.custom.text')='text'
            THEN json_extract(e.annotation_payload,'$.custom.text')
         WHEN json_type(e.annotation_payload,'$.contents')='text'
            THEN json_extract(e.annotation_payload,'$.contents')
    END END";

#[derive(Clone, Copy, PartialEq)]
enum Projection {
    Pool,
    Neighbors,
    Origin,
    Title,
    Preview,
    Full,
}

// 仅拼接内部固定 SQL 片段，所有用户输入都走绑定参数。
fn entity_sql(kind: &str, projection: Projection) -> String {
    let (table, predicate) = match kind {
        "card" => ("cards e", "1"),
        "article" => ("articles e", "e.is_delete=0"),
        "project-item" => ("project_item e", "e.project_item_type='document'"),
        "diary-moment" => (
            "diary_segments e JOIN diary_entries d ON d.id=e.diary_id",
            "1",
        ),
        "pdf-annotation" => ("pdf_annotations e JOIN pdfs p ON p.id=e.pdf_id", "1"),
        _ => unreachable!("validated walk kind"),
    };
    let pdf = kind == "pdf-annotation";
    let diary = kind == "diary-moment";
    let pool = matches!(projection, Projection::Pool | Projection::Neighbors);
    let mut fields = vec![
        "e.id AS id",
        "e.create_time",
        "e.update_time",
        "v.last_seen_time",
        if diary {
            "d.date AS day"
        } else {
            "NULL AS day"
        },
        if diary {
            "d.create_time AS day_created"
        } else {
            "NULL AS day_created"
        },
        if pdf {
            "NULL AS content_id"
        } else {
            "e.content_id"
        },
    ];
    if projection != Projection::Pool {
        fields.push(if pdf { "p.tags" } else { "e.tags" });
    }
    let bounded = matches!(projection, Projection::Title | Projection::Preview);
    // 分块正文只拼接前 N+1 块，多出的一个用来判定是否截断。
    let preview = format!(
        "COALESCE(ct.content,(SELECT '[' || IFNULL(group_concat(content,','),'') || ']'
        FROM (SELECT content FROM content_document_blocks WHERE content_id=ct.id
              ORDER BY position,block_id LIMIT {}))) AS content",
        MAX_PREVIEW_BLOCKS + 1
    );
    let mut joins = String::new();
    let mut filter = if pool {
        String::new()
    } else {
        " AND e.id=?1".to_string()
    };
    let quote_len = format!("IFNULL(length(trim({PDF_QUOTE})),0) AS quote_len");
    let quote = format!("{PDF_QUOTE} AS quote");
    if pdf {
        fields.push("e.notes");
        if pool {
            fields.push(&quote_len);
        } else {
            fields.extend([
                quote.as_str(),
                "e.type AS annotation_type",
                "e.page_num",
                "p.file_name AS source",
            ]);
        }
    } else {
        joins.push_str(if bounded {
            " JOIN contents ct ON ct.id=e.content_id"
        } else {
            " JOIN content_snapshots ct ON ct.id=e.content_id"
        });
        if pool {
            filter.push_str(&format!(" AND ct.count >= {MIN_WORDS}"));
            fields.extend(["NULL AS notes", "NULL AS quote_len"]);
        } else {
            fields.push("IFNULL(ct.count,0) AS words");
            match kind {
                "card" => {
                    joins.push_str(" LEFT JOIN content_ai_meta m ON m.content_id=e.content_id");
                    fields.push("CASE WHEN json_valid(m.meta) THEN CASE WHEN json_type(m.meta,'$.title')='text' THEN json_extract(m.meta,'$.title') END END AS title");
                }
                "article" => fields.push("e.title"),
                "project-item" => {
                    fields.push("e.title");
                    fields.push("(SELECT title FROM project WHERE id=CASE WHEN json_valid(e.projects) THEN json_extract(e.projects,'$[0]') END) AS source");
                }
                "diary-moment" => fields.push("d.type AS diary_type"),
                _ => unreachable!(),
            }
            if matches!(projection, Projection::Full | Projection::Preview)
                || (projection == Projection::Title && kind == "card")
            {
                fields.push(if bounded {
                    preview.as_str()
                } else {
                    "ct.content"
                });
            }
            if matches!(kind, "card" | "article") {
                fields.push("IFNULL(e.is_top,0) AS pinned");
            }
        }
    }
    let columns = fields.join(",");
    format!(
        "SELECT '{kind}' AS kind,{columns} FROM {table}{joins}
        LEFT JOIN walk_visits v ON v.kind='{kind}' AND v.entity_id=e.id
        WHERE {predicate} AND IFNULL(v.muted,0)=0{filter}"
    )
}

fn pool_sql(kinds: &[String], projection: Projection) -> String {
    KINDS
        .iter()
        .filter(|kind| kinds.is_empty() || kinds.iter().any(|k| k.as_str() == **kind))
        .map(|kind| entity_sql(kind, projection))
        .collect::<Vec<_>>()
        .join(" UNION ALL ")
}

fn eligible_pdf(row: &rusqlite::Row<'_>) -> rusqlite::Result<bool> {
    let Some(len) = row.get::<_, Option<i64>>("quote_len")? else {
        return Ok(true);
    };
    Ok(len >= MIN_WORDS as i64
        || len as usize
            + pdf_annotation_note(row.get::<_, Option<String>>("notes")?.as_deref())
                .encode_utf16()
                .count()
            >= MIN_WORDS)
}

fn candidate_from_row(row: &rusqlite::Row<'_>, need_date: bool) -> rusqlite::Result<WalkCandidate> {
    let create_time = row.get("create_time")?;
    let date_key = if !need_date {
        String::new()
    } else if let Some(day) = row.get::<_, Option<String>>("day")? {
        normalize_diary_day(Some(&day), row.get("day_created")?)
    } else {
        format_local_date(create_time)
    };
    Ok(WalkCandidate {
        kind: row.get("kind")?,
        id: row.get("id")?,
        create_time,
        update_time: row.get("update_time")?,
        last_seen_time: row.get("last_seen_time")?,
        date_key,
    })
}

fn load_candidates(
    conn: &Connection,
    kinds: &[String],
    need_date: bool,
) -> Result<Vec<WalkCandidate>, String> {
    let mut stmt = conn
        .prepare(&pool_sql(kinds, Projection::Pool))
        .map_err(sql_error)?;
    let mut rows = stmt.query([]).map_err(sql_error)?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().map_err(sql_error)? {
        if eligible_pdf(row).map_err(sql_error)? {
            let candidate = candidate_from_row(row, need_date).map_err(sql_error)?;
            if !(1..=MAX_SAFE_INTEGER).contains(&candidate.id) {
                return Err("WALK_REF_INVALID".into());
            }
            result.push(candidate);
        }
    }
    Ok(result)
}

fn resolve_item(
    conn: &Connection,
    target: &WalkRef,
    reason: Option<WalkReason>,
    projection: Projection,
    now: i64,
) -> Result<Option<WalkItem>, String> {
    let kind = target.kind.as_str();
    let mut stmt = conn
        .prepare_cached(&entity_sql(kind, projection))
        .map_err(sql_error)?;
    let mut rows = stmt.query([target.id]).map_err(sql_error)?;
    let Some(row) = rows.next().map_err(sql_error)? else {
        return Ok(None);
    };
    let candidate = candidate_from_row(row, true).map_err(sql_error)?;
    let text = |name: &str| row.get::<_, Option<String>>(name).map_err(sql_error);
    let number = |name: &str| row.get::<_, i64>(name).map_err(sql_error);
    let tags = super::common::parse_string_array(text("tags")?);
    let direct = reason.is_none();
    let mut item = WalkItem {
        item_ref: target.clone(),
        title: String::new(),
        create_time: candidate.create_time,
        update_time: candidate.update_time,
        last_seen_time: candidate.last_seen_time.filter(|ts| *ts > 0),
        reason: reason
            .unwrap_or_else(|| resolve_direct_reason(&candidate, now, &format_local_date(now))),
        content_id: row.get("content_id").map_err(sql_error)?,
        words: 0,
        is_top: false,
        first_line: String::new(),
        paragraphs: Vec::new(),
        content: None,
        truncated: false,
        excerpt: None,
        note: None,
        source: None,
        diary_date: None,
        diary_type: None,
        page_number: None,
        annotation_type: None,
        tags,
    };
    if kind == "pdf-annotation" {
        let quote = text("quote")?.unwrap_or_default();
        let quote = quote.trim();
        let note = pdf_annotation_note(text("notes")?.as_deref());
        item.words = (quote.chars().count() + note.encode_utf16().count()) as i64;
        item.title = clip_chars(if quote.is_empty() { &note } else { quote }, TITLE_CHARS);
        item.first_line = clip_chars(
            if note.is_empty() { quote } else { &note },
            FIRST_LINE_CHARS,
        );
        item.page_number = Some(
            number("page_num")?
                .checked_add(1)
                .filter(|page| (1..=MAX_SAFE_INTEGER).contains(page))
                .ok_or("WALK_PAGE_INVALID")?,
        );
        item.annotation_type = text("annotation_type")?;
        item.source = text("source")?.filter(|name| !name.trim().is_empty());
        item.excerpt = (!quote.is_empty()).then(|| quote.to_string());
        if !note.is_empty() {
            item.paragraphs.push(note.clone());
            item.note = Some(note);
        }
    } else {
        item.words = number("words")?;
        if !item
            .content_id
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        {
            return Err("WALK_CONTENT_ID_INVALID".into());
        }
        if kind == "diary-moment" {
            item.title = candidate.date_key;
            item.diary_date = text("day")?;
            item.diary_type = text("diary_type")?;
        } else {
            let title = text("title")?.unwrap_or_default();
            item.title = if projection == Projection::Full {
                title
            } else {
                clip_chars(&title, TITLE_CHARS)
            };
        }
        if kind == "project-item" {
            item.source = text("source")?.filter(|s| !s.trim().is_empty());
        }
        if matches!(kind, "article" | "card") {
            item.is_top = number("pinned")? != 0;
        }
        if matches!(projection, Projection::Full | Projection::Preview)
            || (projection == Projection::Title && kind == "card" && item.title.is_empty())
        {
            let max = if projection == Projection::Full {
                usize::MAX
            } else {
                MAX_PREVIEW_BLOCKS
            };
            let raw = row
                .get_ref("content")
                .map_err(sql_error)?
                .as_str()
                .map_err(|e| format!("WALK_CONTENT_INVALID: {e}"))?;
            let (blocks, truncated) = extract_slate_preview(raw, max)?;
            item.paragraphs = extract_slate_paragraphs(&blocks, MAX_PREVIEW_PARAGRAPHS);
            if let Some(first) = item.paragraphs.first() {
                item.first_line = clip_chars(first, FIRST_LINE_CHARS);
                if kind == "card" && item.title.is_empty() {
                    item.title = clip_chars(first, TITLE_CHARS);
                }
            }
            item.content = (!blocks.is_empty()).then_some(blocks);
            item.truncated = truncated;
        }
    }
    if direct && item.words < MIN_WORDS as i64 {
        return Ok(None);
    }
    Ok(Some(item))
}

fn to_stored_entries(items: &[WalkItem]) -> Vec<StoredWalkEntry> {
    items
        .iter()
        .map(|it| StoredWalkEntry {
            item_ref: it.item_ref.clone(),
            reason: it.reason.clone(),
        })
        .collect()
}

fn parse_stored_entries(raw: &str) -> Result<Vec<StoredWalkEntry>, String> {
    let entries: Vec<StoredWalkEntry> =
        serde_json::from_str(raw).map_err(|e| format!("WALK_DECK_INVALID: {e}"))?;
    for entry in &entries {
        parse_walk_ref(&entry.item_ref.kind, entry.item_ref.id)?;
        let value = match entry.reason {
            WalkReason::Random => 0,
            WalkReason::OnThisDay { years } => years,
            WalkReason::Stale { days } => days,
        };
        if !(0..=MAX_SAFE_INTEGER).contains(&value) {
            return Err("WALK_REASON_INVALID".into());
        }
    }
    Ok(entries)
}

fn stored_deck(
    conn: &Connection,
    date: &str,
) -> Result<Option<(Vec<StoredWalkEntry>, i64)>, String> {
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT items,cursor FROM walk_daily_decks WHERE date=?1",
            [date],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(sql_error)?;
    let Some((raw, cursor)) = row else {
        return Ok(None);
    };
    let entries = parse_stored_entries(&raw)?;
    if !(0..=entries.len() as i64).contains(&cursor) {
        return Err("WALK_CURSOR_INVALID".into());
    }
    Ok(Some((entries, cursor)))
}

// 读取和翻牌共用同一组原始位置，本机过滤不改写同步牌堆。
fn visible_entries(
    conn: &Connection,
    entries: &[StoredWalkEntry],
    kinds: &[String],
    now: i64,
) -> Result<Vec<(usize, WalkItem)>, String> {
    let mut visible = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        if !kinds.is_empty() && !kinds.contains(&entry.item_ref.kind) {
            continue;
        }
        if let Some(item) = resolve_item(
            conn,
            &entry.item_ref,
            Some(entry.reason.clone()),
            Projection::Preview,
            now,
        )? {
            visible.push((index, item));
        }
    }
    Ok(visible)
}

fn build_deck(
    conn: &Connection,
    date: &str,
    exclude: &[WalkRef],
    now: i64,
    kinds: &[String],
) -> Result<WalkDailyDeck, String> {
    let candidates = load_candidates(conn, kinds, true)?;
    let mut samples = sample_walk_with_rng(
        &candidates,
        1,
        "on-this-day",
        now,
        date,
        exclude,
        random_unit_f64,
    );
    let mut rest_exclude = exclude.to_vec();
    for sample in &samples {
        rest_exclude.push(WalkRef {
            kind: sample.candidate.kind.clone(),
            id: sample.candidate.id,
        });
    }
    samples.extend(sample_walk_with_rng(
        &candidates,
        DECK_SIZE - samples.len(),
        "stale",
        now,
        date,
        &rest_exclude,
        random_unit_f64,
    ));
    let mut items = Vec::new();
    for sample in samples {
        let target = WalkRef {
            kind: sample.candidate.kind,
            id: sample.candidate.id,
        };
        if let Some(item) =
            resolve_item(conn, &target, Some(sample.reason), Projection::Preview, now)?
        {
            items.push(item);
        }
    }
    Ok(WalkDailyDeck {
        date: date.to_string(),
        items,
        cursor: 0,
    })
}

fn daily_deck_in_conn(
    conn: &Connection,
    date: &str,
    now: i64,
    reroll: bool,
    kinds: &[String],
) -> Result<WalkDailyDeck, String> {
    validate_kinds(kinds)?;
    let mut exclude = Vec::new();
    if let Some((entries, raw_cursor)) = stored_deck(conn, date)? {
        if !reroll {
            let visible = visible_entries(conn, &entries, kinds, now)?;
            return Ok(WalkDailyDeck {
                date: date.to_string(),
                cursor: visible.partition_point(|(index, _)| *index < raw_cursor as usize) as i64,
                items: visible.into_iter().map(|(_, item)| item).collect(),
            });
        }
        exclude = entries.into_iter().map(|entry| entry.item_ref).collect();
    }
    let deck = build_deck(conn, date, &exclude, now, kinds)?;
    let encoded =
        serde_json::to_string(&to_stored_entries(&deck.items)).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO walk_daily_decks(date,items,cursor,create_time,update_time) VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(date) DO UPDATE SET items=excluded.items, cursor=excluded.cursor, update_time=excluded.update_time",
        params![date, encoded, deck.cursor, now],
    ).map_err(sql_error)?;
    Ok(deck)
}

fn neighbors_in_conn(
    conn: &Connection,
    origin: &WalkRef,
    limit: usize,
    now: i64,
) -> Result<Vec<WalkNeighbor>, String> {
    let Some(item) = resolve_item(conn, origin, None, Projection::Origin, now)? else {
        return Ok(Vec::new());
    };
    let mut seen = HashSet::from([origin.clone()]);
    let mut result = Vec::new();
    let mut append = |target: WalkRef, tag: Option<String>| -> Result<bool, String> {
        if seen.insert(target.clone()) {
            if let Some(item) = resolve_item(conn, &target, None, Projection::Title, now)? {
                result.push(WalkNeighbor {
                    item_ref: target,
                    title: item.title,
                    page_number: item.page_number,
                    annotation_type: item.annotation_type,
                    relation: if tag.is_some() { "tag" } else { "link" }.into(),
                    shared_tag: tag,
                });
            }
        }
        Ok(result.len() == limit)
    };

    // 先走正文连接，已有足够岔路时跳过全库标签匹配。
    if let Some(content_id) = item.content_id {
        let sources = KINDS.iter().filter(|kind| **kind != "pdf-annotation").enumerate().map(|(priority, kind)| {
            let sql = entity_sql(kind, Projection::Pool);
            format!("SELECT {priority} AS priority,kind,id,content_id FROM ({sql} AND e.content_id IN linked)")
        }).collect::<Vec<_>>().join(" UNION ALL ");
        let sql = format!(
            "WITH linked AS (
            SELECT target_content_id FROM content_links WHERE content_id=?1
            UNION SELECT content_id FROM content_links WHERE target_content_id=?1
        ) SELECT kind,id,content_id FROM ({sources}) ORDER BY content_id,priority,id"
        );
        let mut stmt = conn.prepare(&sql).map_err(sql_error)?;
        let mut rows = stmt.query([content_id]).map_err(sql_error)?;
        let mut previous = None;
        while let Some(row) = rows.next().map_err(sql_error)? {
            let cid: i64 = row.get(2).map_err(sql_error)?;
            if previous.replace(cid) == Some(cid) {
                continue;
            }
            let target = parse_walk_ref(
                &row.get::<_, String>(0).map_err(sql_error)?,
                row.get(1).map_err(sql_error)?,
            )?;
            if append(target, None)? {
                return Ok(result);
            }
        }
    }
    if item.tags.is_empty() {
        return Ok(result);
    }
    let tags = serde_json::to_string(&item.tags).map_err(|e| e.to_string())?;
    let sql = format!("WITH candidates AS ({})
        SELECT c.*,t.value AS shared_tag,min(t.key) AS first_match,count(DISTINCT t.value) AS matches
        FROM candidates c JOIN json_each(CASE WHEN json_valid(c.tags) THEN c.tags ELSE '[]' END) t
        WHERE t.type='text' AND t.value IN (SELECT value FROM json_each(?1)) AND t.value!=''
        GROUP BY c.kind,c.id
        ORDER BY matches DESC, min(?2,max(c.update_time,IFNULL(c.last_seen_time,0))) ASC,c.kind,c.id",
        pool_sql(&[], Projection::Neighbors));
    let mut stmt = conn.prepare(&sql).map_err(sql_error)?;
    let mut rows = stmt.query(params![tags, now]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        if !eligible_pdf(row).map_err(sql_error)? {
            continue;
        }
        let target = parse_walk_ref(
            &row.get::<_, String>("kind").map_err(sql_error)?,
            row.get("id").map_err(sql_error)?,
        )?;
        if append(target, Some(row.get("shared_tag").map_err(sql_error)?))? {
            break;
        }
    }
    Ok(result)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomWalkPickPayload {
    pub bias: String,
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<WalkRef>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomWalkRefPayload {
    pub kind: String,
    pub id: i64,
    #[serde(default)]
    pub full: bool,
    pub date: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomWalkNeighborsPayload {
    pub kind: String,
    pub id: i64,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomWalkDatePayload {
    pub date: String,
    pub kinds: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RandomWalkAdvancePayload {
    pub date: String,
    pub kinds: Vec<String>,
    pub cursor: i64,
    pub expected: WalkRef,
}

async fn with_walk_database<T: Send + 'static>(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    behavior: TransactionBehavior,
    run: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, context.as_ref())?;
        let tx = conn
            .transaction_with_behavior(behavior)
            .map_err(sql_error)?;
        let result = run(&tx)?;
        tx.commit().map_err(sql_error)?;
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn random_walk_daily_deck(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkDatePayload,
) -> Result<WalkDailyDeck, String> {
    let date = parse_date(&payload.date)?;
    with_walk_database(app, context, TransactionBehavior::Immediate, move |conn| {
        daily_deck_in_conn(conn, &date, now_ms(), false, &payload.kinds)
    })
    .await
}

#[tauri::command]
pub async fn random_walk_daily_reroll(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkDatePayload,
) -> Result<WalkDailyDeck, String> {
    let date = parse_date(&payload.date)?;
    with_walk_database(app, context, TransactionBehavior::Immediate, move |conn| {
        daily_deck_in_conn(conn, &date, now_ms(), true, &payload.kinds)
    })
    .await
}

fn advance_in_conn(
    conn: &Connection,
    payload: RandomWalkAdvancePayload,
    now: i64,
) -> Result<(), String> {
    let date = parse_date(&payload.date)?;
    let (entries, cursor) = stored_deck(conn, &date)?.ok_or("WALK_DECK_MISSING")?;
    if !(1..=entries.len() as i64).contains(&payload.cursor) {
        return Err("WALK_CURSOR_INVALID".into());
    }
    validate_kinds(&payload.kinds)?;
    let visible = visible_entries(conn, &entries, &payload.kinds, now)?;
    let (index, item) = visible
        .get((payload.cursor - 1) as usize)
        .ok_or("WALK_CURSOR_INVALID")?;
    if item.item_ref != payload.expected {
        return Err("WALK_DECK_CHANGED".into());
    }
    let visible_cursor = visible.partition_point(|(index, _)| *index < cursor as usize) as i64;
    if payload.cursor > visible_cursor + 1 {
        return Err("WALK_CURSOR_INVALID".into());
    }
    if payload.cursor > visible_cursor {
        mark_seen_in_conn(conn, &payload.expected, Some(&date), now)?;
        conn.execute(
            "UPDATE walk_daily_decks SET cursor=?1,update_time=?2 WHERE date=?3",
            params![index + 1, now, date],
        )
        .map_err(sql_error)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn random_walk_daily_advance(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkAdvancePayload,
) -> Result<(), String> {
    with_walk_database(app, context, TransactionBehavior::Immediate, move |conn| {
        advance_in_conn(conn, payload, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn random_walk_pick(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkPickPayload,
) -> Result<Option<WalkItem>, String> {
    let bias = parse_bias(&payload.bias)?;
    validate_kinds(&payload.kinds)?;
    for item in &payload.exclude {
        parse_walk_ref(&item.kind, item.id)?;
    }
    with_walk_database(app, context, TransactionBehavior::Deferred, move |conn| {
        let now = now_ms();
        let candidates = load_candidates(conn, &payload.kinds, bias == "on-this-day")?;
        let Some(sample) = sample_walk_with_rng(
            &candidates,
            1,
            bias,
            now,
            &format_local_date(now),
            &payload.exclude,
            random_unit_f64,
        )
        .into_iter()
        .next() else {
            return Ok(None);
        };
        let target = WalkRef {
            kind: sample.candidate.kind,
            id: sample.candidate.id,
        };
        resolve_item(conn, &target, Some(sample.reason), Projection::Preview, now)
    })
    .await
}

#[tauri::command]
pub async fn random_walk_get(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkRefPayload,
) -> Result<Option<WalkItem>, String> {
    let target = parse_walk_ref(&payload.kind, payload.id)?;
    let projection = if payload.full {
        Projection::Full
    } else {
        Projection::Preview
    };
    with_walk_database(app, context, TransactionBehavior::Deferred, move |conn| {
        resolve_item(conn, &target, None, projection, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn random_walk_neighbors(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkNeighborsPayload,
) -> Result<Vec<WalkNeighbor>, String> {
    let origin = parse_walk_ref(&payload.kind, payload.id)?;
    let limit = payload
        .limit
        .unwrap_or(DEFAULT_NEIGHBOR_LIMIT)
        .clamp(1, MAX_NEIGHBOR_LIMIT);
    with_walk_database(app, context, TransactionBehavior::Deferred, move |conn| {
        neighbors_in_conn(conn, &origin, limit, now_ms())
    })
    .await
}

fn mark_seen_in_conn(
    conn: &Connection,
    target: &WalkRef,
    date: Option<&str>,
    now: i64,
) -> Result<(), String> {
    if let Some(date) = date {
        if format_local_date(now) != date {
            return Err("WALK_DAY_CHANGED".into());
        }
        let last: Option<i64> = conn
            .query_row(
                "SELECT last_seen_time FROM walk_visits WHERE kind=?1 AND entity_id=?2",
                params![target.kind, target.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        if last.is_some_and(|ts| ts > 0 && format_local_date(ts) == date) {
            return Ok(());
        }
    }
    conn.execute(
        "INSERT INTO walk_visits(kind,entity_id,last_seen_time,seen_count,muted,create_time,update_time)
         VALUES(?1,?2,?3,1,0,?3,?3)
         ON CONFLICT(kind,entity_id) DO UPDATE SET
           last_seen_time=excluded.last_seen_time, seen_count=seen_count+1, update_time=excluded.update_time",
        params![target.kind,target.id,now],
    ).map_err(sql_error)?;
    Ok(())
}

#[tauri::command]
pub async fn random_walk_mark_seen(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkRefPayload,
) -> Result<(), String> {
    let target = parse_walk_ref(&payload.kind, payload.id)?;
    let date = payload.date.as_deref().map(parse_date).transpose()?;
    with_walk_database(app, context, TransactionBehavior::Immediate, move |conn| {
        mark_seen_in_conn(conn, &target, date.as_deref(), now_ms())
    })
    .await
}

#[tauri::command]
pub async fn random_walk_mute(
    app: AppHandle,
    context: Option<DatabaseCommandContext>,
    payload: RandomWalkRefPayload,
) -> Result<(), String> {
    let target = parse_walk_ref(&payload.kind, payload.id)?;
    with_walk_database(app, context, TransactionBehavior::Immediate, move |conn| {
        conn.execute(
            "INSERT INTO walk_visits(kind,entity_id,last_seen_time,seen_count,muted,create_time,update_time)
             VALUES(?1,?2,0,0,1,?3,?3)
             ON CONFLICT(kind,entity_id) DO UPDATE SET muted=1,update_time=excluded.update_time",
            params![target.kind, target.id, now_ms()],
        ).map_err(sql_error)?;
        Ok(())
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_walk_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn
    }

    #[test]
    fn uuid_sampling_reaches_both_ends_despite_fixed_variant_bits() {
        let low = uuid::Uuid::from_u128(0x00000000_0000_4000_8000_000000000000);
        let high = uuid::Uuid::from_u128(0xffffffff_ffff_4fff_bfff_ffffffffffff);
        assert!(unit_from_uuid(low) < 0.01);
        assert!((0.99..1.0).contains(&unit_from_uuid(high)));
    }

    #[test]
    fn legacy_diary_dates_use_first_day_and_invalid_utf8_boundaries_fall_back() {
        assert_eq!(normalize_diary_day(Some("2025-W01"), 0), "2024-12-30");
        assert_eq!(normalize_diary_day(Some("2024-02"), 0), "2024-02-01");
        assert_eq!(
            normalize_diary_day(Some("不合法日期"), 0),
            format_local_date(0)
        );
        assert!(parse_date("2025-02-29").is_err());
    }

    #[test]
    fn deck_errors_never_overwrite_existing_entries() {
        let conn = setup_walk_db();
        let date = "2026-12-12";
        let raw = r#"[{"ref":{"kind":"card","id":1},"reason":{"type":"random"}},{"ref":{"kind":"article","id":2},"reason":{"type":"random"}}]"#;
        conn.execute(
            "INSERT INTO walk_daily_decks VALUES(?1,?2,1,1,1)",
            params![date, raw],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO contents(id,content,count,create_time,update_time) VALUES(11,'broken',31,1,1);
            INSERT INTO articles(id,title,content_id,create_time,update_time) VALUES(2,'x',11,1,1)").unwrap();
        assert!(daily_deck_in_conn(&conn, date, 2, false, &["card".into()])
            .unwrap()
            .items
            .is_empty());
        assert!(daily_deck_in_conn(&conn, date, 2, false, &[]).is_err());
        conn.execute_batch("DROP TABLE articles").unwrap();
        assert!(daily_deck_in_conn(&conn, date, 3, false, &[]).is_err());
        let saved: (String, i64) = conn
            .query_row("SELECT items,cursor FROM walk_daily_decks", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(saved, (raw.to_string(), 1));
        for invalid in [
            "bad",
            r#"[{"ref":{"kind":"card","id":9007199254740992},"reason":{"type":"random"}}]"#,
            r#"[{"ref":{"kind":"card","id":1},"reason":{"type":"stale","days":-1}}]"#,
            r#"[{"ref":{"kind":"card","id":1},"reason":{"type":"on-this-day","years":9007199254740992}}]"#,
        ] {
            assert!(parse_stored_entries(invalid).is_err());
        }
    }

    #[test]
    fn pdf_pool_and_item_use_only_quote_and_first_slate_note() {
        let conn = setup_walk_db();
        conn.execute_batch(r#"INSERT INTO pdfs(id,create_time,update_time,is_local,file_name) VALUES(1,1,1,1,'example.pdf');
            INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes,type)
            VALUES(1,1,1,1,3,'{"custom":{"text":42},"contents":"1234567890123456789012345678"}','[{"note":[{"children":[{"text":"你好"}]}]},{"note":[{"children":[{"text":"忽略"}]}]}]','margin'),
            (2,1,1,1,3,'{}','[{"other":"123456789012345678901234567890"}]',NULL)"#).unwrap();
        let deck = daily_deck_in_conn(&conn, "2026-12-12", 2, false, &[]).unwrap();
        assert_eq!(deck.items.len(), 1);
        let item = &deck.items[0];
        assert_eq!(
            item.excerpt.as_deref(),
            Some("1234567890123456789012345678")
        );
        assert_eq!(item.note.as_deref(), Some("你好"));
        assert_eq!(item.words, 30);
        assert_eq!(item.page_number, Some(4));
        assert_eq!(item.source.as_deref(), Some("example.pdf"));
        for bad in ["[]", "bad", "[{}]"] {
            assert!(pdf_annotation_note(Some(bad)).is_empty());
        }
    }

    #[test]
    fn daily_range_filters_draws_and_advances_across_hidden_entries() {
        let conn = setup_walk_db();
        let now = 1_765_500_000_000i64;
        let date = format_local_date(now);
        let kinds = vec!["card".to_string()];
        conn.execute_batch(
            "INSERT INTO contents(id,create_time,update_time,count) VALUES(1,1,1,40),(2,1,1,40);
             INSERT INTO cards(id,create_time,update_time,content_id) VALUES(1,1,1,1);
             INSERT INTO diary_entries(id,type,date,create_time,update_time) VALUES(1,'daily','2024-12-12',1,1);
             INSERT INTO diary_segments(id,diary_id,content_id,create_time,update_time) VALUES(1,1,2,1,1);"
        ).unwrap();
        let first = daily_deck_in_conn(&conn, &date, now, false, &kinds).unwrap();
        assert_eq!(
            first
                .items
                .iter()
                .map(|item| item.item_ref.kind.as_str())
                .collect::<Vec<_>>(),
            ["card"]
        );
        assert!(daily_deck_in_conn(&conn, &date, now, true, &kinds)
            .unwrap()
            .items
            .is_empty());

        let stored = r#"[{"ref":{"kind":"diary-moment","id":1},"reason":{"type":"random"}},
                          {"ref":{"kind":"card","id":1},"reason":{"type":"random"}}]"#;
        conn.execute("UPDATE walk_daily_decks SET items=?1", [stored])
            .unwrap();
        let deck = daily_deck_in_conn(&conn, &date, now, false, &kinds).unwrap();
        assert_eq!(deck.items.len(), 1);
        assert_eq!(deck.items[0].item_ref.kind, "card");
        let request = || RandomWalkAdvancePayload {
            date: date.clone(),
            kinds: kinds.clone(),
            cursor: 1,
            expected: deck.items[0].item_ref.clone(),
        };
        advance_in_conn(&conn, request(), now).unwrap();
        advance_in_conn(&conn, request(), now).unwrap();
        let filtered = daily_deck_in_conn(&conn, &date, now, false, &kinds).unwrap();
        assert_eq!(filtered.cursor, 1);
        let full = daily_deck_in_conn(&conn, &date, now, false, &[]).unwrap();
        assert_eq!(full.items[0].item_ref.kind, "diary-moment");
        assert_eq!(full.cursor, 2);
    }

    #[test]
    fn advance_is_idempotent_and_reroll_excludes_previous_deck() {
        let conn = setup_walk_db();
        conn.execute_batch(r#"INSERT INTO contents(id,create_time,update_time,count,content) VALUES(1,1,1,31,NULL);
            INSERT INTO content_document_blocks VALUES(1,'first',0,'{"children":[{"text":"正文"}]}',31);
            INSERT INTO content_ai_meta VALUES(1,1,'','{"title":"旧标题"}','',1,1);
            INSERT INTO cards(id,create_time,update_time,content_id) VALUES(1,1,1,1)"#).unwrap();
        let now = 1_765_500_000_000i64;
        let date = format_local_date(now);
        let deck = daily_deck_in_conn(&conn, &date, now, false, &[]).unwrap();
        assert_eq!(deck.items[0].title, "旧标题");
        assert_eq!(deck.items[0].first_line, "正文");
        let target = deck.items[0].item_ref.clone();
        let request = || RandomWalkAdvancePayload {
            date: date.clone(),
            kinds: vec![],
            cursor: 1,
            expected: target.clone(),
        };
        assert!(advance_in_conn(&conn, request(), now + 86_400_000).is_err());
        assert_eq!(stored_deck(&conn, &date).unwrap().unwrap().1, 0);
        mark_seen_in_conn(&conn, &target, Some(&date), now).unwrap();
        advance_in_conn(&conn, request(), now + 1).unwrap();
        advance_in_conn(&conn, request(), now + 2).unwrap();
        assert_eq!(stored_deck(&conn, &date).unwrap().unwrap().1, 1);
        let seen: i64 = conn
            .query_row("SELECT seen_count FROM walk_visits", [], |row| row.get(0))
            .unwrap();
        assert_eq!(seen, 1);
        conn.execute(
            "INSERT INTO cards(id,create_time,update_time,content_id) VALUES(2,1,1,1)",
            [],
        )
        .unwrap();
        let replaced = daily_deck_in_conn(&conn, &date, now + 3, true, &[]).unwrap();
        assert_eq!(replaced.items[0].item_ref.id, 2);
        assert!(advance_in_conn(&conn, request(), now + 4).is_err());
        assert_eq!(stored_deck(&conn, &date).unwrap().unwrap().1, 0);
        conn.execute("DELETE FROM cards WHERE id=1", []).unwrap();
        assert!(daily_deck_in_conn(&conn, &date, now + 5, true, &[])
            .unwrap()
            .items
            .is_empty());
    }

    #[test]
    fn sample_walk_prefers_on_this_day_and_falls_back_to_stale() {
        let now = 1_765_500_000_000i64;
        let c1 = WalkCandidate {
            kind: "card".into(),
            id: 1,
            create_time: now - 365 * 86_400_000,
            update_time: now - 365 * 86_400_000,
            last_seen_time: None,
            date_key: "2025-12-12".into(),
        };
        let c2 = WalkCandidate {
            kind: "article".into(),
            id: 2,
            create_time: now - 40 * 86_400_000,
            update_time: now - 40 * 86_400_000,
            last_seen_time: None,
            date_key: "2026-11-02".into(),
        };
        let picked = sample_walk_with_rng(
            &[c1.clone(), c2.clone()],
            1,
            "on-this-day",
            now,
            "2026-12-12",
            &[],
            || 0.1,
        );
        assert_eq!(picked.len(), 1);
        assert_eq!(picked[0].candidate.id, 1);
        assert_eq!(picked[0].reason, WalkReason::OnThisDay { years: 1 });

        let fallback =
            sample_walk_with_rng(&[c2], 1, "on-this-day", now, "2026-12-12", &[], || 0.1);
        assert_eq!(fallback.len(), 1);
        assert!(matches!(fallback[0].reason, WalkReason::Stale { .. }));
    }

    #[test]
    fn daily_deck_round_trips_desktop_json_and_prunes_muted_items() {
        let conn = setup_walk_db();
        let now = 1_765_500_000_000i64;
        let slate = r#"[{"type":"paragraph","children":[{"text":"这是一段用于测试随机漫步牌堆的长文本内容，确保字数达到三十字以上。"}]}]"#;
        conn.execute(
            "INSERT INTO contents(id,content,count,create_time,update_time) VALUES (10, ?1, 45, ?2, ?2), (11, ?1, 60, ?2, ?2)",
            params![slate, now - 20 * 86_400_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO cards VALUES (1, ?1, ?1, '[\"产品\"]', 10, 0)",
            [now - 20 * 86_400_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id,title,create_time,update_time,tags,is_top,is_delete,content_id) VALUES (2, '离线架构', ?1, ?1, '[\"架构\"]', 0, 0, 11)",
            [now - 30 * 86_400_000],
        )
        .unwrap();

        // 模拟桌面端写入的 walk_daily_decks 格式
        let desktop_json = r#"[{"ref":{"kind":"card","id":1},"reason":{"type":"on-this-day","years":1}},{"ref":{"kind":"article","id":2},"reason":{"type":"stale","days":30}}]"#;
        conn.execute(
            "INSERT INTO walk_daily_decks VALUES ('2026-12-12', ?1, 1, ?2, ?2)",
            params![desktop_json, now],
        )
        .unwrap();

        // 静音第一项后读取牌堆，cursor 应从 1 同步回调为 0，仅剩 article:2
        conn.execute(
            "INSERT INTO walk_visits VALUES ('card', 1, 0, 0, 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let deck = daily_deck_in_conn(&conn, "2026-12-12", now, false, &[]).unwrap();
        assert_eq!(deck.items.len(), 1);
        assert_eq!(deck.items[0].item_ref.kind, "article");
        assert_eq!(deck.items[0].item_ref.id, 2);
        assert_eq!(deck.cursor, 0);
    }

    #[test]
    fn neighbors_prioritize_content_links_then_shared_tags_without_duplicates() {
        let conn = setup_walk_db();
        let now = 1_765_500_000_000i64;
        let slate = r#"[{"type":"paragraph","children":[{"text":"这是一段超过三十字的测试正文，用来验证漫步岔路合并双链与同标签且自动去重。"}]}]"#;
        conn.execute(
            "INSERT INTO contents(id,content,count,create_time,update_time) VALUES (10, ?1, 45, ?2, ?2), (11, ?1, 60, ?2, ?2), (12, ?1, 55, ?2, ?2)",
            params![slate, now - 10 * 86_400_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO cards VALUES (1, ?1, ?1, '[\"产品\",\"设计\"]', 10, 0), (3, ?1, ?1, '[\"产品\"]', 12, 0)",
            [now - 10 * 86_400_000],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO articles(id,title,create_time,update_time,tags,is_top,is_delete,content_id) VALUES (2, '关联长文', ?1, ?1, '[\"产品\"]', 0, 0, 11)",
            [now - 10 * 86_400_000],
        )
        .unwrap();
        conn.execute("INSERT INTO content_links VALUES (10, 11, ?1)", [now])
            .unwrap();

        let origin = WalkRef {
            kind: "card".into(),
            id: 1,
        };
        let neighbors = neighbors_in_conn(&conn, &origin, 3, now).unwrap();
        assert_eq!(neighbors.len(), 2);
        assert_eq!(neighbors[0].relation, "link");
        assert_eq!(neighbors[0].item_ref.id, 2);
        assert_eq!(neighbors[1].relation, "tag");
        assert_eq!(neighbors[1].item_ref.id, 3);
        assert_eq!(neighbors[1].shared_tag.as_deref(), Some("产品"));
    }

    #[test]
    fn direct_reason_preserves_on_this_day_and_slate_preview_clips_long_docs() {
        let now = 1_765_500_000_000i64;
        let on_this_day = WalkCandidate {
            kind: "card".into(),
            id: 9,
            create_time: now - 730 * 86_400_000,
            update_time: now - 10 * 86_400_000,
            last_seen_time: None,
            date_key: "2024-12-12".into(),
        };
        assert_eq!(
            resolve_direct_reason(&on_this_day, now, "2026-12-12"),
            WalkReason::OnThisDay { years: 2 }
        );

        let blocks: Vec<Value> = (0..20)
            .map(|i| serde_json::json!({ "type": "paragraph", "children": [{ "text": format!("段落 {i}") }] }))
            .collect();
        let raw = serde_json::to_string(&blocks).unwrap();
        let (preview, truncated) = extract_slate_preview(&raw, MAX_PREVIEW_BLOCKS).unwrap();
        assert!(truncated);
        assert_eq!(preview.len(), MAX_PREVIEW_BLOCKS);
    }
}
