use serde_json::Value;
use sha2::{Digest, Sha256};

fn invalid() -> String {
    "REPLICA_JSON_INVALID".into()
}

fn write(value: &Value, output: &mut dyn FnMut(&[u8])) -> Result<(), String> {
    match value {
        Value::Number(number) => {
            let value = number
                .as_f64()
                .filter(|value| value.is_finite())
                .ok_or_else(invalid)?;
            if value == 0.0 {
                output(b"0");
            } else {
                output(ryu_js::Buffer::new().format_finite(value).as_bytes());
            }
        }
        Value::Array(values) => {
            output(b"[");
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output(b",");
                }
                write(value, output)?;
            }
            output(b"]");
        }
        Value::Object(values) => {
            let mut keys = values.keys().collect::<Vec<_>>();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            output(b"{");
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    output(b",");
                }
                output(
                    serde_json::to_string(key)
                        .map_err(|_| invalid())?
                        .as_bytes(),
                );
                output(b":");
                write(&values[key], output)?;
            }
            output(b"}");
        }
        _ => output(value.to_string().as_bytes()),
    }
    Ok(())
}

pub(super) fn canonical_bytes(value: &Value) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    write(value, &mut |part| bytes.extend_from_slice(part))?;
    Ok(bytes)
}

pub(super) fn canonical_hash(value: &Value) -> Result<String, String> {
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 8192];
    let mut length = 0;
    write(value, &mut |part| {
        if part.len() > buffer.len() - length {
            digest.update(&buffer[..length]);
            length = 0;
        }
        if part.len() >= buffer.len() {
            digest.update(part);
        } else {
            buffer[length..length + part.len()].copy_from_slice(part);
            length += part.len();
        }
    })?;
    digest.update(&buffer[..length]);
    Ok(format!("{:x}", digest.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_hash_keeps_utf16_order_and_bytes_across_buffer_boundaries() {
        for length in [0, 8191, 8192, 8193, 16384] {
            let text = "a".repeat(length);
            let value =
                serde_json::json!({"\u{e000}":null,"\u{10000}":-0.0,"text":text,"line":"\n\"\\"});
            let expected = format!(
                "{{\"line\":\"\\n\\\"\\\\\",\"text\":\"{text}\",\"\u{10000}\":0,\"\u{e000}\":null}}"
            );
            assert_eq!(
                canonical_hash(&value).unwrap(),
                format!("{:x}", Sha256::digest(expected.as_bytes()))
            );
        }
    }
}
