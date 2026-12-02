-- Student sign-in (PIN + optional passkey), in-person ID check, counter-issued reset codes.

ALTER TABLE students ADD COLUMN verified_at   TEXT;               -- set when a technician has seen the student card
ALTER TABLE students ADD COLUMN verified_by   TEXT;
ALTER TABLE students ADD COLUMN pin_hash      TEXT;               -- PBKDF2-SHA256, hex
ALTER TABLE students ADD COLUMN pin_salt      TEXT;
ALTER TABLE students ADD COLUMN pin_fails     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE students ADD COLUMN locked_until  INTEGER NOT NULL DEFAULT 0;   -- epoch ms
ALTER TABLE students ADD COLUMN setup_hash    TEXT;               -- one-time code a technician gives after a reset
ALTER TABLE students ADD COLUMN setup_expires INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS student_sessions (
  token_hash  TEXT PRIMARY KEY,
  student_id  INTEGER NOT NULL REFERENCES students(id),
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_student_sessions_student ON student_sessions(student_id);

CREATE TABLE IF NOT EXISTS passkeys (
  id          TEXT PRIMARY KEY,           -- credential id (base64url)
  student_id  INTEGER NOT NULL REFERENCES students(id),
  public_key  TEXT NOT NULL,              -- base64url COSE key
  counter     INTEGER NOT NULL DEFAULT 0,
  transports  TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_passkeys_student ON passkeys(student_id);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  student_id  INTEGER NOT NULL,
  purpose     TEXT NOT NULL,              -- 'register' | 'login'
  expires_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loans_created ON loans(student_email, created_at);
