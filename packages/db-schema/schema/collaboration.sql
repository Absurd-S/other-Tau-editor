-- 本机协作文档、视图、草稿与白板提交记录，不进入主库同步。
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, state BLOB NOT NULL, state_hash TEXT);
      CREATE TABLE IF NOT EXISTS updates (id INTEGER PRIMARY KEY, document_id TEXT NOT NULL, state BLOB NOT NULL, hash TEXT);
      CREATE INDEX IF NOT EXISTS updates_document ON updates(document_id);
      CREATE TABLE IF NOT EXISTS resources (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS node_views (
        workspace_id TEXT NOT NULL, document_id TEXT NOT NULL, node_id TEXT NOT NULL, owner TEXT NOT NULL,
        value TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(workspace_id,document_id,node_id,owner)
      );
      CREATE TABLE IF NOT EXISTS entity_holds (
        workspace_id TEXT NOT NULL, holder TEXT NOT NULL, reason TEXT NOT NULL,
        source_id TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL,
        PRIMARY KEY(workspace_id,holder,source_id,entity_kind,entity_id)
      );
      CREATE INDEX IF NOT EXISTS entity_holds_target ON entity_holds(workspace_id,source_id,entity_kind,entity_id);
      CREATE TABLE IF NOT EXISTS migrations (operation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, document_id TEXT NOT NULL, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS migrations_document ON migrations(document_id);
      CREATE INDEX IF NOT EXISTS migrations_pending ON migrations(workspace_id,document_id) WHERE json_extract(record,'$.phase') NOT IN ('PREPARING','COMPLETE','ABORTED','EXPIRED');
      CREATE TABLE IF NOT EXISTS input_drafts (
        workspace_id TEXT NOT NULL, document_id TEXT NOT NULL, baseline_id TEXT NOT NULL, epoch INTEGER NOT NULL,
        view_id TEXT NOT NULL, node_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, revision TEXT NOT NULL,
        sequence INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY(view_id,node_id,field)
      );
      CREATE INDEX IF NOT EXISTS input_drafts_document ON input_drafts(document_id,baseline_id,epoch,applied);
      CREATE TABLE IF NOT EXISTS document_drafts (
        view_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,document_id TEXT NOT NULL,baseline_id TEXT NOT NULL,epoch INTEGER NOT NULL,
        state BLOB NOT NULL,digest TEXT NOT NULL,sequence INTEGER NOT NULL,applied INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS document_drafts_document ON document_drafts(document_id,baseline_id,epoch,applied);
CREATE INDEX IF NOT EXISTS updates_hash ON updates(document_id,hash) WHERE hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS cache_recovery_batches (
  id TEXT PRIMARY KEY NOT NULL,
  document_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL DEFAULT 'document' CHECK(scope_kind IN ('document','workspace')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved'))
);
CREATE INDEX IF NOT EXISTS cache_recovery_document ON cache_recovery_batches(document_id,status);
CREATE TABLE IF NOT EXISTS cache_recovery_members (
  batch_id TEXT NOT NULL REFERENCES cache_recovery_batches(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL,
  record_id TEXT NOT NULL REFERENCES recovery_records(id) ON DELETE RESTRICT,
  PRIMARY KEY(batch_id,position),
  UNIQUE(batch_id,record_id)
);
CREATE TABLE IF NOT EXISTS cache_recovery_adoptions (
  id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES cache_recovery_batches(id) ON DELETE RESTRICT,
  cache_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  baseline_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  state BLOB NOT NULL,
  state_hash TEXT NOT NULL,
  paths TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cache_recovery_adoption_source
  ON cache_recovery_adoptions(source_key,baseline_id,epoch,id);
CREATE TABLE IF NOT EXISTS cache_recovery_adoption_materials (
  adoption_id TEXT NOT NULL REFERENCES cache_recovery_adoptions(id) ON DELETE RESTRICT,
  record_id TEXT NOT NULL REFERENCES recovery_records(id) ON DELETE RESTRICT,
  PRIMARY KEY(adoption_id,record_id)
);
CREATE TABLE IF NOT EXISTS cache_recovery_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  document_id TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES cache_recovery_batches(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS cache_recovery_sources (
  record_id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  library_source_id TEXT,
  document_id TEXT,
  created_at INTEGER,
  FOREIGN KEY(batch_id,record_id) REFERENCES cache_recovery_members(batch_id,record_id) ON DELETE RESTRICT,
  CHECK ((library_source_id IS NULL AND document_id IS NULL AND created_at IS NULL)
    OR (library_source_id IS NOT NULL AND document_id IS NOT NULL AND created_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cache_recovery_sources_library ON cache_recovery_sources(library_source_id,record_id);
