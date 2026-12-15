use super::{owns, pin_reader, CaptureScope, OpenRequest, ReleaseRequest, SnapshotPurpose};
use rusqlite::{ffi, Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const STALE: &str = "REPLICA_PAGES_STALE";
const INVALID: &str = "REPLICA_PAGES_INVALID";
const TTL: Duration = Duration::from_secs(120);
static READERS: Mutex<BTreeMap<String, Reader>> = Mutex::new(BTreeMap::new());

thread_local! {
    static OPENING_READER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// sqlite_dbpage 本身支持写入，业务、插件和诊断连接都不能注册这个模块。
pub(crate) unsafe extern "C" fn restrict_dbpage(
    db: *mut ffi::sqlite3,
    _: *mut *mut std::ffi::c_char,
    _: *const ffi::sqlite3_api_routines,
) -> i32 {
    if OPENING_READER.get() && ffi::sqlite3_db_readonly(db, c"main".as_ptr()) == 1 {
        return ffi::SQLITE_OK;
    }
    ffi::sqlite3_create_module_v2(
        db,
        c"sqlite_dbpage".as_ptr(),
        std::ptr::null(),
        std::ptr::null_mut(),
        None,
    )
}

// SQLite 在 C 中按 WAL 头访问这个不透明结构。
#[repr(align(8))]
struct WalPosition(ffi::sqlite3_snapshot);

struct Reader {
    connection: Connection,
    scope: CaptureScope,
    owner: String,
    stamp: String,
    receive: bool,
    last: Instant,
    page_size: usize,
    pages: u32,
    version: i64,
    snapshot: Option<WalPosition>,
}

fn page_error(code: i32) -> String {
    match code {
        ffi::SQLITE_ERROR_SNAPSHOT | ffi::SQLITE_BUSY_SNAPSHOT => STALE.into(),
        _ => {
            crate::logger::warn(format!("[replica:pages] step=read sqliteCode={code}"));
            format!("REPLICA_PAGES_IO:{code}")
        }
    }
}

fn read_error(error: rusqlite::Error) -> String {
    page_error(
        error
            .sqlite_error()
            .map_or(ffi::SQLITE_ERROR, |e| e.extended_code),
    )
}

pub(super) fn version(db: &Connection) -> Result<i64, String> {
    db.pragma_query_value(None, "data_version", |row| row.get(0))
        .map_err(read_error)
}

impl Reader {
    fn read(&mut self, first: u32, count: u32) -> Result<Vec<u8>, String> {
        if first == 0
            || first > self.pages
            || count > self.pages - first + 1
            || u64::from(count) * self.page_size as u64 > 256 * 1024
        {
            return Err(INVALID.into());
        }
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(read_error)?;
        // 只保留 WAL 位置。检查点覆盖历史版本时停止，绝不拼接另一版本的页。
        if let Some(snapshot) = &mut self.snapshot {
            let status = unsafe {
                ffi::sqlite3_snapshot_open(tx.handle(), c"main".as_ptr(), &mut snapshot.0)
            };
            if status != ffi::SQLITE_OK {
                return Err(page_error(status));
            }
        } else {
            tx.query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()))
                .map_err(read_error)?;
            if version(&tx)? != self.version {
                return Err(STALE.into());
            }
        }
        let result = block(&tx, self.page_size, first, count)?;
        self.last = Instant::now();
        Ok(result)
    }
}

pub(super) fn block(
    tx: &Connection,
    page_size: usize,
    first: u32,
    count: u32,
) -> Result<Vec<u8>, String> {
    let mut result = Vec::with_capacity(count as usize * page_size);
    visit_pages(tx, page_size, first, count, |_, page| {
        result.extend_from_slice(page)
    })?;
    Ok(result)
}

// 核验只需要页摘要，直接消费 pager 返回的页，避免每段再分配和复制整块。
pub(super) fn visit_pages(
    tx: &Connection,
    page_size: usize,
    first: u32,
    count: u32,
    mut visit: impl FnMut(u32, &[u8]),
) -> Result<(), String> {
    let mut query = tx
        .prepare_cached("SELECT data FROM sqlite_dbpage('main') WHERE pgno=?1")
        .map_err(read_error)?;
    for index in 0..count {
        let valid = query
            .query_row([first + index], |row| {
                let page = row.get_ref(0)?.as_blob()?;
                if page.len() != page_size {
                    return Ok(false);
                }
                visit(first + index, page);
                Ok(true)
            })
            .map_err(read_error)?;
        if !valid {
            return Err(INVALID.into());
        }
    }
    Ok(())
}

pub(super) fn check_receipt(
    owner: &str,
    scope: &CaptureScope,
    id: &str,
    initial: Option<&str>,
) -> Result<bool, String> {
    let readers = READERS.lock().map_err(|_| STALE)?;
    let reader = readers.get(id).ok_or(STALE)?;
    if initial.is_none() && !reader.receive {
        return Err(INVALID.into());
    }
    if reader.owner != owner
        || !owns(&reader.scope, scope)
        || reader.last.elapsed() >= TTL
        || initial.is_some_and(|expected| expected != reader.stamp)
    {
        return Err(STALE.into());
    }
    Ok(!reader.receive)
}

pub(super) fn open_reader(active: &Connection) -> Result<Connection, String> {
    let path = active.path().ok_or(INVALID)?;
    OPENING_READER.set(true);
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    );
    OPENING_READER.set(false);
    let connection = connection.map_err(|_| INVALID)?;
    connection
        .execute_batch("PRAGMA query_only=ON;PRAGMA cache_size=-2048;PRAGMA busy_timeout=250")
        .map_err(|_| INVALID)?;
    Ok(connection)
}

pub(crate) fn open(
    active: impl std::ops::Deref<Target = crate::database::main_connection::MainConnection>,
    request: &OpenRequest,
    owner: &str,
) -> Result<Value, String> {
    let connection = open_reader(&active)?;
    let (tx, stamp) = pin_reader(&active, &connection, &request.scope)?;
    let page_size: usize = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if !page_size.is_power_of_two() || !(512..=65536).contains(&page_size) {
        return Err(INVALID.into());
    }
    // 连续编辑时，过早的自动检查点会使分页租约反复失效。仅调整当前连接的默认阈值。
    let threshold = (16 * 1024 * 1024 / page_size).min(4096);
    if threshold > 1000
        && matches!(
            active.pragma_query_value(None, "wal_autocheckpoint", |row| row.get::<_, usize>(0)),
            Ok(1000)
        )
    {
        let _ = active.query_row(
            &format!("PRAGMA wal_autocheckpoint={threshold}"),
            [],
            |row| row.get::<_, usize>(0),
        );
    }
    drop(active);
    match request.purpose {
        SnapshotPurpose::Capture => {
            crate::database::capture::verify_configuration(&tx, &request.scope.configuration)?
        }
        SnapshotPurpose::Receive => {
            crate::database::replica_exchange::validate_state(&tx, &request.scope)?
        }
        _ => return Err(INVALID.into()),
    }
    let version = version(&tx)?;
    let pages: u32 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if pages == 0 {
        return Err(INVALID.into());
    }
    // 无 WAL 帧时 SQLite 不提供历史位置，后续每次在同一连接读事务中复核版本。
    let snapshot = unsafe {
        let mut raw = std::ptr::null_mut();
        match ffi::sqlite3_snapshot_get(tx.handle(), c"main".as_ptr(), &mut raw) {
            ffi::SQLITE_OK => {
                let value = *raw;
                ffi::sqlite3_snapshot_free(raw);
                Some(WalPosition(value))
            }
            ffi::SQLITE_ERROR => None,
            _ => return Err(STALE.into()),
        }
    };
    drop(tx);
    let id = uuid::Uuid::new_v4().to_string();
    let mut readers = READERS.lock().map_err(|_| STALE)?;
    readers.retain(|_, r| r.last.elapsed() < TTL);
    if readers.len() >= 4 {
        return Err("REPLICA_SNAPSHOT_CAPACITY".into());
    }
    static REAPER: OnceLock<Result<(), String>> = OnceLock::new();
    REAPER
        .get_or_init(|| {
            std::thread::Builder::new()
                .name("replica-page-expiry".into())
                .spawn(|| loop {
                    std::thread::sleep(TTL / 2);
                    let Ok(mut readers) = READERS.lock() else {
                        break;
                    };
                    readers.retain(|_, r| r.last.elapsed() < TTL);
                })
                .map(|_| ())
                .map_err(|_| STALE.to_owned())
        })
        .clone()?;
    readers.insert(
        id.clone(),
        Reader {
            connection,
            scope: request.scope.clone(),
            owner: owner.to_owned(),
            stamp: stamp.clone(),
            receive: matches!(request.purpose, SnapshotPurpose::Receive),
            page_size,
            pages,
            version,
            snapshot,
            last: Instant::now(),
        },
    );
    Ok(json!({"status":"pages","id":id,"stamp":stamp,"pageSize":page_size,"pages":pages}))
}

pub(crate) fn read(owner: &str, id: &str, first: u32, count: u32) -> Result<Vec<u8>, String> {
    let mut readers = READERS.lock().map_err(|_| STALE)?;
    let reader = readers.get_mut(id).ok_or(STALE)?;
    if reader.owner != owner {
        return Err(INVALID.into());
    }
    if reader.last.elapsed() >= TTL {
        readers.remove(id);
        return Err(STALE.into());
    }
    reader.read(first, count)
}

pub(super) fn initial(input: &super::ReadRequest) -> Result<Option<Vec<u8>>, String> {
    let mut readers = READERS.lock().map_err(|_| STALE)?;
    let Some(reader) = readers.get_mut(&input.id) else {
        return Ok(None);
    };
    if !owns(&reader.scope, &input.scope)
        || input.offset != 0
        || input.length % reader.page_size != 0
        || input.length > 256 * 1024
    {
        return Err(INVALID.into());
    }
    if reader.last.elapsed() >= TTL {
        return Err(STALE.into());
    }
    reader
        .read(1, (input.length / reader.page_size) as u32)
        .map(Some)
}

#[cfg(test)]
pub(super) fn expire(id: &str) {
    READERS.lock().unwrap().get_mut(id).unwrap().last -= TTL;
}

#[cfg(test)]
pub(super) fn active_count() -> usize {
    READERS.lock().unwrap().len()
}

pub(super) fn release(request: &ReleaseRequest) -> Result<(), String> {
    let mut readers = READERS.lock().map_err(|_| STALE)?;
    if let Some(id) = &request.id {
        if readers
            .get(id)
            .is_some_and(|r| !owns(&r.scope, &request.scope))
        {
            return Err(INVALID.into());
        }
        readers.remove(id);
    } else {
        readers.retain(|_, r| !owns(&r.scope, &request.scope));
    }
    Ok(())
}

// 页观察能跨轮复用，只有近期确实取过页的规划才需要后台让行。
pub(crate) fn planning(database: &str, generation: &str) -> bool {
    READERS.try_lock().map_or(true, |readers| {
        readers.values().any(|reader| {
            reader.scope.database == database
                && reader.scope.configuration.generation == generation
                && reader.last.elapsed() < Duration::from_secs(2)
        })
    })
}

pub(crate) fn receiving(database: &str) -> bool {
    READERS.try_lock().map_or(true, |readers| {
        readers.values().any(|reader| {
            reader.scope.database == database && reader.receive && reader.last.elapsed() < TTL
        })
    })
}

pub(crate) fn release_database(database: &str) {
    if let Ok(mut readers) = READERS.lock() {
        readers.retain(|_, r| r.scope.database != database);
    }
}

pub(crate) fn release_window(owner: &str) {
    if let Ok(mut readers) = READERS.lock() {
        readers.retain(|_, r| r.owner != owner);
    }
}

pub(crate) fn respond(
    owner: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{Method, Response};
    let response = Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, OPTIONS")
        .header("Access-Control-Allow-Headers", "x-tau-pages")
        .header("Access-Control-Max-Age", "600")
        .header("Cache-Control", "no-store")
        .header("Content-Type", "application/octet-stream");
    if request.method() == Method::OPTIONS {
        return response.status(204).body(Vec::new()).unwrap();
    }
    let result = (|| -> Result<Vec<u8>, String> {
        if request.method() != Method::GET || owner != "main" {
            return Err(INVALID.into());
        }
        let header = request
            .headers()
            .get("x-tau-pages")
            .ok_or(INVALID)?
            .as_bytes();
        if header.len() > 128 {
            return Err(INVALID.into());
        }
        let (id, first, count): (String, u32, u32) =
            serde_json::from_slice(header).map_err(|_| INVALID)?;
        read(owner, &id, first, count)
    })();
    match result {
        Ok(bytes) => response.status(200).body(bytes).unwrap(),
        Err(error) => {
            let status = match error.as_str() {
                STALE => 409,
                INVALID => 400,
                _ => 500,
            };
            response.status(status).body(error.into_bytes()).unwrap()
        }
    }
}
