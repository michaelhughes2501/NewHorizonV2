# NewHorizonV2 — Stack Note

**This app intentionally runs on its own Express 5 + Postgres backend, not Supabase.**

The database is Postgres: Neon when `DATABASE_URL` is set, and an in-memory PGlite instance otherwise (local runs and tests; data is lost on restart). All access goes through `src/db.ts`, the schema lives in `migrations/001_init.sql` (applied with `npm run migrate`), and an old SQLite `data/app.db` from v1 can be brought over with `npm run import:sqlite`. There is no RLS layer, so the Express routes in `server.ts` are the only enforcement.

The rest of the New Horizon web family (NewHorizonWeb, new-horizon-platform) uses Supabase. NewHorizonV2 is the **feature-richest** New Horizon build — it carries modules the others don't (CaseTracker, CheckIns, Forum, Groups, HelpCenter, Journal, Kites, Mentorship, Opportunities, SuccessStories, TheYard, Tools, Vault) — and was deliberately kept on its own Express backend during the 2026-07 consolidation (it was on SQLite then and has since moved to Postgres).

**Do not migrate it to Supabase without a proper plan.** Its server-side security (`src/server-security.ts`) and auth (`src/AuthContext.tsx`) assume the Express backend; a Supabase move would need those re-expressed as RLS policies. Treat V2 as its own app.

See `../CONSOLIDATION_STATUS.md` for the full portfolio picture.
