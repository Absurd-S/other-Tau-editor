DELETE FROM operation_daily_local_buckets
WHERE date<date(?/1000,'unixepoch','localtime','-90 days') AND pending=0
  AND NOT EXISTS(SELECT 1 FROM operation WHERE daily_bucket_id=operation_daily_local_buckets.id);
