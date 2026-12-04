use super::{file_hash, FileFingerprint, Journal, Store};
use crate::{chunked_sync::hash, library_resources, replica_resource_files as files};
use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};

fn witness(path: &Path) -> Result<Option<FileFingerprint>, String> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !info.file_type().is_symlink() => {
            FileFingerprint::of(&info).map(Some)
        }
        Ok(_) => Err("会话归档来源不是普通文件，原材料保留".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

struct Material {
    blob: String,
    digest: String,
    path: PathBuf,
    witness: FileFingerprint,
}
impl Material {
    fn check(&self) -> Result<(), String> {
        if FileFingerprint::of(&fs::symlink_metadata(&self.path).map_err(|e| e.to_string())?)?
            != self.witness
        {
            return Err("会话归档期间原文件已变化，未确认日志保留".into());
        }
        Ok(())
    }
}
fn material(
    db: &Connection,
    scope: &library_resources::ResourceScope,
    source: &str,
    directory: &Path,
    path: &Path,
    known: Option<&str>,
) -> Result<Option<Material>, String> {
    let check = || {
        if library_resources::scope(db, scope)? != source {
            return Err("会话归档来源已变化，未确认日志保留".into());
        }
        Ok(())
    };
    let actual = match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !info.file_type().is_symlink() => path.to_path_buf(),
        Ok(_) => return Err("会话归档来源不是普通文件，原材料保留".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let Some(id) = known else { return Ok(None) };
            let manifest = library_resources::read_manifest(db, &format!("tau-resource:{id}"))?
                .ok_or("会话归档资源清单缺失，未确认日志保留")?;
            if !files::verify(directory, &manifest, &check)? {
                return Err("会话归档原件缺失，未确认日志保留".into());
            }
            files::file_path(directory, &manifest)
        }
        Err(error) => return Err(error.to_string()),
    };
    let witness = FileFingerprint::of(&fs::symlink_metadata(&actual).map_err(|e| e.to_string())?)?;
    let digest = file_hash(&actual)?;
    let manifest = files::import(directory, &actual, &check)?;
    if known.is_some_and(|id| id != manifest.root_hash) {
        return Err("会话原件与既有归档不一致，未确认日志保留".into());
    }
    let value = Material {
        blob: manifest.root_hash.clone(),
        digest,
        path: actual,
        witness,
    };
    value.check()?;
    library_resources::remember_checked(
        db,
        scope,
        source,
        &manifest,
        &files::file_path(directory, &manifest),
        true,
        |_| value.check(),
    )?;
    Ok(Some(value))
}

pub(super) fn prepare(store: &Store) -> Result<(), String> {
    let mut db = store.connection()?;
    let identified: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM library_identity WHERE id=1)",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !identified {
        crate::database::replica_registration::assert_legacy_sync(&store.root, &store.database)
            .map_err(|error| {
                if error.starts_with("REPLICA_BRANCH_RECOVERY_REQUIRED") {
                    "RESOURCE_MIGRATION_REQUIRED: 会话归档缺少已接管的原来源，原资料与队列保留"
                        .into()
                } else {
                    error
                }
            })?;
        crate::database::ensure_resource_source(&mut db)?;
    }
    let scope = library_resources::ResourceScope {
        expected_database_name: store.database.clone(),
        expected_generation: crate::database::history_generation(&db)?,
        expected_source_id: None,
    };
    library_resources::scope(&db, &scope)?;
    if !crate::database::capture::replica_writes_allowed(
        &db,
        &[
            "resource_blobs",
            "resource_local_files",
            "chat_session_file_archives",
        ],
    )? {
        return Err("会话文件归档尚未接管原捕获，原日志和文件保留".into());
    }
    Ok(())
}

pub(super) fn archive(
    store: &Store,
    path: &Path,
    journal: &Journal,
    raw: &[u8],
) -> Result<(), String> {
    let row = journal
        .row
        .as_ref()
        .or(journal.previous_row.as_ref())
        .ok_or("会话日志缺少原目录，原材料保留")?;
    if row["id"] != journal.session_id
        || row["sessionFile"] != journal.file_name
        || !super::is_app_session(row)
        || (row["scope"] != "main-chat" && row["domainRef"].as_str().is_none_or(str::is_empty))
        || journal.after_hash.is_none()
        || [&journal.expected_hash, &journal.after_hash]
            .into_iter()
            .flatten()
            .any(|value| {
                value.len() != 64
                    || !value
                        .bytes()
                        .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
            })
    {
        return Err("会话日志身份或摘要不完整，原材料保留".into());
    }
    prepare(store)?;
    let db = store.connection()?;
    let scope = library_resources::ResourceScope {
        expected_database_name: store.database.clone(),
        expected_generation: crate::database::history_generation(&db)?,
        expected_source_id: None,
    };
    let source = library_resources::scope(&db, &scope)?;
    if !crate::database::capture::replica_writes_allowed(
        &db,
        &[
            "resource_blobs",
            "resource_local_files",
            "chat_session_file_archives",
        ],
    )? {
        return Err("会话文件归档尚未接管原捕获，未确认日志保留".into());
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("会话日志文件名损坏")?;
    if !crate::chunked_sync::valid_name(name) || !name.ends_with(".json") {
        return Err("会话日志文件名损坏".into());
    }
    let id = hash(
        format!(
            "file-journal\0{}\0{name}\0{}",
            journal.session_id,
            hash(raw)
        )
        .as_bytes(),
    );
    type Known = (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let known: Option<Known> = db.query_row("SELECT metadata_blob_id,file_blob_id,staged_blob_id,backup_blob_id,backup_metadata_blob_id FROM chat_session_file_archives WHERE id=?1", [&id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))).optional().map_err(|e|e.to_string())?;
    let directory = library_resources::directory(&store.root, &source);
    let paths = [
        path.to_path_buf(),
        store.directory()?.join(&journal.file_name),
        store.journal_dir().join(&journal.staged_name),
        store
            .root
            .join("backup/ai-sessions")
            .join(format!("{}-{}", journal.staged_name, journal.file_name)),
    ];
    let mut paths = paths.to_vec();
    paths.push(paths[3].with_file_name(format!(
        "{}.metadata.json",
        paths[3].file_name().unwrap().to_string_lossy()
    )));
    let witnesses = paths
        .iter()
        .map(|path| witness(path))
        .collect::<Result<Vec<_>, _>>()?;
    let metadata = material(
        &db,
        &scope,
        &source,
        &directory,
        path,
        known.as_ref().map(|v| v.0.as_str()),
    )?
    .ok_or("会话原日志缺失")?;
    if metadata.digest != hash(raw) {
        return Err("会话日志读取期间变化，原日志保留".into());
    }
    let file = material(
        &db,
        &scope,
        &source,
        &directory,
        &paths[1],
        known.as_ref().and_then(|v| v.1.as_deref()),
    )?;
    let staged = material(
        &db,
        &scope,
        &source,
        &directory,
        &paths[2],
        known.as_ref().and_then(|v| v.2.as_deref()),
    )?;
    let backup = material(
        &db,
        &scope,
        &source,
        &directory,
        &paths[3],
        known.as_ref().and_then(|v| v.3.as_deref()),
    )?;
    let backup_metadata = material(
        &db,
        &scope,
        &source,
        &directory,
        &paths[4],
        known.as_ref().and_then(|v| v.4.as_deref()),
    )?;
    let matches = |value: &Option<Material>, expected: &Option<String>| {
        value
            .as_ref()
            .is_some_and(|v| Some(&v.digest) == expected.as_ref())
    };
    if journal.row.is_some()
        && !matches(&file, &journal.after_hash)
        && !matches(&staged, &journal.after_hash)
    {
        return Err("未确认会话的完整新原件缺失，原日志保留".into());
    }
    if journal.row.is_none()
        && !matches(&file, &journal.expected_hash)
        && !matches(&backup, &journal.expected_hash)
    {
        return Err("待删除会话的原件缺失，原日志保留".into());
    }
    if staged
        .as_ref()
        .is_some_and(|v| Some(&v.digest) != journal.after_hash.as_ref())
    {
        return Err("会话暂存原件与日志不符，原材料保留".into());
    }
    if file.as_ref().is_some_and(|v| {
        Some(&v.digest) != journal.expected_hash.as_ref()
            && Some(&v.digest) != journal.after_hash.as_ref()
    }) {
        return Err("会话当前原件与日志不符，原材料保留".into());
    }
    if backup
        .as_ref()
        .is_some_and(|v| Some(&v.digest) != journal.expected_hash.as_ref())
    {
        return Err("会话备份原件与日志不符，原材料保留".into());
    }
    let check = || {
        if library_resources::scope(&db, &scope)? != source {
            return Err("会话归档来源已变化".into());
        }
        metadata.check()?;
        for (path, before) in paths.iter().zip(&witnesses) {
            if witness(path)? != *before {
                return Err("会话归档期间原文件集合已变化，未确认日志保留".into());
            }
        }
        for value in [&file, &staged, &backup, &backup_metadata]
            .into_iter()
            .flatten()
        {
            value.check()?;
        }
        Ok(())
    };
    let tx = crate::database::capture::transaction(&db).map_err(|e| e.to_string())?;
    check()?;
    tx.execute("INSERT OR IGNORE INTO chat_session_file_archives(id,source_session,source_name,kind,metadata_blob_id,file_blob_id,staged_blob_id,backup_blob_id,backup_metadata_blob_id)VALUES(?1,?2,?3,'file-journal',?4,?5,?6,?7,?8)",params![id,journal.session_id,name,metadata.blob,file.as_ref().map(|v|&v.blob),staged.as_ref().map(|v|&v.blob),backup.as_ref().map(|v|&v.blob),backup_metadata.as_ref().map(|v|&v.blob)]).map_err(|e|e.to_string())?;
    let saved: Known = tx.query_row("SELECT metadata_blob_id,file_blob_id,staged_blob_id,backup_blob_id,backup_metadata_blob_id FROM chat_session_file_archives WHERE id=?1",[&id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(|e|e.to_string())?;
    if saved
        != (
            metadata.blob.clone(),
            file.as_ref().map(|v| v.blob.clone()),
            staged.as_ref().map(|v| v.blob.clone()),
            backup.as_ref().map(|v| v.blob.clone()),
            backup_metadata.as_ref().map(|v| v.blob.clone()),
        )
    {
        return Err("会话归档存在矛盾，未确认日志保留".into());
    }
    tx.commit().map_err(|e| e.to_string())?;
    check()
}
