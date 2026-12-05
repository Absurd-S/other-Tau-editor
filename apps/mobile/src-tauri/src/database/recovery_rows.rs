use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub(super) const PART_BYTES: usize = 16 * 1024;

pub(super) fn preserve_content_resource_originals(
    conn: &Connection,
    content: i64,
) -> Result<(), String> {
    let source: String = conn
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let tables = [
        "contents",
        "content_documents",
        "content_document_states",
        "content_document_blocks",
        "content_document_node_blocks",
        "content_document_block_counts",
    ];
    let archive = RecoveryRowStore::new(conn, &source, &tables)?;
    for table in tables {
        let extra = match table {
            "content_document_blocks" => ",block_id",
            "content_document_node_blocks" => ",node_id",
            _ => "",
        };
        let column = if table == "contents" {
            "id"
        } else {
            "content_id"
        };
        let mut statement = conn
            .prepare(&format!(
                "SELECT {column}{extra} FROM {table} WHERE {column}=?1"
            ))
            .map_err(|e| e.to_string())?;
        let keys = statement
            .query_map([content], |row| {
                let mut key = vec![row.get::<_, Value>(0)?];
                if !extra.is_empty() {
                    key.push(row.get(1)?);
                }
                Ok(key)
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        for key in keys {
            archive.capture(
                table,
                &key,
                "legacy-resource-original-missing",
                &format!("content:{content}"),
            )?;
        }
    }
    Ok(())
}
const HEADER_BYTES: usize = 1024 * 1024;

#[derive(Debug, Serialize)]
pub(crate) struct RecoveryPacket {
    pub id: String,
    pub bytes: usize,
    pub parts: usize,
    pub created: bool,
}

struct Cell {
    name: String,
    declaration: String,
    primary_key: i64,
    hidden: i64,
    storage: String,
    bytes: usize,
    scalar: Option<[u8; 8]>,
}

struct SourceRecord {
    where_sql: String,
    cells: Vec<Cell>,
    prefix: Vec<u8>,
    length: usize,
}

pub(super) fn canonical_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        serde_json::Value::Object(values) => {
            let mut keys = values.keys().collect::<Vec<_>>();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|key| format!(
                        "{}:{}",
                        serde_json::to_string(key).expect("JSON key"),
                        canonical_json(&values[*key])
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        _ => value.to_string(),
    }
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn valid_identifier(value: &serde_json::Value) -> bool {
    value.as_str().is_some_and(|value| {
        !value.is_empty() && value.encode_utf16().count() <= 4096 && !value.contains('\0')
    })
}

fn header_body_length(header: &serde_json::Value) -> Result<u64, String> {
    if header["format"] != "tau/sqlite-row"
        || header["version"] != 1
        || !header["sql"].is_string()
        || !["UTF-8", "UTF-16le", "UTF-16be"].contains(&header["encoding"].as_str().unwrap_or(""))
        || ["source", "component", "reason", "table"]
            .iter()
            .any(|key| !valid_identifier(&header[*key]))
    {
        return Err("恢复材料头无效或版本不兼容".into());
    }
    let columns = header["columns"]
        .as_array()
        .filter(|columns| !columns.is_empty() && columns.len() <= 32767)
        .ok_or("恢复材料列定义无效")?;
    let mut names = BTreeSet::new();
    columns.iter().try_fold(0u64, |total, column| {
        let name = column["name"].as_str().ok_or("恢复材料列名无效")?;
        if !valid_identifier(&column["name"])
            || !names.insert(name)
            || !column["declaration"].is_string()
            || ["primaryKey", "hidden"].iter().any(|key| {
                column[*key]
                    .as_u64()
                    .is_none_or(|value| value > 9_007_199_254_740_991)
            })
        {
            return Err("恢复材料列定义无效".into());
        }
        let bytes = column["bytes"]
            .as_u64()
            .filter(|value| *value <= 9_007_199_254_740_991)
            .ok_or("恢复材料列长度无效")?;
        let storage = column["storage"].as_str().ok_or("恢复材料列类型无效")?;
        if !["null", "integer", "real", "text", "blob"].contains(&storage)
            || (storage == "null" && bytes != 0)
            || (["integer", "real"].contains(&storage) && bytes != 8)
        {
            return Err("恢复材料列类型或长度无效".into());
        }
        total.checked_add(bytes).ok_or("恢复材料过大".into())
    })
}

pub(crate) struct RecoveryRowStore<'a> {
    conn: &'a Connection,
    source: &'a str,
    allowed: &'a [&'a str],
    local: bool,
}

impl<'a> RecoveryRowStore<'a> {
    pub fn new(
        conn: &'a Connection,
        source: &'a str,
        allowed: &'a [&'a str],
    ) -> Result<Self, String> {
        if source.is_empty() || source.len() > 4096 || source.contains('\0') {
            return Err("恢复材料来源无效".into());
        }
        Ok(Self {
            conn,
            source,
            allowed,
            local: false,
        })
    }

    pub fn new_local(
        conn: &'a Connection,
        source: &'a str,
        allowed: &'a [&'a str],
    ) -> Result<Self, String> {
        let mut store = Self::new(conn, source, allowed)?;
        store.local = true;
        Ok(store)
    }

    fn records_table(&self) -> &'static str {
        if self.local {
            "local_recovery_records"
        } else {
            "recovery_records"
        }
    }

    fn parts_table(&self) -> &'static str {
        if self.local {
            "local_recovery_record_parts"
        } else {
            "recovery_record_parts"
        }
    }

    fn stream(
        &self,
        table: &str,
        where_sql: &str,
        key: &[Value],
        cells: &[Cell],
        prefix: &[u8],
        mut write: impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        write(prefix)?;
        for cell in cells {
            if cell.storage == "null" {
                continue;
            }
            if let Some(bytes) = cell.scalar {
                write(&bytes)?;
                continue;
            }
            let sql = format!(
                "SELECT substr(CAST({} AS BLOB),?{},?{}) FROM {} WHERE {}",
                quoted(&cell.name),
                key.len() + 1,
                key.len() + 2,
                quoted(table),
                where_sql
            );
            let mut query = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
            for offset in (0..cell.bytes).step_by(PART_BYTES) {
                let count = (cell.bytes - offset).min(PART_BYTES);
                let mut args = key.to_vec();
                args.push(Value::Integer((offset + 1) as i64));
                args.push(Value::Integer(count as i64));
                let bytes: Vec<u8> = query
                    .query_row(params_from_iter(args), |row| row.get(0))
                    .map_err(|e| e.to_string())?;
                if bytes.len() != count {
                    return Err("原记录在保全过程中发生变化".into());
                }
                write(&bytes)?;
            }
        }
        Ok(())
    }

    pub fn fingerprint(&self, table: &str, key: &[Value]) -> Result<String, String> {
        if self.conn.is_autocommit() {
            return Err("原行指纹需要一致性读取事务".into());
        }
        let SourceRecord {
            where_sql,
            cells,
            prefix,
            ..
        } = self.source_record(table, key, "fingerprint", "fingerprint")?;
        let mut hash = Sha256::new();
        self.stream(table, &where_sql, key, &cells, &prefix, |bytes| {
            hash.update(bytes);
            Ok(())
        })?;
        Ok(format!("{:x}", hash.finalize()))
    }
    fn source_record(
        &self,
        table: &str,
        key: &[Value],
        reason: &str,
        component: &str,
    ) -> Result<SourceRecord, String> {
        if !self.allowed.contains(&table)
            || ["recovery_", "local_recovery_", "replica_", "sqlite_"]
                .iter()
                .any(|prefix| table.starts_with(prefix))
        {
            return Err("该表不在本次保全范围内".into());
        }
        let sql: String = self
            .conn
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
                [table],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let definitions = self
            .conn
            .prepare(&format!("PRAGMA table_xinfo({})", quoted(table)))
            .map_err(|e| e.to_string())?
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut primary = definitions
            .iter()
            .filter(|column| column.2 > 0)
            .collect::<Vec<_>>();
        primary.sort_by_key(|column| column.2);
        if definitions.is_empty()
            || definitions.len() > 32767
            || primary.is_empty()
            || primary.len() != key.len()
        {
            return Err("保全主键列数不符".into());
        }
        let where_sql = primary
            .iter()
            .enumerate()
            .map(|(index, column)| format!("{} IS ?{}", quoted(&column.0), index + 1))
            .collect::<Vec<_>>()
            .join(" AND ");
        let mut cells = Vec::with_capacity(definitions.len());
        for (name, declaration, primary_key, hidden) in definitions {
            let column = quoted(&name);
            let query=format!("SELECT typeof({column}),CASE WHEN typeof({column}) IN('text','blob') THEN length(CAST({column} AS BLOB)) ELSE 0 END,CASE WHEN typeof({column}) IN('integer','real') THEN {column} ELSE NULL END FROM {} WHERE {} LIMIT 2",quoted(table),where_sql);
            let mut statement = self.conn.prepare(&query).map_err(|e| e.to_string())?;
            let mut rows = statement
                .query(params_from_iter(key.iter()))
                .map_err(|e| e.to_string())?;
            let row = rows
                .next()
                .map_err(|e| e.to_string())?
                .ok_or("原记录不存在")?;
            let storage: String = row.get(0).map_err(|e| e.to_string())?;
            let length: i64 = row.get(1).map_err(|e| e.to_string())?;
            let (bytes, scalar) = match storage.as_str() {
                "null" => (0, None),
                "integer" => (
                    8,
                    Some(
                        row.get::<_, i64>(2)
                            .map_err(|e| e.to_string())?
                            .to_be_bytes(),
                    ),
                ),
                "real" => (
                    8,
                    Some(
                        row.get::<_, f64>(2)
                            .map_err(|e| e.to_string())?
                            .to_bits()
                            .to_be_bytes(),
                    ),
                ),
                "text" | "blob" => (usize::try_from(length).map_err(|e| e.to_string())?, None),
                _ => return Err("原记录存储类型未知".into()),
            };
            if rows.next().map_err(|e| e.to_string())?.is_some() {
                return Err("原记录主键不唯一".into());
            }
            cells.push(Cell {
                name,
                declaration,
                primary_key,
                hidden,
                storage,
                bytes,
                scalar,
            });
        }
        let encoding: String = self
            .conn
            .pragma_query_value(None, "encoding", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        if !["UTF-8", "UTF-16le", "UTF-16be"].contains(&encoding.as_str()) {
            return Err("原记录编码不受支持".into());
        }
        let header_value = json!({"format":"tau/sqlite-row","version":1,"source":self.source,"component":component,"reason":reason,"table":table,"sql":sql,"encoding":encoding,"columns":cells.iter().map(|cell|json!({"name":cell.name,"declaration":cell.declaration,"primaryKey":cell.primary_key,"hidden":cell.hidden,"storage":cell.storage,"bytes":cell.bytes})).collect::<Vec<_>>()});
        header_body_length(&header_value)?;
        let header = canonical_json(&header_value);
        if header.len() > HEADER_BYTES {
            return Err("恢复材料头超过预算".into());
        }
        let mut prefix = b"TAUREC01".to_vec();
        prefix.extend_from_slice(&(header.len() as u32).to_be_bytes());
        prefix.extend_from_slice(header.as_bytes());
        let length = cells.iter().try_fold(prefix.len(), |total, cell| {
            total.checked_add(cell.bytes).ok_or("恢复材料过大")
        })?;
        Ok(SourceRecord {
            where_sql,
            cells,
            prefix,
            length,
        })
    }

    pub fn capture(
        &self,
        table: &str,
        key: &[Value],
        reason: &str,
        component: &str,
    ) -> Result<RecoveryPacket, String> {
        if self.conn.is_autocommit() {
            return Err("恢复材料需要原准备事务".into());
        }
        if !self.allowed.contains(&table)
            || ["recovery_", "replica_", "sqlite_"]
                .iter()
                .any(|prefix| table.starts_with(prefix))
        {
            return Err("该表不在本次保全范围内".into());
        }
        let configured: bool = self
            .conn
            .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state')", [], |row| {
                row.get(0)
            })
            .map_err(|e| e.to_string())?;
        let active: bool = configured
            && self
                .conn
                .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
                    row.get(0)
                })
                .map_err(|e| e.to_string())?;
        let incomplete: bool = !configured && self.conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*')",[],|row|row.get(0)).map_err(|e|e.to_string())?;
        if !self.local && (active || incomplete) {
            return Err("已有复制会话需显式迁移，不能绕过会话保全".into());
        }
        if !valid_identifier(&json!(reason)) || !valid_identifier(&json!(component)) {
            return Err("恢复材料归属无效".into());
        }
        let SourceRecord {
            where_sql,
            cells,
            prefix,
            length,
        } = self.source_record(table, key, reason, component)?;
        let mut hash = Sha256::new();
        self.stream(table, &where_sql, key, &cells, &prefix, |bytes| {
            hash.update(bytes);
            Ok(())
        })?;
        let id = format!("{:x}", hash.finalize());
        let parts = length.div_ceil(PART_BYTES);
        if self
            .conn
            .query_row(
                &format!("SELECT 1 FROM {} WHERE id=?1", self.records_table()),
                [&id],
                |_| Ok(()),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_some()
        {
            self.verify(&id)?;
            return Ok(RecoveryPacket {
                id,
                bytes: length,
                parts,
                created: false,
            });
        }
        self.conn.execute(&format!("INSERT INTO {}(id,source_id,component_id,reason_code,table_name,byte_length,part_count)VALUES(?1,?2,?3,?4,?5,?6,?7)", self.records_table()),params![id,self.source,component,reason,table,length as i64,parts as i64]).map_err(|e|e.to_string())?;
        let mut buffer = Vec::with_capacity(PART_BYTES);
        let mut index = 0;
        let mut flush = |buffer: &mut Vec<u8>| -> Result<(), String> {
            if !buffer.is_empty() {
                self.conn
                    .execute(
                        &format!(
                            "INSERT INTO {}(record_id,part_index,data)VALUES(?1,?2,?3)",
                            self.parts_table()
                        ),
                        params![id, index, buffer.as_slice()],
                    )
                    .map_err(|e| e.to_string())?;
                index += 1;
                buffer.clear();
            }
            Ok(())
        };
        self.stream(table, &where_sql, key, &cells, &prefix, |bytes| {
            let mut offset = 0;
            while offset < bytes.len() {
                let count = (PART_BYTES - buffer.len()).min(bytes.len() - offset);
                buffer.extend_from_slice(&bytes[offset..offset + count]);
                offset += count;
                if buffer.len() == PART_BYTES {
                    flush(&mut buffer)?;
                }
            }
            Ok(())
        })?;
        flush(&mut buffer)?;
        self.verify(&id)?;
        Ok(RecoveryPacket {
            id,
            bytes: length,
            parts,
            created: true,
        })
    }

    pub fn verify(&self, id: &str) -> Result<(), String> {
        let (source,component,reason,table,length,count):(String,String,String,String,i64,i64)=self.conn.query_row(&format!("SELECT source_id,component_id,reason_code,table_name,byte_length,part_count FROM {} WHERE id=?1", self.records_table()),[id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?))).map_err(|e|format!("RECOVERY_STORAGE: {e}"))?;
        if length <= 0 || count <= 0 {
            return Err("恢复材料索引无效".into());
        }
        let mut statement=self.conn.prepare(&format!("SELECT part_index,CASE WHEN typeof(data)='blob' AND length(data)<=16384 THEN data END FROM {} WHERE record_id=?1 ORDER BY part_index", self.parts_table())).map_err(|e|format!("RECOVERY_STORAGE: {e}"))?;
        let mut cursor = statement
            .query([id])
            .map_err(|e| format!("RECOVERY_STORAGE: {e}"))?;
        let (mut index, mut size) = (0, 0);
        let mut hash = Sha256::new();
        let mut prefix = Vec::new();
        let mut header_length = None;
        while let Some(row) = cursor
            .next()
            .map_err(|e| format!("RECOVERY_STORAGE: {e}"))?
        {
            let actual: i64 = row.get(0).map_err(|e| format!("RECOVERY_STORAGE: {e}"))?;
            let bytes: Vec<u8> = row
                .get::<_, Option<Vec<u8>>>(1)
                .map_err(|e| format!("RECOVERY_STORAGE: {e}"))?
                .ok_or("恢复材料分片过大或类型无效")?;
            if actual != index
                || bytes.is_empty()
                || bytes.len() > PART_BYTES
                || (index < count - 1 && bytes.len() != PART_BYTES)
            {
                return Err("恢复材料分片不完整".into());
            }
            hash.update(&bytes);
            size += bytes.len() as i64;
            index += 1;
            if header_length.is_none_or(|length| prefix.len() < length) {
                prefix.extend_from_slice(&bytes);
                if header_length.is_none() && prefix.len() >= 12 {
                    if &prefix[..8] != b"TAUREC01" {
                        return Err("恢复材料格式无效".into());
                    }
                    let length =
                        u32::from_be_bytes(prefix[8..12].try_into().map_err(|_| "恢复材料头无效")?)
                            as usize;
                    if length > HEADER_BYTES {
                        return Err("恢复材料头超过预算".into());
                    }
                    header_length = Some(length + 12);
                }
            }
        }
        if size != length || index != count || format!("{:x}", hash.finalize()) != id {
            return Err("恢复材料摘要或长度不符".into());
        }
        let end = header_length
            .filter(|end| *end <= prefix.len())
            .ok_or("恢复材料头未齐")?;
        let header: serde_json::Value =
            serde_json::from_slice(&prefix[12..end]).map_err(|e| e.to_string())?;
        let body = header_body_length(&header)?;
        if header["format"] != "tau/sqlite-row"
            || header["version"] != 1
            || header["source"] != source
            || header["component"] != component
            || header["reason"] != reason
            || header["table"] != table
            || body + end as u64 != length as u64
        {
            return Err("恢复材料头与索引不符".into());
        }
        Ok(())
    }

    /// 仅供有界索引筛选；采用字段前仍须核验完整包摘要。
    pub fn peek_text(&self, id: &str, name: &str, limit: usize) -> Result<Option<String>, String> {
        let (source,component,reason,table,length):(String,String,String,String,i64)=self.conn.query_row(
            &format!("SELECT source_id,component_id,reason_code,table_name,byte_length FROM {} WHERE id=?1", self.records_table()),
            [id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))
        ).map_err(|e|format!("RECOVERY_STORAGE: {e}"))?;
        if source != self.source || !self.allowed.contains(&table.as_str()) || length < 12 {
            return Err("恢复材料索引归属无效".into());
        }
        let part = |index: usize| -> Result<Vec<u8>, String> {
            let bytes:Option<Vec<u8>>=self.conn.query_row(
                &format!("SELECT CASE WHEN typeof(data)='blob' AND length(data)<=?3 THEN data END FROM {} WHERE record_id=?1 AND part_index=?2", self.parts_table()),
                params![id,index,PART_BYTES],|row|row.get(0)
            ).map_err(|e|format!("RECOVERY_STORAGE: {e}"))?;
            bytes
                .filter(|value| !value.is_empty())
                .ok_or("恢复材料分片缺失或过大".into())
        };
        let mut prefix = part(0)?;
        if prefix.len() < 12 || &prefix[..8] != b"TAUREC01" {
            return Err("恢复材料头无效".into());
        }
        let end = 12
            + u32::from_be_bytes(prefix[8..12].try_into().map_err(|_| "恢复材料头无效")?) as usize;
        if end > HEADER_BYTES + 12 {
            return Err("恢复材料头超过预算".into());
        }
        while prefix.len() < end {
            if prefix.len() % PART_BYTES != 0 {
                return Err("恢复材料头未齐".into());
            }
            prefix.extend_from_slice(&part(prefix.len() / PART_BYTES)?);
        }
        let header: serde_json::Value =
            serde_json::from_slice(&prefix[12..end]).map_err(|e| e.to_string())?;
        if header_body_length(&header)?.checked_add(end as u64) != Some(length as u64)
            || header["source"] != source
            || header["component"] != component
            || header["reason"] != reason
            || header["table"] != table
        {
            return Err("恢复材料头与索引不符".into());
        }
        let mut offset = end;
        for column in header["columns"].as_array().ok_or("恢复材料列缺失")? {
            let bytes = usize::try_from(column["bytes"].as_u64().ok_or("恢复材料列长度无效")?)
                .map_err(|e| e.to_string())?;
            if column["name"] == name {
                if column["storage"] != "text" || bytes > limit {
                    return Err("恢复材料文本字段无效或过大".into());
                }
                let mut value = Vec::with_capacity(bytes);
                while value.len() < bytes {
                    let position = offset + value.len();
                    let data = part(position / PART_BYTES)?;
                    let from = position % PART_BYTES;
                    if from >= data.len() {
                        return Err("恢复材料字段未齐".into());
                    }
                    let size = (bytes - value.len()).min(data.len() - from);
                    value.extend_from_slice(&data[from..from + size]);
                }
                return match header["encoding"].as_str() {
                    Some("UTF-8") => String::from_utf8(value)
                        .map(Some)
                        .map_err(|e| e.to_string()),
                    Some(encoding @ ("UTF-16le" | "UTF-16be")) => {
                        if value.len() % 2 != 0 {
                            return Err("恢复材料文本编码无效".into());
                        }
                        let units = value
                            .chunks_exact(2)
                            .map(|v| {
                                if encoding == "UTF-16le" {
                                    u16::from_le_bytes([v[0], v[1]])
                                } else {
                                    u16::from_be_bytes([v[0], v[1]])
                                }
                            })
                            .collect::<Vec<_>>();
                        String::from_utf16(&units)
                            .map(Some)
                            .map_err(|e| e.to_string())
                    }
                    _ => Err("恢复材料文本编码不受支持".into()),
                };
            }
            offset = offset.checked_add(bytes).ok_or("恢复材料偏移过大")?;
        }
        Ok(None)
    }
}
