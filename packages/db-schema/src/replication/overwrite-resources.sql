-- 覆盖传输按当前资料库的清单选取原件，不信任从其他设备接收的本机路径。
SELECT b.id FROM resource_blobs b
WHERE EXISTS (SELECT 1 FROM schema_meta WHERE key='replica:exit')
  AND NOT EXISTS (SELECT 1 FROM replica_state)
  AND json_type(b.manifest,'$.chunks')='array'
  AND NOT EXISTS (SELECT 1 FROM resource_sync_blacklist s WHERE s.resource_id=b.id)
