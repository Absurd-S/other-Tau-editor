SELECT CAST(id AS BLOB) id,CAST(session_file AS BLOB) file,
  typeof(id)<>'text' OR typeof(session_file)<>'text' invalid,
  NOT EXISTS(SELECT 1 FROM pdfs WHERE CAST(pdfs.id AS TEXT)=chat_session.domain_ref) orphan
FROM chat_session
WHERE scope='pdf-chat' AND (:after IS NULL OR id>:after)
ORDER BY id LIMIT :limit
