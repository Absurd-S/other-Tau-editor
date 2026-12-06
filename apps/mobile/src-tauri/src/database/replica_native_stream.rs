use super::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};

pub(crate) trait ChangesetRead: Read + Seek {}
impl<T: Read + Seek> ChangesetRead for T {}

pub(crate) struct ChangesetSource<'a> {
    input: &'a mut dyn ChangesetRead,
    pub bytes: u64,
    sha256: &'a str,
}

impl<'a> ChangesetSource<'a> {
    pub fn new(
        input: &'a mut dyn ChangesetRead,
        bytes: u64,
        sha256: &'a str,
    ) -> Result<Self, String> {
        if bytes == 0
            || bytes > 9_007_199_254_740_991
            || sha256.len() != 64
            || !sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Err("REPLICA_CHANGESET_INVALID: 变化流描述无效".into());
        }
        Ok(Self {
            input,
            bytes,
            sha256,
        })
    }

    pub fn read<T>(
        &mut self,
        body: impl FnOnce(&mut dyn Read) -> Result<T, String>,
    ) -> Result<T, String> {
        if self
            .input
            .seek(SeekFrom::End(0))
            .map_err(|_| "REPLICA_CHANGESET_DAMAGED")?
            != self.bytes
        {
            return Err("REPLICA_CHANGESET_DAMAGED: 变化流长度不符".into());
        }
        self.input
            .seek(SeekFrom::Start(0))
            .map_err(|_| "REPLICA_CHANGESET_DAMAGED")?;
        let mut verified = VerifiedReader {
            input: self.input,
            hash: Sha256::new(),
            bytes: 0,
        };
        let result = body(&mut verified)?;
        if verified.bytes != self.bytes || format!("{:x}", verified.hash.finalize()) != self.sha256
        {
            return Err("REPLICA_CHANGESET_DAMAGED: 变化流未完整读取或摘要不符".into());
        }
        Ok(result)
    }

    pub fn visit(
        &mut self,
        mut visit: impl FnMut(RowChange) -> Result<(), String>,
    ) -> Result<(), String> {
        self.read(|input| visit_stream(input, &mut visit))
    }
}

struct VerifiedReader<'a> {
    input: &'a mut dyn ChangesetRead,
    hash: Sha256,
    bytes: u64,
}
impl Read for VerifiedReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let length = self.input.read(buffer)?;
        self.hash.update(&buffer[..length]);
        self.bytes += length as u64;
        Ok(length)
    }
}

struct Input<'a>(&'a mut dyn Read);
unsafe extern "C" fn read_input(
    context: *mut c_void,
    buffer: *mut c_void,
    length: *mut c_int,
) -> c_int {
    if context.is_null() || buffer.is_null() || length.is_null() || *length < 0 {
        return ffi::SQLITE_MISUSE;
    }
    let input = &mut *context.cast::<Input<'_>>();
    let bytes = slice::from_raw_parts_mut(buffer.cast::<u8>(), *length as usize);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| loop {
        match input.0.read(bytes) {
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            result => break result,
        }
    }));
    match result {
        Ok(Ok(count)) if count <= bytes.len() => {
            *length = count as c_int;
            ffi::SQLITE_OK
        }
        _ => {
            *length = 0;
            ffi::SQLITE_IOERR
        }
    }
}

pub(crate) fn visit_stream(
    input: &mut dyn Read,
    mut visit: impl FnMut(RowChange) -> Result<(), String>,
) -> Result<(), String> {
    let mut input = Input(input);
    let mut handle = ptr::null_mut();
    unsafe {
        let status = ffi::sqlite3changeset_start_strm(
            &mut handle,
            Some(read_input),
            (&mut input as *mut Input<'_>).cast(),
        );
        let iterator = Changeset(handle);
        checked(status)?;
        loop {
            match ffi::sqlite3changeset_next(iterator.0) {
                ffi::SQLITE_DONE => return Ok(()),
                ffi::SQLITE_ROW => visit(read_row(iterator.0)?)?,
                status => return Err(format!("Invalid changeset: {status}")),
            }
        }
    }
}

pub(crate) fn apply_stream(
    connection: &Connection,
    input: &mut dyn Read,
) -> Result<ApplyResult, String> {
    let mut input = Input(input);
    apply_with(connection, |context| unsafe {
        ffi::sqlite3changeset_apply_v2_strm(
            connection.handle(),
            Some(read_input),
            (&mut input as *mut Input<'_>).cast(),
            None,
            Some(abort_conflict),
            context,
            ptr::null_mut(),
            ptr::null_mut(),
            ffi::SQLITE_CHANGESETAPPLY_FKNOACTION,
        )
    })
}

impl RowChange {
    pub(crate) fn digest(&self) -> [u8; 32] {
        let mut hash = Sha256::new();
        fn field(hash: &mut Sha256, kind: u8, bytes: &[u8]) {
            hash.update([kind]);
            hash.update((bytes.len() as u64).to_le_bytes());
            hash.update(bytes);
        }
        field(&mut hash, 0, self.table.as_bytes());
        field(&mut hash, 1, self.operation.as_bytes());
        field(
            &mut hash,
            2,
            &self
                .primary_key
                .iter()
                .map(|value| u8::from(*value))
                .collect::<Vec<_>>(),
        );
        for values in [&self.old_values, &self.new_values] {
            hash.update((values.len() as u64).to_le_bytes());
            for value in values {
                match value {
                    SqlValue::Missing => field(&mut hash, 3, &[]),
                    SqlValue::Null => field(&mut hash, 4, &[]),
                    SqlValue::Integer(value) => field(&mut hash, 5, value.as_bytes()),
                    SqlValue::Real(value) => field(&mut hash, 6, &value.to_bits().to_le_bytes()),
                    SqlValue::Text(value) => field(&mut hash, 7, value.as_bytes()),
                    SqlValue::TextBytes(value) => field(&mut hash, 7, value),
                    SqlValue::Blob(value) => field(&mut hash, 8, value),
                }
            }
        }
        hash.finalize().into()
    }
}
