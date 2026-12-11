INSERT OR IGNORE INTO schema_meta(key,value,updated_at)
VALUES('operation_daily_actor',lower(hex(randomblob(16))),0);
INSERT OR IGNORE INTO schema_meta(key,value,updated_at)
VALUES('operation_daily_legacy_actor','legacy:' || COALESCE(
  (SELECT source_id FROM library_identity WHERE id=1),
  (SELECT value FROM schema_meta WHERE key='operation_daily_actor')
),0);
INSERT OR IGNORE INTO operation_daily_local_buckets(date,actor_id,pending)
SELECT DISTINCT date(operation_time/1000,'unixepoch','localtime'),
  (SELECT value FROM schema_meta WHERE key='operation_daily_legacy_actor'),1
FROM operation WHERE daily_bucket_id IS NULL
  AND date(operation_time/1000,'unixepoch','localtime') IS NOT NULL;
UPDATE operation SET daily_bucket_id=(SELECT id FROM operation_daily_local_buckets
  WHERE date=date(operation.operation_time/1000,'unixepoch','localtime')
    AND actor_id=(SELECT value FROM schema_meta WHERE key='operation_daily_legacy_actor'))
WHERE daily_bucket_id IS NULL;
