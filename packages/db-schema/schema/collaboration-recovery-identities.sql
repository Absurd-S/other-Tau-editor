SELECT :document AS id
UNION
SELECT json_array(json_extract(metadata,'$.source.librarySourceId'),json_extract(metadata,'$.source.contentDocumentId'))
FROM sessions WHERE id=:document AND CASE WHEN json_valid(metadata) THEN
  json_type(metadata,'$.source.librarySourceId')='text' AND json_type(metadata,'$.source.contentDocumentId')='text'
END;
