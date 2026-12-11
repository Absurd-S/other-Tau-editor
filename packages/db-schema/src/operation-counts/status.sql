WITH retention(cutoff) AS (SELECT date(?/1000,'unixepoch','localtime','-90 days'))
SELECT EXISTS(SELECT 1 FROM operation_daily_local_buckets WHERE pending=1) AS pending,
  EXISTS(SELECT 1 FROM operation_daily_local_buckets WHERE date<(SELECT cutoff FROM retention))
    AND COALESCE((SELECT value FROM schema_meta WHERE key='operation_daily_pruned_before'),'')
      < (SELECT cutoff FROM retention) AS prune_due;
