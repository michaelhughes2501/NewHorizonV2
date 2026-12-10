# New Horizon v2.0 — Complete Platform

> A second-chance community platform with peer support, mental health tools, career resources, and secure messaging.

---

## 🚀 Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy environment file
cp .env.example .env

# 3. Start the development server
npm run dev
# → App runs at http://localhost:3000
```

### VS Code (F5 to launch with debugger)
Open the folder in VS Code → **Run and Debug** → select **"Start Dev Server"** → press F5.

---

## 🏗 Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript + Tailwind v4 |
| Backend | Express 5 + Node.js |
| Database | Neon Postgres (`pg`); in-memory PGlite for tests and local runs |
| Build | Vite 8 + tsx |
| Animations | Motion (Framer Motion) |
| Icons | Lucide React |

---

## ✅ Bug Fixes (v1 → v2)

| # | Bug | Fix |
|---|-----|-----|
| 1 | `express` v5 wildcard route `"*"` broke in prod | Changed to `/.*/ regex` |
| 2 | Password hashing used sync scrypt without error handling | Added try/catch + timing-safe compare |
| 3 | Missing `ON DELETE CASCADE` on foreign keys | Added to all FK relationships |
| 4 | `db.pragma('foreign_keys')` not enabled | Added `db.pragma("foreign_keys = ON")` |
| 5 | Sessions not cleaned up on user delete | CASCADE now handles this |
| 6 | `ALTER TABLE` migrations caused crashes on re-run | Wrapped each in try/catch |
| 7 | No `WAL` mode — slow concurrent writes | Added `db.pragma("journal_mode = WAL")` |
| 8 | Admin `unsuspend` endpoint missing | Added `/api/admin/users/:id/unsuspend` |
| 9 | `AdminDashboard` called wrong endpoint for unsuspend | Fixed to use correct URL |
| 10 | `AuthContext` used stale `localStorage` key `token` (conflicting) | Changed to `nh_token` |
| 11 | Notification fetch silently failed on non-array response | Added `Array.isArray` guard |
| 12 | `kites/conversations` SQL query had wrong param count (5 params, 4 expected) | Fixed to 5 placeholders |
| 13 | Profile PUT didn't update `interests` or `recovery_stage` | Added fields to UPDATE query |
| 14 | `vite.config.ts` leaked `GEMINI_API_KEY` to client | Removed Gemini config entirely |
| 15 | `src/App.tsx` imported non-existent `GlobalSearch`, `SOSButton` | Removed dead imports |

---

## 🎯 Features (All 25 Implemented)

### Community & Identity
1. **Verified Member Profiles** — Admin can verify users; blue shield shown publicly
2. **Interest-Based Groups** — Create/join groups by category; real-time group chat
3. **Peer Support Matching** — Algorithm scores users by facility, location, stage & interests
4. **Anonymous Posting** — Forum, groups, kites, and stories all support anonymous mode
5. **Direct Messaging (Kites)** — 1-on-1 private messaging with unread counts
6. **Group Chat Rooms** — Real-time discussion spaces per group topic

### Mental Health
7. **Crisis Resource Directory** — 8+ hotlines including 988, SAMHSA, NAMI, Veterans Line
8. **Mental Health Check-ins** — Daily mood tracking with streak counter and history
9. **Journaling Tool** — Private entries with optional community sharing
10. **Meditation & Mindfulness Library** — 6 guided exercises with instructions
11. **Therapy Resource Library** — Articles and guides on trauma, relationships, anxiety
12. **Peer Support Groups** — Moderated group discussions by topic

### Career Development
13. **Job Board** — Listings with felony-friendly filter, salary range, category
14. **Application Tracker** — Log and track status of every job application
15. **Skills Assessment** — Categorized inventory of transferable skills
16. **Interview Prep** — Common Q&A with scripted second-chance-specific answers
17. **Mentor Matching** — Request a mentor; accept/decline workflow
18. **Job Search Guides** — Resume tips specifically for reentry job seekers

### Accountability & Progress
19. **Check-in System** — Daily wellness prompts with streak tracking
20. **Progress Tracking** — Dashboard showing check-ins, posts, applications, achievements
21. **Supervisor Dashboard** — Admin panel for counselors/case workers to manage members
22. **Badge/Achievement System** — Auto-awarded badges for milestones
23. **Support Plan Integration** — Recovery stage tracked and shown on profile

### Safety & Community
24. **Moderation & Safety Tools** — Report content, block users, admin moderation queue
25. **Success Story Sharing** — Shareable wins with upvotes and anonymous option

---

## 📁 File Structure

```
new-horizon/
├── server.ts              # Express API + all routes (Postgres via src/db.ts)
├── src/
│   ├── main.tsx           # React entry point
│   ├── App.tsx            # Layout, navigation, tab routing
│   ├── AuthContext.tsx    # Authentication state
│   ├── index.css          # Global styles (Tailwind)
│   ├── types.ts           # TypeScript interfaces
│   └── components/
│       ├── Auth.tsx           # Login / Register / Forgot Password
│       ├── Dashboard.tsx      # Home stats, quick actions, peer matches
│       ├── TheYard.tsx        # Member discovery with verified badges
│       ├── Kites.tsx          # Direct messaging
│       ├── Groups.tsx         # Interest-based group chat
│       ├── Forum.tsx          # Community forum with anonymous posting
│       ├── SuccessStories.tsx # Share and celebrate wins
│       ├── Mentorship.tsx     # Mentor request/match system
│       ├── CheckIns.tsx       # Daily mood tracking
│       ├── Journal.tsx        # Private journaling tool
│       ├── Resources.tsx      # Crisis hotlines + mindfulness + library
│       ├── Opportunities.tsx  # Jobs + application tracker + housing
│       ├── Tools.tsx          # Resume, interview, skills tools
│       ├── CaseTracker.tsx    # Legal case management
│       ├── Vault.tsx          # Document tracking
│       ├── Profile.tsx        # User profile + privacy settings + badges
│       ├── AdminDashboard.tsx # User management + reports
│       └── HelpCenter.tsx     # FAQ / support
├── .vscode/
│   ├── launch.json        # F5 debug config
│   ├── settings.json      # Editor settings
│   └── extensions.json    # Recommended extensions
├── package.json
├── vite.config.ts
├── tsconfig.json
└── .env.example
```

---

## 🔑 Default Admin Setup

After registering, promote yourself to admin in Postgres (Neon SQL editor or psql):

```sql
UPDATE users SET role = 'super_admin', is_admin = 1 WHERE username = 'YOUR_USERNAME';
```

## 🐘 Neon Postgres

1. Create the `nhv2` database in the New_Horizons Neon project, then put its pooled and unpooled connection strings in `DATABASE_URL` and `DATABASE_URL_UNPOOLED`.
2. `npm run migrate` creates the 24 tables (safe to re-run).
3. To bring over an old `data/app.db`: `npm i --no-save better-sqlite3`, then `npm run import:sqlite -- data/app.db`. Run it on a Neon branch first.
4. `npm test` runs the whole API against an in-memory Postgres, so it needs no database server.

### Vault files in object storage

Set `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and `STORAGE_BUCKET` (from Neon Console > Connect > Storage, or any S3-compatible bucket) and new Vault uploads go to the bucket under `documents/<user id>/<document id>`; the row keeps only `storage_key` and `file_size` (`src/storage.ts`, `src/documents.ts`). Without them, files stay in `documents.file_data` as before, and production logs one warning.

- Run `npm run migrate` first: `migrations/002_document_storage.sql` adds the two columns. Until it runs, the server keeps files in the database.
- Files are served only through `GET /api/documents/:id/file` after the owner check; the bucket is never public. Deleting a document deletes its object.
- Uploads are checked on the server: PDF, PNG, JPEG, WEBP, GIF, HEIC, Word or plain text, up to 10 MB, and the file's first bytes must match its type.
- Older rows keep working from `file_data`. To move them into the bucket: `npm run storage:copy-documents` (dry run, changes nothing), then `-- --apply` (uploads, checks each copy, sets `storage_key`, keeps `file_data`), then `-- --apply --clear` (clears `file_data` once each stored copy checks out). Safe to re-run. Try it on a Neon branch first.

Then refresh the app — you'll see the Admin Panel in the sidebar.

---

## 📦 Deployment

```bash
# Build for production
npm run build

# Serve production build (production mode is the default, no NODE_ENV needed)
npm start
```

The server serves the built `dist/` folder in production mode.

**Runtime modes.** `npm start` always runs in production mode unless `NODE_ENV` is explicitly `development` or `test`. `npm run dev` runs `tsx server.ts --dev --expose-reset-token`, which turns on the Vite dev server and returns password-reset tokens in the forgot-password response so you can test resets without email. That token shortcut is never available in production mode, and in dev mode it needs the explicit `--expose-reset-token` flag or `EXPOSE_DEV_RESET_TOKEN=true`. Run `npm test` to check these rules.

## 🐳 Docker Compose

```bash
docker compose up --build     # Postgres 16, one-off `npm run migrate`, app on http://localhost:3000
docker compose down -v        # stop and delete the database volume
```

Set `WEB_PORT` if 3000 is taken. Other settings are read from `.env` if it exists.
Behind antivirus or a TLS-intercepting proxy: `docker build --secret id=ca,src=/path/to/ca.crt .`

## ✅ Release readiness (Dec 2026 sweep)

| Check | Status |
|---|---|
| Install / CI | **Fixed:** `package-lock.json` on `master` was invalid JSON (a merge in `43eeab4` spliced two lockfiles), so `npm ci` failed in CI and on every deploy. Restored from the last valid version; `package.json` is unchanged |
| Authentication and permissions | Verified on Postgres and in Docker: register, `/api/auth/me` 200, signed out 401, admin routes 403 for members and 401 signed out, wrong password 401, logout ends the session |
| Database migrations | `npm run migrate` builds a fresh Postgres (24 tables) and re-runs cleanly ("Schema is up to date") |
| Tests and build | `tsc --noEmit` clean, 13 tests pass, `vite build` passes, `npm audit` 0 |
| Docker images | Image builds; Compose: db healthy, migrate exit 0, app healthy; `/`, `/api/health`, `/tools` answer 200 |
| Backups and restore | **Not verified.** Neon has point-in-time restore; test a branch restore before launch |
| Production health checks | **Not verified** from here; `/api/health` is the probe |
