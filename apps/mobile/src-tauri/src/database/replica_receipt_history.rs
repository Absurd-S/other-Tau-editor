//! 本机核验检查点。只接续已经签发的核验材料，恢复后仍须用当前主库的完整页摘要核对终点。
use super::{hex, load, save, Receipt, LIMIT};
use ring::digest::{self, SHA256};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

const SLOTS: u64 = 3;
const DOMAIN: &str = "tau-receipt-step-1";
static HEAD: Mutex<Option<(PathBuf, u64)>> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    position: u64,
    parent: String,
    digest: String,
    prefix: usize,
    suffix: usize,
    insert: String,
}

fn base(path: &Path, position: u64) -> PathBuf {
    path.with_extension(format!("checkpoint-{}", position % SLOTS))
}
fn link(path: &Path, position: u64) -> PathBuf {
    path.with_extension(format!("advance-{}", position % SLOTS))
}

pub(super) fn exists(path: &Path) -> bool {
    (0..SLOTS).any(|slot| base(path, slot).is_file())
}

fn identifier(receipt: &Receipt) -> String {
    let mut hash = digest::Context::new(&SHA256);
    hash.update(DOMAIN.as_bytes());
    hash.update(receipt.context.as_bytes());
    hash.update(receipt.digest.as_bytes());
    hash.update(receipt.material.as_bytes());
    hex(hash.finish())
}

impl Step {
    fn between(position: u64, previous: &Receipt, next: &Receipt) -> Self {
        let old = &previous.material;
        let new = &next.material;
        let prefix = old
            .chars()
            .zip(new.chars())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf8())
            .sum::<usize>();
        let suffix = old[prefix..]
            .chars()
            .rev()
            .zip(new[prefix..].chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf8())
            .sum::<usize>();
        Self {
            position,
            parent: identifier(previous),
            digest: next.digest.clone(),
            prefix,
            suffix,
            insert: new[prefix..new.len() - suffix].into(),
        }
    }

    fn apply(&self, previous: &Receipt) -> Option<Receipt> {
        let old = &previous.material;
        let end = old.len().checked_sub(self.suffix)?;
        if self.prefix > end
            || self.prefix + self.suffix + self.insert.len() > LIMIT
            || self.digest.len() != 64
            || self.parent != identifier(previous)
        {
            return None;
        }
        let mut material = old.get(..self.prefix)?.to_owned();
        material.push_str(&self.insert);
        material.push_str(old.get(end..)?);
        Some(Receipt {
            context: previous.context.clone(),
            digest: self.digest.clone(),
            material,
        })
    }
}

fn steps(path: &Path) -> Vec<Step> {
    let mut steps = Vec::new();
    for slot in 0..SLOTS {
        let Some(record) = load(&link(path, slot)) else {
            continue;
        };
        if record.context != DOMAIN
            || record.digest != hex(digest::digest(&SHA256, record.material.as_bytes()))
        {
            continue;
        }
        let Ok(step) = serde_json::from_str::<Step>(&record.material) else {
            continue;
        };
        if step.position % SLOTS == slot {
            steps.push(step);
        }
    }
    steps.sort_unstable_by_key(|s| s.position);
    steps
}

// 两个文件分开放置，丢失一个检查点时仍能从更早的起点重建后续证明。原回执最后替换。
pub(super) fn advance(path: &Path, next: &Receipt) -> Option<()> {
    let previous = load(path).filter(|prior| prior.context == next.context);
    if previous
        .as_ref()
        .is_some_and(|prior| prior.digest == next.digest)
    {
        return None;
    }
    let mut head = HEAD.lock().ok()?;
    let position = match head.as_ref() {
        Some((name, position)) if name == path => position.checked_add(1)?,
        _ => steps(path)
            .last()
            .map_or(Some(0), |s| s.position.checked_add(1))?,
    };
    let Some(previous) = previous else {
        // 主回执丢失或核验上下文变化时，旧环境的检查点不能替代新的独立起点。
        save(&base(path, position), next).ok()?;
        let _ = std::fs::remove_file(link(path, position));
        *head = Some((path.to_owned(), position));
        return Some(());
    };
    let step = Step::between(position, &previous, next);
    let material = serde_json::to_string(&step).ok()?;
    if material.len() > LIMIT {
        return None;
    }
    let record = Receipt {
        context: DOMAIN.into(),
        digest: hex(digest::digest(&SHA256, material.as_bytes())),
        material,
    };
    save(&base(path, position), &previous).ok()?;
    save(&link(path, position), &record).ok()?;
    *head = Some((path.to_owned(), position));
    Some(())
}

pub(super) fn candidates(path: &Path, context: &str) -> Vec<(Receipt, usize)> {
    let steps = steps(path);
    let mut result = Vec::new();
    let primary = load(path);
    let mut offer = |receipt: Receipt, count| {
        if receipt.context == context
            && Some(&receipt) != primary.as_ref()
            && !result
                .iter()
                .any(|(other, _): &(Receipt, usize)| other == &receipt)
        {
            result.push((receipt, count));
        }
    };
    for (i, first) in steps.iter().enumerate().rev() {
        let Some(mut receipt) = load(&base(path, first.position)) else {
            continue;
        };
        if receipt.context != context {
            continue;
        }
        let mut count = 0;
        for step in &steps[i..] {
            if first.position.checked_add(count as u64) != Some(step.position) {
                break;
            }
            let Some(next) = step.apply(&receipt) else {
                break;
            };
            receipt = next;
            count += 1;
        }
        offer(receipt, count);
    }
    // 首次签发或写入接续材料前退出时，独立检查点本身也可能恰好匹配当前映像。
    for slot in 0..SLOTS {
        if steps.iter().any(|step| step.position % SLOTS == slot) {
            continue;
        }
        if let Some(receipt) = load(&base(path, slot)) {
            offer(receipt, 0);
        }
    }
    result
}
