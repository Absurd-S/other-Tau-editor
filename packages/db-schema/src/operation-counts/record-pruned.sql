INSERT INTO schema_meta(key,value,updated_at)
VALUES('operation_daily_pruned_before',date(?/1000,'unixepoch','localtime','-90 days'),0)
ON CONFLICT(key) DO UPDATE SET value=MAX(schema_meta.value,excluded.value);
