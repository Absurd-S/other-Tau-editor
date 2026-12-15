-- 沿文档键逐个定位，每轮只探测一页。退休标记仍须逐版本排除。
WITH RECURSIVE documents(document_id) AS (
  SELECT CASE WHEN @after IS NULL THEN (SELECT min(document_id) FROM content_history_versions)
    ELSE (SELECT min(document_id) FROM content_history_versions WHERE document_id>@after) END
  UNION ALL
  SELECT (SELECT min(document_id) FROM content_history_versions WHERE document_id>d.document_id)
  FROM documents d WHERE d.document_id IS NOT NULL LIMIT 16
)
SELECT min(d.document_id) FILTER (WHERE EXISTS (
    SELECT 1 FROM content_history_versions v
    WHERE v.document_id=d.document_id AND v.retired=0 AND json_extract(v.metadata,'$.kind')!='baseline'
      AND NOT EXISTS(SELECT 1 FROM content_history_retirements r WHERE r.version_id=v.id)
    LIMIT 1 OFFSET @keep
  )) AS document_id,
  CASE WHEN count(*)=16 THEN max(d.document_id) END AS next_document
FROM documents d WHERE d.document_id IS NOT NULL;
