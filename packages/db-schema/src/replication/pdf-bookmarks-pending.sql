SELECT b.id, NOT EXISTS(SELECT 1 FROM pdfs p WHERE p.id=b.pdf_id) AS orphan
FROM pdf_bookmarks b
WHERE NOT EXISTS(SELECT 1 FROM pdfs p WHERE p.id=b.pdf_id)
   OR CASE WHEN json_valid(bookmark_payload) THEN json_type(bookmark_payload)<>'object' ELSE 1 END
ORDER BY b.id
LIMIT ?;
