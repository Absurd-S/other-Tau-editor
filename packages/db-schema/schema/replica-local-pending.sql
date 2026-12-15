SELECT EXISTS(SELECT 1 FROM replica_capture_batches)
  OR EXISTS(SELECT 1 FROM replica_publication_pending)
  OR NOT EXISTS(
    SELECT 1 FROM replica_state s WHERE s.id='main' AND EXISTS(
      SELECT 1 FROM replica_peer_records
      WHERE issuer_id=s.actor_id AND kind='watermark' AND status='known' AND published=1
        -- 右侧用无列亲和性的文本表达式，确保同时查到索引的设备和序号。
        AND CASE WHEN json_valid(CAST(payload AS TEXT)) THEN
          CASE WHEN json_extract(CAST(payload AS TEXT),'$.settled')=1 THEN
            COALESCE(CAST(json_extract(CAST(payload AS TEXT),'$.applied.'||json_quote(issuer_id)) AS TEXT),'0')
          END
        END=(s.next_sequence||'')
    )
  ) AS pending;
