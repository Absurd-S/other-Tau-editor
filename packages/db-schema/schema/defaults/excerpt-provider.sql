INSERT INTO excerpt_provider (source_type, label, update_time)
  VALUES ('web', '网页', CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(source_type) DO NOTHING;
