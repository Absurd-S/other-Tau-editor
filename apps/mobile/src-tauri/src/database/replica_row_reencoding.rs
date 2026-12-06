use flate2::{Decompress, FlushDecompress, Status};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 旧行不能证明无损转换，原材料保留";

fn object<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, String> {
    let value = value.as_object().ok_or(DAMAGED)?;
    if value.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err(DAMAGED.into());
    }
    Ok(value)
}
fn string(value: &Value) -> Result<&str, String> {
    value.as_str().ok_or_else(|| DAMAGED.into())
}
fn array(value: &Value) -> Result<&[Value], String> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| DAMAGED.into())
}
fn flag(value: &Value) -> Result<bool, String> {
    value.as_bool().ok_or_else(|| DAMAGED.into())
}

fn json_bytes(value: &Value) -> Result<u64, String> {
    fn quoted(value: &str) -> u64 {
        2 + value
            .as_bytes()
            .iter()
            .map(|byte| match byte {
                b'"' | b'\\' | 8 | 9 | 10 | 12 | 13 => 2,
                0..=31 => 6,
                _ => 1,
            })
            .sum::<u64>()
    }
    Ok(match value {
        Value::Null => 4,
        Value::Bool(value) => {
            if *value {
                4
            } else {
                5
            }
        }
        Value::String(value) => quoted(value),
        Value::Number(value) => {
            let value = value
                .as_f64()
                .filter(|value| value.is_finite())
                .ok_or(DAMAGED)?;
            if value == 0.0 {
                1
            } else {
                ryu_js::Buffer::new().format_finite(value).len() as u64
            }
        }
        Value::Array(values) => {
            2 + values.len().saturating_sub(1) as u64
                + values
                    .iter()
                    .map(json_bytes)
                    .collect::<Result<Vec<_>, _>>()?
                    .iter()
                    .sum::<u64>()
        }
        Value::Object(values) => {
            let mut length = 2 + values.len().saturating_sub(1) as u64;
            for (key, value) in values {
                length += quoted(key) + 1 + json_bytes(value)?;
            }
            length
        }
    })
}

#[derive(Default)]
struct Encoded {
    hash: Sha256,
    bytes: u64,
}
impl Encoded {
    fn data(&mut self, bytes: &[u8]) {
        self.hash.update(bytes);
        self.bytes += bytes.len() as u64;
    }
    fn byte(&mut self, value: u8) {
        self.data(&[value]);
    }
    fn uint(&mut self, mut value: u64) {
        loop {
            let next = (value & 127) as u8;
            value >>= 7;
            self.byte(next | if value > 0 { 128 } else { 0 });
            if value == 0 {
                break;
            }
        }
    }
    fn text(&mut self, value: &str) {
        self.uint(value.len() as u64);
        self.data(value.as_bytes());
    }
    fn reference(&mut self, value: &Value) -> Result<(), String> {
        object(value, &["table", "key", "birth"])?;
        for key in ["table", "key", "birth"] {
            self.text(string(&value[key])?);
        }
        Ok(())
    }
    fn sql(&mut self, value: &Value) -> Result<(), String> {
        object(value, &["kind", "value"])?;
        match string(&value["kind"])? {
            "null" => {
                object(value, &["kind"])?;
                self.byte(0)
            }
            "integer" => {
                self.byte(1);
                let text = string(&value["value"])?;
                let number = text.parse::<i64>().map_err(|_| DAMAGED)?;
                if number.to_string() != text {
                    return Err(DAMAGED.into());
                }
                if number.unsigned_abs() <= 9_007_199_254_740_991 {
                    self.byte(0);
                    let mut absolute = number.unsigned_abs();
                    self.byte(
                        (absolute & 63) as u8
                            | if number < 0 { 64 } else { 0 }
                            | if absolute > 63 { 128 } else { 0 },
                    );
                    absolute >>= 6;
                    while absolute > 0 {
                        self.byte((absolute & 127) as u8 | if absolute > 127 { 128 } else { 0 });
                        absolute >>= 7;
                    }
                } else {
                    self.byte(1);
                    self.data(&number.to_be_bytes());
                }
            }
            "real" => {
                self.byte(2);
                let number = value["value"]
                    .as_f64()
                    .filter(|value| value.is_finite())
                    .ok_or(DAMAGED)?;
                self.data(&number.to_bits().to_be_bytes());
            }
            "text" => {
                self.byte(3);
                self.text(string(&value["value"])?);
            }
            "blob" => {
                self.byte(4);
                let text = string(&value["value"])?;
                if text.len() % 2 != 0 {
                    return Err(DAMAGED.into());
                }
                self.uint((text.len() / 2) as u64);
                let nibble = |byte: u8| match byte {
                    b'0'..=b'9' => Some(byte - b'0'),
                    b'a'..=b'f' => Some(byte - b'a' + 10),
                    _ => None,
                };
                for pair in text.as_bytes().chunks_exact(2) {
                    self.byte(
                        (nibble(pair[0]).ok_or(DAMAGED)? << 4) | nibble(pair[1]).ok_or(DAMAGED)?,
                    );
                }
            }
            _ => return Err(DAMAGED.into()),
        }
        Ok(())
    }
    fn field(&mut self, value: &Value) -> Result<(), String> {
        match string(&value["kind"])? {
            "reference" => {
                object(value, &["kind", "target"])?;
                self.byte(1);
                self.reference(&value["target"])?;
            }
            "values" => {
                object(value, &["kind", "values", "references"])?;
                self.byte(0);
                let values = array(&value["values"])?;
                self.uint(values.len() as u64);
                for value in values {
                    self.sql(value)?;
                }
                self.byte(u8::from(value.get("references").is_some()));
                if let Some(references) = value.get("references") {
                    let references = array(references)?;
                    self.uint(references.len() as u64);
                    for reference in references {
                        object(reference, &["target", "required"])?;
                        self.reference(&reference["target"])?;
                        self.byte(u8::from(flag(&reference["required"])?));
                    }
                }
            }
            _ => return Err(DAMAGED.into()),
        }
        Ok(())
    }
}

fn version(stamp: &Value, event: &Value) -> Result<[String; 4], String> {
    object(stamp, &["clock", "actor", "sequence"])?;
    Ok([
        string(&stamp["clock"])?.to_owned(),
        string(&stamp["actor"])?.to_owned(),
        string(&stamp["sequence"])?.to_owned(),
        string(event)?.to_owned(),
    ])
}

/// 以旧逻辑值独立构造编码摘要，不依赖新版压缩器或按表推测丢弃字段。
pub(crate) fn preserves_row(
    old: &[u8],
    new: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
) -> Result<(), String> {
    let row: Value = serde_json::from_slice(old).map_err(|_| DAMAGED)?;
    object(
        &row,
        &["ref", "deleted", "lifecycle", "lifecycleEvent", "fields"],
    )?;
    object(&row["ref"], &["table", "key", "birth"])?;
    for (key, expected) in ["table", "key", "birth"].into_iter().zip(reference) {
        if string(&row["ref"][key])? != expected {
            return Err(DAMAGED.into());
        }
    }
    let mut fields = row["fields"]
        .as_object()
        .ok_or(DAMAGED)?
        .iter()
        .collect::<Vec<_>>();
    fields.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    let mut versions = Vec::new();
    let mut known = HashMap::new();
    let mut index = |stamp: &Value, event: &Value| -> Result<usize, String> {
        let value = version(stamp, event)?;
        if let Some(index) = known.get(&value) {
            return Ok(*index);
        }
        let index = versions.len();
        known.insert(value.clone(), index);
        versions.push(value);
        Ok(index)
    };
    let lifecycle = index(&row["lifecycle"], &row["lifecycleEvent"])?;
    let mut indices = Vec::with_capacity(fields.len());
    for (_, field) in &fields {
        object(field, &["stamp", "event", "value", "sources"])?;
        indices.push(index(&field["stamp"], &field["event"])?);
    }
    let mut encoded = Encoded::default();
    encoded.byte(u8::from(flag(&row["deleted"])?));
    encoded.uint(versions.len() as u64);
    for version in versions {
        for part in version {
            encoded.text(&part);
        }
    }
    encoded.uint(lifecycle as u64);
    encoded.uint(fields.len() as u64);
    for ((id, field), version) in fields.into_iter().zip(indices) {
        encoded.text(id);
        encoded.uint(version as u64);
        encoded.field(&field["value"])?;
        encoded.byte(u8::from(field.get("sources").is_some()));
        if let Some(sources) = field.get("sources") {
            let sources = array(sources)?;
            encoded.uint(sources.len() as u64);
            for source in sources {
                encoded.text(string(source)?);
            }
        }
    }
    verify_payload(
        new,
        dictionary,
        encoded.bytes,
        json_bytes(&row)?,
        encoded.hash.finalize().into(),
    )
}

fn verify_payload(
    bytes: &[u8],
    dictionary: &[u8],
    expected: u64,
    logical_bytes: u64,
    hash: [u8; 32],
) -> Result<(), String> {
    if !bytes.starts_with(&[0x54, 0x52, 1, 0]) || bytes.len() < 13 {
        return Err(DAMAGED.into());
    }
    let end = bytes[4..bytes.len().min(15)]
        .iter()
        .position(|byte| *byte == b'|')
        .ok_or(DAMAGED)?
        + 4;
    let logical = std::str::from_utf8(&bytes[4..end])
        .map_err(|_| DAMAGED)?
        .parse::<u32>()
        .map_err(|_| DAMAGED)?;
    if logical == 0 || u64::from(logical) != logical_bytes {
        return Err(DAMAGED.into());
    }
    let mut position = end + 1;
    let mut length = 0u64;
    let mut shift = 0;
    loop {
        let byte = *bytes.get(position).ok_or(DAMAGED)?;
        position += 1;
        if shift > 28 {
            return Err(DAMAGED.into());
        }
        length |= u64::from(byte & 127) << shift;
        shift += 7;
        if byte & 128 == 0 {
            break;
        }
    }
    if length != expected {
        return Err(DAMAGED.into());
    }
    let compressed = &bytes[position..];
    let mut decoder = Decompress::new(true);
    let mut actual = Sha256::new();
    let mut buffer = vec![0; expected.clamp(1, 64 * 1024) as usize];
    let mut provided = false;
    loop {
        let before_in = decoder.total_in();
        let before_out = decoder.total_out();
        let result = decoder.decompress(
            &compressed[before_in as usize..],
            &mut buffer,
            FlushDecompress::None,
        );
        let written = (decoder.total_out() - before_out) as usize;
        if decoder.total_out() > expected {
            return Err(DAMAGED.into());
        }
        actual.update(&buffer[..written]);
        match result {
            Ok(Status::StreamEnd) => break,
            Err(error) if error.needs_dictionary().is_some() && !provided => {
                if decoder.set_dictionary(dictionary).map_err(|_| DAMAGED)?
                    != error.needs_dictionary().ok_or(DAMAGED)?
                {
                    return Err(DAMAGED.into());
                }
                provided = true;
            }
            Err(_) => return Err(DAMAGED.into()),
            _ if decoder.total_in() == before_in && decoder.total_out() == before_out => {
                return Err(DAMAGED.into())
            }
            _ => {}
        }
    }
    let actual: [u8; 32] = actual.finalize().into();
    if decoder.total_out() != expected
        || decoder.total_in() != compressed.len() as u64
        || actual != hash
    {
        return Err(DAMAGED.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, OpenFlags};
    use std::path::{Path, PathBuf};

    fn isolated(name: &str) -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize()
            .unwrap()
            .join("output/replica-business");
        let path = PathBuf::from(std::env::var(name).unwrap())
            .canonicalize()
            .unwrap();
        assert!(path.starts_with(root));
        path
    }

    #[test]
    #[ignore = "requires authorized frozen legacy and compact metadata corpus"]
    fn real_legacy_baselines_keep_every_value_version_and_reference_in_compact_representation() {
        let original = isolated("TAU_REENCODING_ORIGINAL");
        let packed = isolated("TAU_REENCODING_PACKED");
        let original =
            Connection::open_with_flags(original, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let packed = Connection::open_with_flags(packed, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let checkpoint: Vec<u8> = original
            .query_row("SELECT checkpoint FROM replica_state", [], |row| row.get(0))
            .unwrap();
        let checkpoint: Value = serde_json::from_slice(&checkpoint).unwrap();
        let dictionary = checkpoint["id"].as_str().unwrap().as_bytes();
        let expected: u64 = original
            .query_row(
                "SELECT count(*) FROM replica_rows WHERE baseline IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(expected > 600000);
        let mut statement=original.prepare("SELECT row_key,table_name,global_key,birth,baseline FROM replica_rows WHERE baseline IS NOT NULL ORDER BY row_key").unwrap();
        let mut lookup = packed
            .prepare("SELECT baseline FROM replica_rows WHERE row_key=?1")
            .unwrap();
        let mut rows = statement.query([]).unwrap();
        let started = std::time::Instant::now();
        let mut count = 0u64;
        while let Some(row) = rows.next().unwrap() {
            let key: String = row.get(0).unwrap();
            let table: String = row.get(1).unwrap();
            let global: String = row.get(2).unwrap();
            let birth: String = row.get(3).unwrap();
            let old: Vec<u8> = row.get(4).unwrap();
            let new: Vec<u8> = lookup.query_row([key], |row| row.get(0)).unwrap();
            preserves_row(&old, &new, [&table, &global, &birth], dictionary)
                .unwrap_or_else(|error| panic!("{error}; ordinal={count}; table={table}"));
            if count == 0 {
                let mut changed: Value = serde_json::from_slice(&old).unwrap();
                let event = changed["lifecycleEvent"].as_str().unwrap().to_owned();
                assert!(!event.is_empty());
                let replacement = format!(
                    "{}{}",
                    if event.starts_with('x') { "y" } else { "x" },
                    &event[1..]
                );
                changed["lifecycleEvent"] = Value::String(replacement.clone());
                for field in changed["fields"].as_object_mut().unwrap().values_mut() {
                    if field["event"] == event {
                        field["event"] = Value::String(replacement.clone());
                    }
                }
                let unchanged: Value = serde_json::from_slice(&old).unwrap();
                assert_eq!(
                    json_bytes(&changed).unwrap(),
                    json_bytes(&unchanged).unwrap()
                );
                assert!(preserves_row(
                    &serde_json::to_vec(&changed).unwrap(),
                    &new,
                    [&table, &global, &birth],
                    dictionary
                )
                .is_err());
                let mut damaged = new.clone();
                let last = damaged.len() - 1;
                damaged[last] ^= 1;
                assert!(
                    preserves_row(&old, &damaged, [&table, &global, &birth], dictionary).is_err()
                );
                assert!(preserves_row(
                    &old,
                    &new,
                    [&table, "different identity", &birth],
                    dictionary
                )
                .is_err());
                assert!(preserves_row(
                    &old,
                    &new[..new.len() - 1],
                    [&table, &global, &birth],
                    dictionary
                )
                .is_err());
            }
            count += 1;
        }
        assert_eq!(count, expected);
        eprintln!(
            "[replica-row-reencoding] rows={count} elapsedMs={}",
            started.elapsed().as_secs_f64() * 1000.0
        );
    }
}
