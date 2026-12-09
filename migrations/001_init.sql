-- NewHorizonV2: Postgres schema for Neon (converted from the SQLite schema in server.ts).
-- Text UUID keys stay as they were. 0/1 flags stay integers so every
-- "= 1" check in the API and the browser keeps working. Dates are timestamptz.
-- Every statement is IF NOT EXISTS, so it is safe to run again.

CREATE TABLE IF NOT EXISTS users (
  id             text PRIMARY KEY,
  username       text NOT NULL UNIQUE,
  email          text UNIQUE,
  password       text NOT NULL,
  bio            text,
  location       text,
  facility       text,
  role           text DEFAULT 'user',
  is_admin       integer DEFAULT 0,
  is_mentor      integer DEFAULT 0,
  is_suspended   integer DEFAULT 0,
  is_verified    integer DEFAULT 0,
  hide_location  integer DEFAULT 0,
  hide_history   integer DEFAULT 0,
  recovery_stage text DEFAULT 'early',
  interests      text DEFAULT '[]',
  push_token     text,
  avatar_color   text DEFAULT '#4F46E5',
  created_at     timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token      text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  expires_at timestamptz
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS password_resets (
  token      text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS password_resets_user_id_idx ON password_resets (user_id);

CREATE TABLE IF NOT EXISTS kites (
  id           text PRIMARY KEY,
  sender_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  receiver_id  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  content      text NOT NULL,
  is_anonymous integer DEFAULT 0,
  is_read      integer DEFAULT 0,
  "timestamp"  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kites_sender_idx ON kites (sender_id, "timestamp");
CREATE INDEX IF NOT EXISTS kites_receiver_idx ON kites (receiver_id, "timestamp");

CREATE TABLE IF NOT EXISTS groups (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  description text,
  category    text DEFAULT 'general',
  created_by  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  is_private  integer DEFAULT 0,
  created_at  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  text NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  user_id   text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  joined_at timestamptz DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS group_members_user_id_idx ON group_members (user_id);

CREATE TABLE IF NOT EXISTS group_messages (
  id           text PRIMARY KEY,
  group_id     text NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  sender_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  content      text NOT NULL,
  is_anonymous integer DEFAULT 0,
  "timestamp"  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS group_messages_group_idx ON group_messages (group_id, "timestamp");

CREATE TABLE IF NOT EXISTS threads (
  id           text PRIMARY KEY,
  author_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title        text NOT NULL,
  content      text NOT NULL,
  category     text DEFAULT 'general',
  is_anonymous integer DEFAULT 0,
  is_flagged   integer DEFAULT 0,
  upvotes      integer DEFAULT 0,
  created_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS threads_author_idx ON threads (author_id);
CREATE INDEX IF NOT EXISTS threads_created_idx ON threads (created_at DESC);

CREATE TABLE IF NOT EXISTS replies (
  id           text PRIMARY KEY,
  thread_id    text NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
  author_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  content      text NOT NULL,
  is_anonymous integer DEFAULT 0,
  is_flagged   integer DEFAULT 0,
  upvotes      integer DEFAULT 0,
  created_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS replies_thread_idx ON replies (thread_id, created_at);

CREATE TABLE IF NOT EXISTS notifications (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type        text NOT NULL,
  content     text NOT NULL,
  link        text,
  is_read     integer DEFAULT 0,
  "timestamp" timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, "timestamp" DESC);

CREATE TABLE IF NOT EXISTS jobs (
  id                 text PRIMARY KEY,
  title              text NOT NULL,
  company            text NOT NULL,
  location           text,
  description        text,
  salary_range       text,
  is_felony_friendly integer DEFAULT 1,
  support_level      text DEFAULT 'medium',
  category           text DEFAULT 'general',
  posted_by          text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at         timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_posted_by_idx ON jobs (posted_by);

CREATE TABLE IF NOT EXISTS job_applications (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  company      text NOT NULL,
  position     text NOT NULL,
  date_applied text,
  status       text DEFAULT 'applied',
  notes        text,
  created_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS job_applications_user_idx ON job_applications (user_id);

CREATE TABLE IF NOT EXISTS housing (
  id           text PRIMARY KEY,
  name         text NOT NULL,
  type         text,
  location     text,
  contact_info text,
  description  text,
  posted_by    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mentorships (
  id         text PRIMARY KEY,
  mentor_id  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mentee_id  text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status     text DEFAULT 'pending',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mentorships_mentor_idx ON mentorships (mentor_id);
CREATE INDEX IF NOT EXISTS mentorships_mentee_idx ON mentorships (mentee_id);

CREATE TABLE IF NOT EXISTS legal_cases (
  id                text PRIMARY KEY,
  user_id           text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  case_number       text,
  court             text,
  status            text DEFAULT 'active',
  next_hearing_date text,
  notes             text,
  created_at        timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS legal_cases_user_idx ON legal_cases (user_id);

-- file_data holds the base64 file for rows saved before object storage;
-- 002_document_storage.sql adds storage_key for files kept in the bucket.
CREATE TABLE IF NOT EXISTS documents (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title      text NOT NULL,
  category   text DEFAULT 'general',
  file_name  text,
  file_type  text,
  file_data  text,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_user_idx ON documents (user_id);

CREATE TABLE IF NOT EXISTS moderation_logs (
  id           text PRIMARY KEY,
  moderator_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  details      text,
  "timestamp"  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reports (
  id          text PRIMARY KEY,
  reporter_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  target_type text NOT NULL,
  target_id   text NOT NULL,
  reason      text,
  status      text DEFAULT 'pending',
  created_at  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS checkins (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  mood       integer NOT NULL,
  note       text,
  date       text NOT NULL,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checkins_user_date_idx ON checkins (user_id, date);

CREATE TABLE IF NOT EXISTS journal_entries (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title      text,
  content    text NOT NULL,
  is_shared  integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS journal_entries_user_idx ON journal_entries (user_id);

CREATE TABLE IF NOT EXISTS achievements (
  id        text PRIMARY KEY,
  user_id   text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  badge     text NOT NULL,
  label     text NOT NULL,
  earned_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS achievements_user_badge_idx ON achievements (user_id, badge);

CREATE TABLE IF NOT EXISTS success_stories (
  id           text PRIMARY KEY,
  user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title        text NOT NULL,
  content      text NOT NULL,
  is_anonymous integer DEFAULT 0,
  upvotes      integer DEFAULT 0,
  created_at   timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS peer_matches (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  matched_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  score      integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS blocked_users (
  blocker_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  blocked_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);
