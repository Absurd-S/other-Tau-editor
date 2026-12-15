-- 先在原生文本键上续页，输出时再转换为可核对非法 UTF-8 的字节。
WITH RECURSIVE live AS MATERIALIZED (
  SELECT id,session_file,scope,domain_ref FROM chat_session
  WHERE id>=coalesce(:after,'') AND (:after IS NULL OR id>:after)
    AND scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat')
  ORDER BY id LIMIT :limit
), boundary AS (
  SELECT CASE WHEN count(*)=:limit THEN max(id) END AS last FROM live
), history(id) AS (
  SELECT CASE WHEN :after IS NULL THEN (SELECT min(session_id) FROM chat_session_records)
    ELSE (SELECT min(session_id) FROM chat_session_records WHERE session_id>:after) END
  WHERE :history
  UNION ALL
  SELECT (SELECT min(session_id) FROM chat_session_records WHERE session_id>history.id)
  FROM history CROSS JOIN boundary
  WHERE history.id IS NOT NULL AND (boundary.last IS NULL OR history.id<boundary.last)
), missing AS MATERIALIZED (
  SELECT id FROM history
  WHERE id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chat_session s WHERE s.id=history.id)
  LIMIT :limit
)
SELECT CAST(id AS BLOB) id,CAST(session_file AS BLOB) file,
  typeof(id)<>'text' OR typeof(session_file)<>'text' invalid,
  NOT ((scope='main-chat' AND chat_session.domain_ref IS NULL)
    OR (scope='content-chat' AND EXISTS(SELECT 1 FROM contents WHERE contents.id=substr(chat_session.domain_ref,9) AND 'content:'||CAST(contents.id AS TEXT)=chat_session.domain_ref))
    OR (scope='vibe-learning-chat' AND EXISTS(SELECT 1 FROM vibe_learning_project WHERE vibe_learning_project.id=chat_session.domain_ref AND CAST(vibe_learning_project.id AS TEXT)=chat_session.domain_ref))
    OR (scope='pdf-chat' AND EXISTS(SELECT 1 FROM pdfs WHERE pdfs.id=chat_session.domain_ref AND CAST(pdfs.id AS TEXT)=chat_session.domain_ref))
    OR (scope='audio-note-chat' AND EXISTS(SELECT 1 FROM audio_note_sources WHERE audio_note_sources.id=chat_session.domain_ref AND CAST(audio_note_sources.id AS TEXT)=chat_session.domain_ref))
    OR (scope='video-note-chat' AND EXISTS(SELECT 1 FROM video_notes WHERE video_notes.id=chat_session.domain_ref AND CAST(video_notes.id AS TEXT)=chat_session.domain_ref))) orphan
FROM live AS chat_session
UNION ALL
SELECT CAST(id AS BLOB),NULL,typeof(id)<>'text',1 FROM missing
ORDER BY id LIMIT :limit
