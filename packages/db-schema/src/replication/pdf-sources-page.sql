SELECT CAST(id AS TEXT) AS id,
       CAST(COALESCE(NULLIF(file_path,''), CASE WHEN is_local=0 THEN remote_url END, '') AS BLOB) AS reference,
       typeof(COALESCE(NULLIF(file_path,''), CASE WHEN is_local=0 THEN remote_url END, ''))<>'text' AS invalid,
       is_local=0 AND (lower(remote_url) LIKE 'http://%' OR lower(remote_url) LIKE 'https://%')
         AND (COALESCE(file_path,'')='' OR lower(file_path) LIKE 'http://%' OR lower(file_path) LIKE 'https://%') AS original_unavailable
FROM pdfs
WHERE (:after IS NULL OR id>CAST(:after AS INTEGER))
ORDER BY id LIMIT :limit
