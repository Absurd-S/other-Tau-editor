-- 本机插件事件不参与复制；触发器和原业务事务共同提交、回滚。
CREATE TABLE IF NOT EXISTS plugin_event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('created','updated','deleted','reset')),
  owner TEXT,
  subtype TEXT,
  origin TEXT NOT NULL DEFAULT 'app' CHECK(origin IN ('app','sync')),
  plugin_id TEXT
);
CREATE TABLE IF NOT EXISTS plugin_event_state (
  id TEXT PRIMARY KEY NOT NULL CHECK(id='main'),
  pruned_through INTEGER NOT NULL DEFAULT 0,
  reset_seq INTEGER NOT NULL DEFAULT 0,
  retention INTEGER NOT NULL DEFAULT 100000 CHECK(retention>0)
) WITHOUT ROWID;
INSERT OR IGNORE INTO plugin_event_state(id) VALUES('main');
CREATE TRIGGER IF NOT EXISTS pe_log_retention AFTER INSERT ON plugin_event_log
WHEN NEW.seq > (SELECT retention FROM plugin_event_state WHERE id='main')
BEGIN
  UPDATE plugin_event_state SET pruned_through=MAX(pruned_through,NEW.seq-retention) WHERE id='main';
  DELETE FROM plugin_event_log WHERE seq<=(SELECT pruned_through FROM plugin_event_state WHERE id='main');
END;
