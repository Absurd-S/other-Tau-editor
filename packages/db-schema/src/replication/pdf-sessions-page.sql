SELECT CAST(id AS BLOB) id,CAST(session_file AS BLOB) file,
  typeof(id)<>'text' OR typeof(session_file)<>'text' invalid,
  NOT ((scope='main-chat' AND chat_session.domain_ref IS NULL) OR (scope='content-chat' AND EXISTS(SELECT 1 FROM contents WHERE 'content:'||CAST(contents.id AS TEXT)=chat_session.domain_ref)) OR (scope='vibe-learning-chat' AND EXISTS(SELECT 1 FROM vibe_learning_project WHERE CAST(vibe_learning_project.id AS TEXT)=chat_session.domain_ref)) OR (scope='pdf-chat' AND EXISTS(SELECT 1 FROM pdfs WHERE CAST(pdfs.id AS TEXT)=chat_session.domain_ref)) OR (scope='audio-note-chat' AND EXISTS(SELECT 1 FROM audio_note_sources WHERE CAST(audio_note_sources.id AS TEXT)=chat_session.domain_ref)) OR (scope='video-note-chat' AND EXISTS(SELECT 1 FROM video_notes WHERE CAST(video_notes.id AS TEXT)=chat_session.domain_ref))) orphan
FROM chat_session
WHERE scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat') AND (:after IS NULL OR id>:after)
UNION ALL
SELECT CAST(r.session_id AS BLOB),NULL,typeof(r.session_id)<>'text',1
FROM chat_session_records r
WHERE :history AND (:after IS NULL OR r.session_id>:after)
  AND NOT EXISTS(SELECT 1 FROM chat_session s WHERE s.id=r.session_id)
GROUP BY r.session_id
ORDER BY id LIMIT :limit
