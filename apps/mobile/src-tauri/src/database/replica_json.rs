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
    write(value, &mut |part| digest.update(part))?;
    Ok(format!("{:x}", digest.finalize()))
}
