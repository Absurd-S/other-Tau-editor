#[cfg(any(target_os = "ios", test))]
use std::fs::TryLockError;
use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// 与扩展的 flock 共用批次内锁；进程退出会自动释放，不留下永久 claimed 标记。
#[derive(Debug)]
pub(super) struct DirectoryLease {
    _file: File,
}

impl DirectoryLease {
    fn open(dir: &Path) -> io::Result<File> {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(".lease"))
    }

    pub(super) fn acquire(dir: &Path) -> io::Result<Self> {
        let file = Self::open(dir)?;
        file.lock_shared()?;
        Ok(Self { _file: file })
    }

    #[cfg(any(target_os = "ios", test))]
    pub(super) fn try_acquire(dir: &Path) -> io::Result<Option<Self>> {
        let file = Self::open(dir)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }
}
