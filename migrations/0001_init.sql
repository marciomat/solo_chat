CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  seed_lookup TEXT NOT NULL UNIQUE,
  auth_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
