SELECT c.id FROM content_documents d JOIN contents c ON c.id=d.content_id
WHERE d.document_id=? AND c.create_time=?
AND EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id=?)
AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id)
