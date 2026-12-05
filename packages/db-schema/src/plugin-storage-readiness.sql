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
  sum(amount) AS total,
  EXISTS(SELECT 1 FROM schema_meta,json_each(CASE WHEN json_valid(schema_meta.value) THEN schema_meta.value ELSE '[]' END) choice
    WHERE schema_meta.key='replica_plugin_local_readonly'
      AND json_type(CASE WHEN json_valid(schema_meta.value) THEN schema_meta.value ELSE '[]' END)='array'
      AND choice.type='text' AND choice.value=missing.plugin_id) AS local_readonly
FROM missing GROUP BY plugin_id ORDER BY plugin_id
