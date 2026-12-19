use super::super::{
    replica_commit,
    replica_snapshot::receipt::{tail, wal},
};
use rusqlite::{functions::FunctionFlags, Connection};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock, Weak};

const MAX_CONNECTIONS: usize = 32;
const MAX_LINKS: usize = 256;
type Links = Mutex<VecDeque<Link>>;
type Registry = Mutex<VecDeque<(String, Weak<Links>)>>;

#[derive(Clone)]
struct Link {
    batch: Option<i64>,
    before: String,
    after: String,
}
#[derive(Clone)]
pub(super) struct Observation {
    spills: Option<i32>,
    before: String,
    links: Arc<Links>,
}
pub(super) struct Confirmation {
    evidence: Option<tail::Pending>,
    update: tail::Update,
    first_write: Option<String>,
    link: Link,
    links: Arc<Links>,
}
fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(VecDeque::new()))
}
fn identity(stamp: &str) -> &str {
    stamp.split(':').next().unwrap_or(stamp)
}

/** 证据只服务仍存活的连接；丢失或超预算后从耐久原件重新规划。 */
pub(super) fn observe(db: &Connection) -> Result<Observation, String> {
    let before = replica_commit::token(db)?;
    let mut registry = registry().lock().map_err(|_| "捕获水位缓存不可用")?;
    registry.retain(|(_, links)| links.strong_count() > 0);
    let key = identity(&before);
    let existing = registry
        .iter()
        .find(|(name, _)| name == key)
        .and_then(|(_, links)| links.upgrade());
    let links = if let Some(links) = existing {
        links
    } else {
        let links = Arc::new(Mutex::new(VecDeque::new()));
        let owned = links.clone();
        db.create_scalar_function(
            "tau_replica_capture_trail",
            0,
            FunctionFlags::SQLITE_UTF8,
            move |_| {
                let _keep_alive = &owned;
                Ok(0_i64)
            },
        )
        .map_err(|e| e.to_string())?;
        if registry.len() == MAX_CONNECTIONS {
            if let Some((_, previous)) = registry.pop_front() {
                if let Some(previous) = previous.upgrade() {
                    if let Ok(mut previous) = previous.lock() {
                        *previous = VecDeque::new();
                    }
                }
            }
        }
        registry.push_back((key.to_owned(), Arc::downgrade(&links)));
        links
    };
    Ok(Observation {
        before,
        links,
        spills: wal::begin(db),
    })
}
impl Observation {
    pub(super) fn prepare(&self, db: &Connection, batch: i64) -> Result<Confirmation, String> {
        Ok(Confirmation {
            evidence: self
                .spills
                .filter(|n| wal::spills(db) == Some(*n))
                .and_then(|_| tail::pin(db, &self.before)),
            update: Default::default(),
            first_write: None,
            link: Link {
                batch: Some(batch),
                before: self.before.clone(),
                after: replica_commit::token(db)?,
            },
            links: self.links.clone(),
        })
    }
    pub(super) fn rolled_back(self, db: &Connection) {
        if !db.is_autocommit() {
            return;
        }
        let Ok(after) = replica_commit::token(db) else {
            return;
        };
        if self.before == after
            || self.before.rsplit_once(':').map(|value| value.0)
                != after.rsplit_once(':').map(|value| value.0)
        {
            return;
        }
        Confirmation {
            evidence: None,
            update: Default::default(),
            first_write: None,
            link: Link {
                batch: None,
                before: self.before,
                after,
            },
            links: self.links,
        }
        .committed(db);
    }
}
impl Confirmation {
    pub(super) fn prepare_commit(&mut self, db: &Connection) -> Option<impl Drop> {
        let evidence = self.evidence.take()?;
        self.first_write = evidence.first_write.clone();
        evidence
            .stage(db, self.link.batch?, self.update.clone())?
            .install(db)
    }
    pub(super) fn committed(self, db: &Connection) {
        if replica_commit::token(db).ok().as_deref() != Some(self.link.after.as_str()) {
            return;
        }
        self.update.confirm(&self.link.before, &self.link.after);
        if let Some(stamp) = self.first_write {
            tail::after_commit(db, &stamp);
        }
        if let Ok(mut links) = self.links.lock() {
            if links.len() == MAX_LINKS {
                links.pop_front();
            }
            links.push_back(self.link);
        }
    }
}
pub(super) fn chain(before: &str, after: &str) -> Option<Vec<i64>> {
    let registry = registry().lock().ok()?;
    let links = registry
        .iter()
        .find(|(name, _)| name == identity(before))?
        .1
        .upgrade()?;
    drop(registry);
    let links = links.lock().ok()?;
    let start = links.iter().position(|link| link.before == before)?;
    let mut expected = before;
    let mut batches = Vec::new();
    for link in links.iter().skip(start) {
        if link.before != expected {
            return None;
        }
        if let Some(batch) = link.batch {
            batches.push(batch);
        }
        if link.after == after {
            return Some(batches);
        }
        expected = &link.after;
    }
    None
}
