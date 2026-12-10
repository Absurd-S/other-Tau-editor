SELECT EXISTS(SELECT 1 FROM replica_capture_batches)
  OR EXISTS(SELECT 1 FROM replica_publication_pending)
  OR NOT EXISTS(
    SELECT 1 FROM replica_state s JOIN replica_peer_records p ON p.issuer_id=s.actor_id
    WHERE s.id='main' AND p.kind='watermark' AND p.status='known' AND p.published=1
      AND json_extract(CAST(p.payload AS TEXT),'$.settled')=1
      AND COALESCE((SELECT CAST(value AS TEXT) FROM json_each(CAST(p.payload AS TEXT),'$.applied') WHERE key=s.actor_id),'0')=CAST(s.next_sequence AS TEXT)
  ) AS pending;
