-- 复制元数据仅在宿主显式启用后初始化；不作为跨设备用户事实复制。
CREATE TABLE IF NOT EXISTS replica_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  source_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  profile_hash TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  next_sequence INTEGER NOT NULL CHECK(next_sequence>=0),
  lamport INTEGER NOT NULL CHECK(lamport>=0),
  revision INTEGER NOT NULL CHECK(revision>=0),
  checkpoint BLOB NOT NULL,
  materialized BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS replica_events (
  id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence>0),
  lamport INTEGER NOT NULL CHECK(lamport>0),
  payload BLOB NOT NULL,
  equivocated INTEGER NOT NULL DEFAULT 0 CHECK(equivocated IN (0,1)),
  UNIQUE(actor,sequence)
);
CREATE TABLE IF NOT EXISTS replica_inbox (
  encoding_id TEXT PRIMARY KEY NOT NULL,
  payload BLOB NOT NULL,
  event_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('received','known','incompatible','invalid')),
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_replica_inbox_event ON replica_inbox(event_id);
CREATE TABLE IF NOT EXISTS replica_outbox (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES replica_events(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS replica_applications (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES replica_events(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('applied','waiting','conflict')),
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replica_applications_status ON replica_applications(status,event_id);
CREATE TABLE IF NOT EXISTS replica_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  baseline BLOB,
  materialized BLOB,
  baseline_order INTEGER
);
CREATE TABLE IF NOT EXISTS replica_identity (
  row_key BLOB PRIMARY KEY NOT NULL,
  id INTEGER NOT NULL UNIQUE REFERENCES replica_rows(id) ON DELETE RESTRICT,
  table_name TEXT NOT NULL,
  local_key BLOB,
  UNIQUE(table_name,local_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_replica_rows_baseline_order
  ON replica_rows(baseline_order) WHERE baseline_order IS NOT NULL;
CREATE TABLE IF NOT EXISTS replica_reference_basis (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  material BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS replica_row_origins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_hash TEXT NOT NULL CHECK(length(profile_hash)=64),
  event_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  clock TEXT NOT NULL,
  sequence TEXT NOT NULL,
  UNIQUE(profile_hash,event_id,actor,clock,sequence)
);
CREATE INDEX IF NOT EXISTS idx_replica_inbox_status_event ON replica_inbox(status,event_id);
CREATE INDEX IF NOT EXISTS idx_replica_inbox_rejected ON replica_inbox(status)
  WHERE status='invalid' OR status='incompatible';
CREATE INDEX IF NOT EXISTS idx_replica_events_order ON replica_events(lamport,actor,sequence);
CREATE INDEX IF NOT EXISTS idx_replica_events_equivocated ON replica_events(id) WHERE equivocated=1;

CREATE TABLE IF NOT EXISTS replica_publications (
  id TEXT PRIMARY KEY NOT NULL,
  manifest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS replica_publication_members (
  event_id TEXT PRIMARY KEY NOT NULL,
  publication_id TEXT NOT NULL REFERENCES replica_publications(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_replica_publication_members_group
  ON replica_publication_members(publication_id,event_id);

CREATE TABLE IF NOT EXISTS replica_publication_pending (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES replica_events(id) ON DELETE RESTRICT,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS replica_publication_links (
  event_id TEXT NOT NULL REFERENCES replica_publication_pending(event_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('scope','dependency')),
  link_key TEXT NOT NULL,
  PRIMARY KEY(event_id,kind,link_key)
);
CREATE INDEX IF NOT EXISTS idx_replica_publication_links_target
  ON replica_publication_links(kind,link_key,event_id);

CREATE TABLE IF NOT EXISTS replica_publication_disputes (
  manifest TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_install_context (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  active INTEGER NOT NULL DEFAULT 0 CHECK(active IN(0,1))
);
INSERT OR IGNORE INTO replica_install_context(id,active) VALUES('main',0);

-- 原生事务先耐久捕获，锁外转换前始终是本机原材料，不作为网络事件发布。
CREATE TABLE IF NOT EXISTS replica_capture_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  configuration TEXT NOT NULL CHECK(json_valid(configuration)),
  schema_cookie INTEGER NOT NULL CHECK(schema_cookie>=0)
);
CREATE TABLE IF NOT EXISTS replica_capture_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL UNIQUE,
  configuration TEXT NOT NULL CHECK(json_valid(configuration)),
  byte_length INTEGER NOT NULL CHECK(byte_length>=0),
  part_count INTEGER NOT NULL CHECK(part_count>=0),
  payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64)
);
CREATE TABLE IF NOT EXISTS replica_capture_parts (
  batch_id INTEGER NOT NULL REFERENCES replica_capture_batches(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK(part>=0),
  bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 524288),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  PRIMARY KEY(batch_id,part)
);

CREATE TABLE IF NOT EXISTS replica_schema_versions (
  profile_hash TEXT PRIMARY KEY NOT NULL CHECK(length(profile_hash)=64),
  protocol_epoch INTEGER NOT NULL CHECK(protocol_epoch>0),
  schema_revision INTEGER NOT NULL CHECK(schema_revision>0),
  material BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replica_unknown_state (
  table_name TEXT NOT NULL,
  global_key TEXT NOT NULL,
  birth TEXT NOT NULL,
  field_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES replica_events(id) ON DELETE RESTRICT,
  profile_hash TEXT NOT NULL REFERENCES replica_schema_versions(profile_hash) ON DELETE RESTRICT,
  payload BLOB NOT NULL,
  PRIMARY KEY(table_name,global_key,birth,field_id,event_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_replica_unknown_state_event ON replica_unknown_state(event_id);

CREATE TABLE IF NOT EXISTS replica_reference_index (
  owner_key TEXT NOT NULL,
  target_key TEXT NOT NULL,
  PRIMARY KEY(owner_key,target_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_replica_reference_index_target ON replica_reference_index(target_key,owner_key);
CREATE TABLE IF NOT EXISTS replica_reference_index_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  profile_hash TEXT NOT NULL,
  forward_schema INTEGER NOT NULL CHECK(forward_schema IN(0,1))
);
CREATE TABLE IF NOT EXISTS replica_reference_targets (
  target_table TEXT PRIMARY KEY NOT NULL,
  profile_hash TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS replica_peer_records (
  digest TEXT PRIMARY KEY NOT NULL CHECK(length(digest)=64),
  payload BLOB NOT NULL,
  status TEXT NOT NULL CHECK(status IN('known','invalid')),
  actor_id TEXT,
  issuer_id TEXT,
  sequence INTEGER,
  kind TEXT,
  published INTEGER NOT NULL DEFAULT 0 CHECK(published IN(0,1)),
  CHECK(status='invalid' OR (actor_id IS NOT NULL AND issuer_id IS NOT NULL AND sequence>0 AND kind IN('watermark','retirement')))
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_replica_peer_records_issuer ON replica_peer_records(issuer_id,sequence) WHERE status='known';
CREATE INDEX IF NOT EXISTS idx_replica_peer_confirmed ON replica_peer_records(
  issuer_id,
  CASE WHEN json_valid(CAST(payload AS TEXT)) THEN
    CASE WHEN json_extract(CAST(payload AS TEXT),'$.settled')=1 THEN
      COALESCE(CAST(json_extract(CAST(payload AS TEXT),'$.applied.'||json_quote(issuer_id)) AS TEXT),'0')
    END
  END
) WHERE kind='watermark' AND status='known' AND published=1;
CREATE TABLE IF NOT EXISTS replica_peer_counter (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  sequence INTEGER NOT NULL CHECK(sequence>=0)
);

CREATE TABLE IF NOT EXISTS replica_resource_cache (
  blob_id TEXT PRIMARY KEY NOT NULL CHECK(length(blob_id)=64),
  last_access INTEGER NOT NULL CHECK(last_access>=0),
  evicted INTEGER NOT NULL DEFAULT 0 CHECK(evicted IN(0,1))
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS replica_rollup_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  manifest_hash TEXT NOT NULL CHECK(length(manifest_hash)=64),
  manifest BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_rollup_frames (
  manifest_hash BLOB NOT NULL CHECK(length(manifest_hash)=32),
  encoding_hash BLOB NOT NULL CHECK(length(encoding_hash)=32),
  PRIMARY KEY(manifest_hash,encoding_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS replica_resource_gc_fences (
  plan_hash BLOB PRIMARY KEY NOT NULL CHECK(length(plan_hash)=32),
  plan BLOB NOT NULL CHECK(length(plan) BETWEEN 1 AND 1048576)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS replica_resource_gc_releases (
  plan_hash BLOB PRIMARY KEY NOT NULL CHECK(length(plan_hash)=32)
    REFERENCES replica_resource_gc_fences(plan_hash) ON DELETE RESTRICT,
  phase TEXT NOT NULL CHECK(phase IN('observed','released'))
) WITHOUT ROWID;

-- 字段原件按内容寻址，保留根、分片目录和原字节，供旧事件及未知状态重放。
CREATE TABLE IF NOT EXISTS replica_field_objects (
  kind TEXT NOT NULL CHECK(kind IN ('roots','pages','chunks')),
  hash BLOB NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
  bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND 1048576),
  PRIMARY KEY(kind,hash)
) WITHOUT ROWID;

-- 本机事件与收件原包共享的不可变分片，摘要针对解压后的原字节。
CREATE TABLE IF NOT EXISTS replica_payload_chunks (
  hash BLOB PRIMARY KEY NOT NULL CHECK(typeof(hash)='blob' AND length(hash)=32),
  bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes) BETWEEN 2 AND 65537)
) WITHOUT ROWID;
