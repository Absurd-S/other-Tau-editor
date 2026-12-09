use serde_json::Value;
use sha2::{Digest, Sha256};

fn invalid() -> String {
    "REPLICA_JSON_INVALID".into()
}

pub(super) fn canonical_hash(value: &Value) -> Result<String, String> {
    fn write(value: &Value, digest: &mut Sha256) -> Result<(), String> {
        match value {
            Value::Number(number) => {
                let value = number
                    .as_f64()
                    .filter(|value| value.is_finite())
                    .ok_or_else(invalid)?;
                if value == 0.0 {
                    digest.update(b"0");
                } else {
                    digest.update(ryu_js::Buffer::new().format_finite(value).as_bytes());
                }
            }
            Value::Array(values) => {
                digest.update(b"[");
                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        digest.update(b",");
                    }
                    write(value, digest)?;
                }
                digest.update(b"]");
            }
            Value::Object(values) => {
                let mut keys = values.keys().collect::<Vec<_>>();
                keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                digest.update(b"{");
                for (index, key) in keys.into_iter().enumerate() {
                    if index > 0 {
                        digest.update(b",");
                    }
                    digest.update(
                        serde_json::to_string(key)
                            .map_err(|_| invalid())?
                            .as_bytes(),
                    );
                    digest.update(b":");
                    write(&values[key], digest)?;
                }
                digest.update(b"}");
            }
            _ => digest.update(value.to_string().as_bytes()),
        }
        Ok(())
    }
    let mut digest = Sha256::new();
    write(value, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}
