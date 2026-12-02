INSERT INTO updates(document_id,state,hash)
SELECT :document,:state,:hash
WHERE NOT EXISTS (SELECT 1 FROM updates WHERE document_id=:document AND hash=:hash);
