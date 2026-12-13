// 仅对已结束规划的独占副本执行 SQLite session 差分。主库安装仍经过变化流逐行核验及原 CAS。
use super::{digest, io, Material, Purpose, DAMAGED, FULL, INVALID, IO};
use rusqlite::{session::Session, Connection, OpenFlags};
use std::io::{self as stdio, Write};
use std::path::Path;

struct Output<'a> {
    file: &'a mut std::fs::File,
    available: u64,
    failure: Option<String>,
}

impl Write for Output<'_> {
    fn write(&mut self, data: &[u8]) -> stdio::Result<usize> {
        if data.len() as u64 > self.available {
            self.failure = Some(FULL.into());
            return Err(stdio::ErrorKind::StorageFull.into());
        }
        self.file.write_all(data).inspect_err(|error| {
            self.failure = Some(io(stdio::Error::from(error.kind())));
        })?;
        self.available -= data.len() as u64;
        Ok(data.len())
    }

    fn flush(&mut self) -> stdio::Result<()> {
        self.file.flush()
    }
}

pub(super) fn export(
    before: &Path,
    plan: &Path,
    output: &mut Material,
    tables: &[String],
    available: u64,
) -> Result<Vec<u8>, String> {
    if output.purpose != Purpose::Changes || output.sealed || output.size != 0 {
        return Err(INVALID.into());
    }
    let db = Connection::open_with_flags(
        plan,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| DAMAGED)?;
    db.execute_batch("PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA cache_size=-8192")
        .map_err(|_| IO)?;
    db.execute(
        "ATTACH DATABASE ?1 AS original",
        [before.to_str().ok_or(INVALID)?],
    )
    .map_err(|_| DAMAGED)?;
    let mut writer = Output {
        file: &mut output.file,
        available,
        failure: None,
    };
    // 各表独立释放 session 的主键索引，SQLite 流式迭代器按表头依次读取。
    for table in tables {
        let mut session = Session::new(&db).map_err(|_| IO)?;
        session.attach(Some(table.as_str())).map_err(|_| INVALID)?;
        session
            .diff("original", table.as_str())
            .map_err(|_| DAMAGED)?;
        session
            .changeset_strm(&mut writer)
            .map_err(|_| writer.failure.take().unwrap_or_else(|| IO.into()))?;
    }
    output.size = available - writer.available;
    output.file.sync_data().map_err(io)?;
    if output.size == 0 || output.file.metadata().map_err(io)?.len() != output.size {
        return Err(DAMAGED.into());
    }
    let hash = digest(&mut output.file)?;
    output.sealed = true;
    Ok(format!("{}/{hash}", output.size).into_bytes())
}
