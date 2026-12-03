use rusqlite::{ffi, Connection, ErrorCode, OpenFlags};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::path::Path;

pub(crate) struct CandidateLock {
    connection: Connection,
}

pub(crate) struct CandidateOwnership {
    name: CandidateLock,
    identity: CandidateLock,
}

impl CandidateOwnership {
    pub(crate) fn verify(&self) -> Result<(), String> {
        self.name.verify()?;
        self.identity.verify()
    }
}

pub(crate) fn acquire_candidate(
    root: &Path,
    request: &super::replica_library::ReplicaLibraryRequest,
) -> Result<CandidateOwnership, String> {
    super::replica_library::candidate_path(root, request)?;
    let name = acquire(root, &request.name)?;
    let identity = acquire_key(root, &format!("id:{}", request.id))?;
    Ok(CandidateOwnership { name, identity })
}

impl CandidateLock {
    pub(crate) fn verify(&self) -> Result<(), String> {
        let mut moved = 0i32;
        let status = unsafe {
            ffi::sqlite3_file_control(
                self.connection.handle(),
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_HAS_MOVED,
                (&mut moved as *mut i32).cast(),
            )
        };
        if self.connection.is_autocommit() || status != ffi::SQLITE_OK || moved != 0 {
            return Err("REPLICA_CANDIDATE_CLOSED: 候选排他凭据已失效".into());
        }
        Ok(())
    }
}

/// 锁库只承载OS租约，主库保持独立；进程崩溃由SQLite释放锁，不清理用户队列。
pub(crate) fn acquire(root: &Path, name: &str) -> Result<CandidateLock, String> {
    let name = crate::setting::normalize_database_name(name)?;
    acquire_key(root, &format!("name:{name}"))
}

fn acquire_key(root: &Path, key: &str) -> Result<CandidateLock, String> {
    let directory = root.join("replica-candidate-locks");
    super::replica_library::directory(&directory)?;
    super::replica_library::sync_directory(root)?;
    let filename = directory.join(format!("{:x}.sqlite", Sha256::digest(key.as_bytes())));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&filename) {
        Ok(file) => {
            file.sync_all().map_err(|e| e.to_string())?;
            super::replica_library::sync_directory(&directory)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    if !fs::symlink_metadata(&filename)
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("REPLICA_CANDIDATE_INVALID: 候选锁库不能是目录或链接".into());
    }
    let connection = Connection::open_with_flags(&filename, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| e.to_string())?;
    connection
        .busy_timeout(std::time::Duration::ZERO)
        .map_err(|e| e.to_string())?;
    connection
        .execute_batch("BEGIN IMMEDIATE")
        .map_err(|error| match error {
            rusqlite::Error::SqliteFailure(ref code, _)
                if matches!(
                    code.code,
                    ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
                ) =>
            {
                "REPLICA_CANDIDATE_BUSY: 原候选仍由另一操作持有".into()
            }
            _ => error.to_string(),
        })?;
    let lease = CandidateLock { connection };
    lease.verify()?;
    Ok(lease)
}
