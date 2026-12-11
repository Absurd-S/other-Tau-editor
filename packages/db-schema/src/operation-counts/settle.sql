WITH dirty_days AS (
  SELECT DISTINCT date FROM operation_daily_local_buckets WHERE pending=1
), first_targets AS (
  SELECT MIN(o.id) AS id FROM operation_daily_local_buckets b
  JOIN dirty_days d ON d.date=b.date JOIN operation o ON o.daily_bucket_id=b.id
  GROUP BY b.date,typeof(o.operation_content_type),hex(CAST(o.operation_content_type AS BLOB)),
    typeof(o.operation_id),hex(CAST(o.operation_id AS BLOB))
)
INSERT INTO operation_daily_actor_counts(date,actor_id,count,update_time)
SELECT b.date,b.actor_id,COUNT(*),?
FROM first_targets t JOIN operation o ON o.id=t.id
JOIN operation_daily_local_buckets b ON b.id=o.daily_bucket_id
GROUP BY b.date,b.actor_id
ON CONFLICT(date,actor_id) DO UPDATE SET
  count=excluded.count,update_time=excluded.update_time
WHERE operation_daily_actor_counts.count<>excluded.count;
