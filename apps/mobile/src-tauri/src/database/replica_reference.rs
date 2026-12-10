use super::{
    replica_json,
    replica_row_reencoding::{decode_sql_key, encode_sql_key},
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 复制引用不能无损转换，原材料保留";
const fn crc_table() -> [u32; 256] {
    let mut table = [0; 256];
    let mut index = 0;
    while index < 256 {
        let mut value = index as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 != 0 {
                0xedb88320 ^ (value >> 1)
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[index] = value;
        index += 1;
    }
    table
}
const CRC: [u32; 256] = crc_table();
fn crc(bytes: &[u8], seed: u32) -> u32 {
    let mut value = seed ^ u32::MAX;
    for byte in bytes {
        value = (value >> 8) ^ CRC[((value ^ u32::from(*byte)) & 255) as usize];
    }
    value ^ u32::MAX
}
fn uint(bytes: &mut Vec<u8>, mut value: usize) {
    loop {
        let byte = (value & 127) as u8;
        value >>= 7;
        bytes.push(byte | if value > 0 { 128 } else { 0 });
        if value == 0 {
            return;
        }
    }
}
fn data(bytes: &mut Vec<u8>, value: &[u8]) {
    uint(bytes, value.len());
    bytes.extend_from_slice(value);
}
fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push(DIGITS[usize::from(byte >> 4)] as char);
        text.push(DIGITS[usize::from(byte & 15)] as char);
    }
    text
}
fn write_text(bytes: &mut Vec<u8>, text: &str) -> Result<(), String> {
    if let Ok(uuid) = uuid::Uuid::parse_str(text) {
        if uuid.to_string() == text {
            bytes.push(1);
            bytes.extend_from_slice(uuid.as_bytes());
            return Ok(());
        }
    }
    if text.len() >= 32
        && text.len() % 2 == 0
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        bytes.push(2);
        uint(bytes, text.len() / 2);
        for pair in text.as_bytes().chunks_exact(2) {
            let number = |byte: u8| {
                if byte <= b'9' {
                    byte - b'0'
                } else {
                    byte - b'a' + 10
                }
            };
            bytes.push((number(pair[0]) << 4) | number(pair[1]));
        }
        return Ok(());
    }
    if text.starts_with('[') {
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            if let Ok(encoded) = encode_sql_key(&value) {
                if replica_json::canonical_bytes(&value)? == text.as_bytes()
                    && replica_json::canonical_bytes(&decode_sql_key(&encoded)?)? == text.as_bytes()
                {
                    bytes.push(3);
                    data(bytes, &encoded);
                    return Ok(());
                }
            }
        }
    }
    bytes.push(0);
    data(bytes, text.as_bytes());
    Ok(())
}

struct Reader<'a> {
    bytes: &'a [u8],
    position: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, size: usize) -> Result<&'a [u8], String> {
        let end = self.position.checked_add(size).ok_or(DAMAGED)?;
        let bytes = self.bytes.get(self.position..end).ok_or(DAMAGED)?;
        self.position = end;
        Ok(bytes)
    }
    fn byte(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn uint(&mut self) -> Result<usize, String> {
        let mut value = 0u64;
        for shift in (0..=49).step_by(7) {
            let byte = self.byte()?;
            value |= u64::from(byte & 127) << shift;
            if byte < 128 && value <= 9_007_199_254_740_991 {
                return usize::try_from(value).map_err(|_| DAMAGED.into());
            }
        }
        Err(DAMAGED.into())
    }
    fn data(&mut self) -> Result<&'a [u8], String> {
        let size = self.uint()?;
        self.take(size)
    }
    fn text(&mut self, tables: Option<&[String]>) -> Result<String, String> {
        match self.byte()? {
            0 => String::from_utf8(self.data()?.to_vec()).map_err(|_| DAMAGED.into()),
            1 => Ok(uuid::Uuid::from_slice(self.take(16)?)
                .map_err(|_| DAMAGED)?
                .to_string()),
            2 => Ok(hex(self.data()?)),
            3 => String::from_utf8(replica_json::canonical_bytes(&decode_sql_key(
                self.data()?,
            )?)?)
            .map_err(|_| DAMAGED.into()),
            4 => {
                let raw = self.data()?;
                let value: String = serde_json::from_slice(raw).map_err(|_| DAMAGED)?;
                if replica_json::canonical_bytes(&json!(value))? != raw {
                    return Err(DAMAGED.into());
                }
                Ok(value)
            }
            5 => tables
                .and_then(|tables| self.uint().ok().and_then(|index| tables.get(index)))
                .cloned()
                .ok_or_else(|| DAMAGED.into()),
            _ => Err(DAMAGED.into()),
        }
    }
}

pub(super) struct Basis {
    #[cfg(test)]
    material: Value,
    birth: String,
    tables: Option<Vec<String>>,
    indices: HashMap<String, usize>,
    seed: u32,
}
impl Basis {
    fn from_value(material: Value) -> Result<Self, String> {
        let birth = material["sharedBirth"].as_str().ok_or(DAMAGED)?.to_owned();
        let tables = material
            .get("tables")
            .map(|value| {
                value
                    .as_array()
                    .ok_or(DAMAGED)?
                    .iter()
                    .map(|value| value.as_str().map(str::to_owned).ok_or(DAMAGED))
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()
            .map_err(|_| DAMAGED)?;
        if tables
            .as_ref()
            .is_some_and(|tables| tables.iter().collect::<HashSet<_>>().len() != tables.len())
        {
            return Err(DAMAGED.into());
        }
        let indices = tables
            .as_ref()
            .map(|tables| {
                tables
                    .iter()
                    .cloned()
                    .enumerate()
                    .map(|(index, name)| (name, index))
                    .collect()
            })
            .unwrap_or_default();
        let material = if let Some(tables) = &tables {
            json!({"sharedBirth":birth,"tables":tables})
        } else {
            json!({"sharedBirth":birth})
        };
        let seed = crc(&replica_json::canonical_bytes(&material)?, 0);
        Ok(Self {
            #[cfg(test)]
            material,
            birth,
            tables,
            indices,
            seed,
        })
    }
    #[cfg(test)]
    pub(super) fn new(birth: String, tables: Vec<String>) -> Result<Self, String> {
        Self::from_value(json!({"sharedBirth":birth,"tables":tables}))
    }
    pub(super) fn read(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes).map_err(|_| DAMAGED)?;
        if value["version"] != 2
            || value["sha256"].as_str()
                != Some(replica_json::canonical_hash(&value["basis"])?.as_str())
        {
            return Err(DAMAGED.into());
        }
        Self::from_value(value["basis"].clone())
    }
    #[cfg(test)]
    pub(super) fn material(&self) -> Result<Vec<u8>, String> {
        replica_json::canonical_bytes(
            &json!({"version":2,"basis":self.material,"sha256":replica_json::canonical_hash(&self.material)?}),
        )
    }
    pub(super) fn encode(&self, reference: [&str; 3]) -> Result<Vec<u8>, String> {
        let mut bytes = vec![0xb1, 2];
        if let Some(index) = self.indices.get(reference[0]) {
            bytes.push(5);
            uint(&mut bytes, *index);
        } else {
            write_text(&mut bytes, reference[0])?;
        }
        write_text(&mut bytes, reference[1])?;
        bytes.push(u8::from(reference[2] != self.birth));
        if reference[2] != self.birth {
            write_text(&mut bytes, reference[2])?;
        }
        bytes.extend_from_slice(&crc(&bytes, self.seed).to_be_bytes());
        if self.decode(&bytes)? != reference.map(str::to_owned) {
            return Err(DAMAGED.into());
        }
        Ok(bytes)
    }
    pub(super) fn decode(&self, bytes: &[u8]) -> Result<[String; 3], String> {
        let end = bytes.len().checked_sub(4).ok_or(DAMAGED)?;
        if crc(&bytes[..end], self.seed)
            != u32::from_be_bytes(bytes[end..].try_into().map_err(|_| DAMAGED)?)
        {
            return Err(DAMAGED.into());
        }
        let mut reader = Reader {
            bytes: &bytes[..end],
            position: 0,
        };
        if reader.take(2)? != [0xb1, 2] {
            return Err(DAMAGED.into());
        }
        let table = reader.text(self.tables.as_deref())?;
        let key = reader.text(None)?;
        let birth = match reader.byte()? {
            0 => self.birth.clone(),
            1 => reader.text(None)?,
            _ => return Err(DAMAGED.into()),
        };
        if reader.position != end {
            return Err(DAMAGED.into());
        }
        Ok([table, key, birth])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires the synthetic Node/WASM reference codec corpus"]
    fn shared_codec_preserves_sql_text_and_rejects_damaged_reference_material() {
        let file = std::env::var("TAU_NATIVE_REFERENCE_CORPUS").unwrap();
        let input: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        let material = input["material"].as_str().unwrap().as_bytes();
        let basis = Basis::read(material).unwrap();
        assert_eq!(basis.material().unwrap(), material);
        let wrong = Basis::new("wrong".into(), vec![]).unwrap();
        let cases = input["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        let mut accepted = 0;
        let mut rejected = 0;
        for case in cases {
            let text = case["encoded"].as_str().unwrap();
            let bytes = text
                .as_bytes()
                .chunks_exact(2)
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect::<Vec<_>>();
            if case["sqlText"] != true {
                assert!(basis.decode(&bytes).is_err());
                rejected += 1;
                continue;
            }
            let reference: Value =
                serde_json::from_str(case["original"].as_str().unwrap()).unwrap();
            let expected = ["table", "key", "birth"].map(|key| reference[key].as_str().unwrap());
            assert_eq!(basis.decode(&bytes).unwrap(), expected);
            assert_eq!(basis.encode(expected).unwrap(), bytes);
            assert!(wrong.decode(&bytes).is_err());
            assert!(basis.decode(&bytes[..bytes.len() - 1]).is_err());
            let mut damaged = bytes;
            damaged[0] ^= 128;
            assert!(basis.decode(&damaged).is_err());
            accepted += 1;
        }
        assert!(accepted > 0 && rejected > 0);
        eprintln!("reference corpus: {accepted} SQL text round trips, {rejected} non-SQL strings rejected");
    }
}
