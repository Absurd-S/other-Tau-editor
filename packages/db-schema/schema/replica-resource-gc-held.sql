SELECT EXISTS(SELECT 1 FROM replica_resource_gc_fences f
  WHERE NOT EXISTS(SELECT 1 FROM replica_resource_gc_releases r
    WHERE r.plan_hash=f.plan_hash AND r.phase IN('observed','released'))) AS held,
  (SELECT count(*) FROM replica_resource_gc_fences) AS plans
