-- Lab Equipment Loan schema (Cloudflare D1 / SQLite)

-- Students register once: email (@u.nus.edu) and matric number must be unique; names may repeat.
CREATE TABLE IF NOT EXISTS students (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT NOT NULL UNIQUE,      -- lower-case, ends with @u.nus.edu
  matric      TEXT NOT NULL UNIQUE,      -- upper-case, e.g. A0123456X
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  student_email    TEXT NOT NULL,
  title            TEXT NOT NULL,          -- module / project name, e.g. CDE2310
  project_code     TEXT NOT NULL DEFAULT '',
  supervisor_name  TEXT NOT NULL DEFAULT '',
  supervisor_email TEXT NOT NULL DEFAULT '',
  archived         INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_email ON projects(student_email, archived);

CREATE TABLE IF NOT EXISTS loans (
  id                    TEXT PRIMARY KEY,  -- e.g. L-261127-7KQ2
  student_name          TEXT NOT NULL,
  student_email         TEXT NOT NULL,
  student_matric        TEXT NOT NULL DEFAULT '',
  module_code           TEXT NOT NULL,
  project_code          TEXT NOT NULL DEFAULT '',
  supervisor_name       TEXT NOT NULL DEFAULT '',
  supervisor_email      TEXT NOT NULL DEFAULT '',
  expected_return_date  TEXT NOT NULL,     -- YYYY-MM-DD
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  request_type          TEXT,              -- 'Edit' | 'Return'
  request_status        TEXT,              -- 'Open' | 'Accepted' | 'Declined'
  request_note          TEXT,
  requested_return_date TEXT,
  requested_at          TEXT,
  request_handled_by    TEXT
);
CREATE INDEX IF NOT EXISTS idx_loans_email ON loans(student_email);

CREATE TABLE IF NOT EXISTS items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  loan_id     TEXT NOT NULL REFERENCES loans(id),
  name        TEXT NOT NULL,
  qty         INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'Pending', -- Pending | Issued | Rejected | Returned | Lost | Damaged
  issued_by   TEXT,
  issued_at   TEXT,
  received_by TEXT,
  closed_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_loan ON items(loan_id);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);

-- Technician sign-in: one-time codes emailed to allow-listed addresses, then a session token.
CREATE TABLE IF NOT EXISTS tech_codes (
  email       TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,            -- epoch ms
  attempts    INTEGER NOT NULL DEFAULT 0,
  sent_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tech_sessions (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  name        TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);
