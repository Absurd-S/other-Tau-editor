-- e 是原事件，a 是它的应用回执。水位认可裁决，并不把落选事件作为依赖的已应用输入。
CASE a.status
  WHEN 'applied' THEN 1
  WHEN 'conflict' THEN CASE WHEN json_valid(a.detail) THEN
    json_extract(a.detail,'$.event') = e.id
    AND json_extract(a.detail,'$.status') = 'conflict'
    AND json_extract(a.detail,'$.reason') IN (
      'declared-unique-constraint', 'declared-hierarchy-constraint', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_PRIMARYKEY',
      'SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_CHECK', 'SQLITE_CONSTRAINT_TRIGGER',
      'identity-collision', 'append-only-collision'
    )
    AND json_extract(a.detail,'$.conflictId') = COALESCE(
      (SELECT json_array('publication',m.publication_id,json_extract(a.detail,'$.reason'))
       FROM replica_publication_members m WHERE m.event_id=e.id),
      json_array('constraint',e.id,json_extract(a.detail,'$.reason'))
    )
  ELSE 0 END
  ELSE 0
END
