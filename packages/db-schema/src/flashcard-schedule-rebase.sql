UPDATE flashcards SET schedule_seed=json_object(
  'version',2,'dueTime',due_time,'lastReviewTime',last_review_time,
  'reviewCount',review_count,'stability',memory_stability,'difficulty',memory_difficulty,
  'srs',json_extract(data,'$.srs'),
  'status',CASE WHEN status='suspended' THEN COALESCE(json_extract(data,'$.srs.suspendedStatus'),CASE WHEN review_count=0 THEN 'new' WHEN memory_stability>=1 THEN 'review' ELSE 'learning' END) ELSE status END
),schedule_srs=NULL,suspended=CASE WHEN status='suspended' THEN 1 ELSE 0 END
WHERE id=?;
