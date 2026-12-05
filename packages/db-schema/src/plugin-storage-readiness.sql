WITH missing(plugin_id,source,amount) AS (
  SELECT plugin_id,'entities',count(*) FROM plugin_entities
  WHERE storage_contract IS NULL GROUP BY plugin_id
  UNION ALL
  SELECT plugin_id,'records',count(*) FROM plugin_records
  WHERE storage_contract IS NULL GROUP BY plugin_id
  UNION ALL
  SELECT plugin_id,'operations',count(*) FROM plugin_operations
  WHERE entity='plugin-entity' AND action='delete'
    AND json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.row.storage_contract') IS NULL
  GROUP BY plugin_id
)
SELECT plugin_id,
  sum(CASE WHEN source='entities' THEN amount ELSE 0 END) AS entities,
  sum(CASE WHEN source='records' THEN amount ELSE 0 END) AS records,
  sum(CASE WHEN source='operations' THEN amount ELSE 0 END) AS operations,
  sum(amount) AS total
FROM missing GROUP BY plugin_id ORDER BY plugin_id
