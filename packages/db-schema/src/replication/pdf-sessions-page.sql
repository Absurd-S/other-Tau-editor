SELECT CAST(id AS BLOB) id,CAST(session_file AS BLOB) file,
  typeof(id)<>'text' OR typeof(session_file)<>'text' invalid,
  NOT EXISTS(SELECT 1 FROM pdfs WHERE CAST(pdfs.id AS TEXT)=chat_session.domain_ref) orphan
FROM chat_session
WHERE scope='pdf-chat' AND (:after IS NULL OR id>:after)
UNION ALL
SELECT CAST(r.session_id AS BLOB),NULL,typeof(r.session_id)<>'text',1
FROM chat_session_records r
WHERE :history AND (:after IS NULL OR r.session_id>:after)
  AND NOT EXISTS(SELECT 1 FROM chat_session s WHERE s.id=r.session_id)
GROUP BY r.session_id
ORDER BY id LIMIT :limit
