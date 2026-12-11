DELETE FROM operation WHERE daily_bucket_id IN (
  SELECT id FROM operation_daily_local_buckets
  WHERE date<date(?/1000,'unixepoch','localtime','-90 days') AND pending=0
);
