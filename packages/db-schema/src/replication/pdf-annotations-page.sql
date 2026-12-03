SELECT CAST(a.id AS TEXT) AS id,
       CASE WHEN typeof(a.annotation_key)='text' THEN CAST(a.annotation_key AS BLOB) END AS annotationKey,
       CASE WHEN typeof(a.annotation_payload)='text' THEN CAST(a.annotation_payload AS BLOB) END AS annotation,
       CASE WHEN typeof(a.notes)='text' THEN CAST(a.notes AS BLOB) END AS notes,
       CASE WHEN typeof(a.area_data)='text' THEN CAST(a.area_data AS BLOB) END AS areaData,
       NOT EXISTS(SELECT 1 FROM pdfs p WHERE p.id=a.pdf_id) AS orphan,
       (typeof(a.annotation_payload)<>'text'
        OR typeof(a.annotation_key) NOT IN ('null','text')
        OR typeof(a.notes) NOT IN ('null','text')
        OR typeof(a.area_data) NOT IN ('null','text')) AS invalid
FROM pdf_annotations a
WHERE (:after IS NULL OR a.id>CAST(:after AS INTEGER))
ORDER BY a.id LIMIT :limit
