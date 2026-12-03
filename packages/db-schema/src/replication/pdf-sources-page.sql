SELECT CAST(id AS TEXT) AS id,
       CAST(COALESCE(NULLIF(file_path,''), CASE WHEN is_local=0 THEN remote_url END, '') AS BLOB) AS reference,
       typeof(COALESCE(NULLIF(file_path,''), CASE WHEN is_local=0 THEN remote_url END, ''))<>'text' AS invalid
FROM pdfs
WHERE (:after IS NULL OR id>CAST(:after AS INTEGER))
ORDER BY id LIMIT :limit
