use std::collections::HashMap;
use std::future::Future;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::WebviewWindow;
use tokio::sync::watch;

const STOPPED: &str = "协作资源任务已暂停";
type Limit = (u64, Option<u64>);
static ACTIVE: LazyLock<Mutex<HashMap<String, watch::Sender<Limit>>>> =
    LazyLock::new(Default::default);

#[tauri::command]
pub fn collab_transfer(
    window: WebviewWindow,
    id: Option<String>,
    revision: u64,
    until: Option<u64>,
    close: bool,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if let Some(id) = id {
        let mut active = ACTIVE.lock().map_err(|_| STOPPED)?;
        if close {
            active.remove(&id);
        } else if let Some(sender) = active.get(&id) {
            sender.send_if_modified(|current| {
                if revision <= current.0 {
                    return false;
                }
                *current = (revision, until);
                true
            });
        }
        return Ok(id);
    }
    start_batch(revision, until)
}

pub(crate) fn start_batch(revision: u64, until: Option<u64>) -> Result<String, String> {
    use crate::plugin_fetch::work::{register, Task};
    register(Some(&Task::Upload), || {
        let mut active = ACTIVE.lock().map_err(|_| STOPPED)?;
        let id = uuid::Uuid::new_v4().to_string();
        active.insert(id.clone(), watch::channel((revision, until)).0);
        Ok(id)
    })
}

pub fn close_all() {
    if let Ok(mut active) = ACTIVE.lock() {
        active.clear();
    }
}

pub struct Transfer(watch::Receiver<Limit>);

impl Transfer {
    pub fn open(id: &str) -> Result<Self, String> {
        let active = ACTIVE.lock().map_err(|_| STOPPED)?;
        Ok(Self(active.get(id).ok_or(STOPPED)?.subscribe()))
    }

    fn remaining(&self) -> Result<Option<Duration>, String> {
        self.0.has_changed().map_err(|_| STOPPED)?;
        let Some(end) = self.0.borrow().1 else {
            return Ok(None);
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| STOPPED)?;
        let left = Duration::from_millis(end).saturating_sub(now);
        if left.is_zero() {
            return Err(STOPPED.into());
        }
        Ok(Some(left))
    }

    pub fn check(&self) -> Result<(), String> {
        self.remaining().map(|_| ())
    }

    // 同一批次跨越切后台和快速返回，更新期限不重启在途请求。
    pub async fn run<T>(&self, work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        let mut changes = self.0.clone();
        tokio::pin!(work);
        loop {
            changes.borrow_and_update();
            let remaining = self.remaining()?;
            tokio::select! {
                biased;
                changed = changes.changed() => changed.map_err(|_| STOPPED)?,
                _ = async { if let Some(left) = remaining { tokio::time::sleep(left).await; } else { std::future::pending::<()>().await; } } => {},
                result = &mut work => return result,
            }
        }
    }
}

#[cfg(test)]
pub(super) fn unrestricted() -> (watch::Sender<Limit>, Transfer) {
    let (tx, rx) = watch::channel((0, None));
    (tx, Transfer(rx))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn expired_or_revoked_batch_cannot_start_the_next_file() {
        for revoke in [false, true] {
            let (tx, transfer) = unrestricted();
            let (first, started) = tokio::sync::oneshot::channel();
            let (finish, response) = tokio::sync::oneshot::channel();
            let mut sent = 0;
            let work = transfer.run(async {
                sent += 1;
                first.send(()).unwrap();
                response.await.unwrap();
                transfer.check()?;
                sent += 1;
                Ok(())
            });
            let control = async {
                started.await.unwrap();
                if revoke {
                    drop(tx);
                } else {
                    tx.send_replace((1, Some(0)));
                }
                let _ = finish.send(());
            };
            let (result, ()) = tokio::join!(work, control);
            assert!(result.is_err());
            assert_eq!(sent, 1);
        }
    }
}
