-- MATSUO ADD PLANNER media database schema.
-- Apply this file once to the NEW, empty D1 database named matsuo-add-planner-media.
-- File bytes are split into 256 KiB chunks so every BLOB stays below D1's row limit.

CREATE TABLE IF NOT EXISTS media_objects (
  file_id TEXT PRIMARY KEY,
  total_size INTEGER NOT NULL CHECK (total_size > 0),
  content_type TEXT NOT NULL,
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS media_chunks (
  file_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  chunk_data BLOB NOT NULL,
  PRIMARY KEY (file_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_media_chunks_file ON media_chunks(file_id, chunk_index);
