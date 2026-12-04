INSERT INTO diary_segments(diary_id,content_id,tags,create_time,update_time)
SELECT e.id,e.content_id,COALESCE(e.tags,'[]'),e.create_time,e.update_time
FROM diary_entries e JOIN contents c ON c.id=e.content_id
WHERE NOT EXISTS(SELECT 1 FROM diary_segments s WHERE s.diary_id=e.id AND s.content_id=e.content_id);
