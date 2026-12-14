UPDATE content_history_versions SET state=NULL,payload_codec='raw',
  metadata=CASE WHEN json_extract(metadata,'$.kind')='baseline' THEN metadata ELSE json_object('kind',json_extract(metadata,'$.kind'),'time',json_extract(metadata,'$.time'),
    'operationId',json_extract(metadata,'$.operationId'),'sealed',json('true')) END
WHERE document_id=@document AND retired=1 AND state IS NOT NULL AND version_key NOT IN (SELECT version_key FROM needed);
