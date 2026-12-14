-- 清单绑定退役标志、元数据和载荷。尚未生成清单时也须保留与正文头匹配的原始快照。
SELECT EXISTS(SELECT 1 FROM replica_state)
  OR EXISTS(SELECT 1 FROM content_history_retirements WHERE document_id=@document)
  OR EXISTS(SELECT 1 FROM content_history_versions v
    JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=@document)
  OR EXISTS(SELECT 1 FROM content_documents d JOIN content_document_states s USING(content_id)
    JOIN content_history_versions v USING(document_id)
    WHERE d.document_id=@document AND v.checkpoint=1 AND v.state IS NOT NULL
      AND (v.version_key='base:'||s.state_hash OR
        v.version_key='observed-base:'||json_array(d.document_id,s.state_hash,v.metadata) OR
        -- 缓存来源是 JSON 字符串，拼接空串移除 SQLite 的嵌套 JSON 标记。
        v.version_key='observed-base:'||json_array(json_array((SELECT source_id FROM library_identity WHERE id=1),d.document_id)||'',s.state_hash,v.metadata)));
