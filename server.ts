import { config as loadDotenv } from "dotenv";
import express from "express";
import helmet from "helmet";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import fs from "fs";
import { sanitise, isValidEmail, checkRate, moderate, adminRefusal, effectiveRole, isRole, type RateAction } from "./src/server-security.ts";
import { resolveRuntimeMode, shouldExposeResetToken, forgotPasswordResponse } from "./src/server-runtime.ts";
import { createDb, isUniqueViolation } from "./src/db.ts";
import { createStorage } from "./src/storage.ts";
import { registerDocumentRoutes, hasStorageColumns, removeMemberFiles } from "./src/documents.ts";

// Load .env (README: `cp .env.example .env`). Real environment variables win.
loadDotenv({ quiet: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Database Setup ───────────────────────────────────────────────────────────
// Neon Postgres through DATABASE_URL. The tables come from
// migrations/001_init.sql (`npm run migrate`). See src/db.ts for local runs.
const db = await createDb(process.env, resolveRuntimeMode() === "production");
// Boot housekeeping must never take the whole function down: if the database
// is unreachable or unmigrated, /api/health reports degraded honestly instead
// of every route dying at import time with FUNCTION_INVOCATION_FAILED.
try {
  // Sessions created before expiry existed get the same 14-day lifetime from creation.
  await db.run("UPDATE sessions SET expires_at = created_at + interval '14 days' WHERE expires_at IS NULL");
  await db.run("DELETE FROM sessions WHERE expires_at <= now()");
} catch (err: any) {
  console.error("[db] boot housekeeping failed:", err?.code || err?.message || "unknown error");
}

// ─── Vault File Storage ───────────────────────────────────────────────────────
// S3-compatible object storage when AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID,
// AWS_SECRET_ACCESS_KEY, AWS_REGION and STORAGE_BUCKET are set (src/storage.ts).
// Without them, Vault files stay in documents.file_data as before.
const storage = createStorage(process.env);
const STORAGE_COLUMNS = await hasStorageColumns(db).catch(() => false);
if (storage && !STORAGE_COLUMNS) {
  console.error("⚠️  Object storage is configured but documents.storage_key is missing. Run `npm run migrate`. Until then Vault files stay in the database.");
} else if (!storage && resolveRuntimeMode() === "production") {
  console.warn("⚠️  Object storage is not configured (AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, STORAGE_BUCKET). Vault files are stored in the database.");
}

// ─── Password Hashing ─────────────────────────────────────────────────────────
const hashPassword = (password: string): string => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
};

const verifyPassword = (password: string, stored: string): boolean => {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  try {
    const hashBuffer = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(hashBuffer, Buffer.from(hash, "hex"));
  } catch { return false; }
};

// ─── Peer Match Score ──────────────────────────────────────────────────────────
function calcMatchScore(a: any, b: any): number {
  let score = 0;
  if (a.facility && b.facility && a.facility === b.facility) score += 30;
  if (a.location && b.location && a.location === b.location) score += 20;
  if (a.recovery_stage && b.recovery_stage && a.recovery_stage === b.recovery_stage) score += 25;
  try {
    const ai = JSON.parse(a.interests || "[]");
    const bi = JSON.parse(b.interests || "[]");
    const common = ai.filter((x: string) => bi.includes(x)).length;
    score += common * 10;
  } catch (_) {}
  return Math.min(score, 100);
}

// ─── Award Achievement Helper ──────────────────────────────────────────────────
async function awardAchievement(userId: string, badge: string, label: string) {
  try {
    const exists = (await db.get("SELECT id FROM achievements WHERE user_id = ? AND badge = ?", [userId, badge]));
    if (!exists) {
      (await db.run("INSERT INTO achievements (id, user_id, badge, label) VALUES (?, ?, ?, ?)", [crypto.randomUUID(), userId, badge, label]));
    }
  } catch (_) {}
}

// ─── Server ───────────────────────────────────────────────────────────────────
// Vercel imports this module and serves /api/* through api/index.ts, with the
// built client on its CDN. Everywhere else (npm start, Docker, Render) this
// file is the entrypoint and listens on PORT itself.
const ON_VERCEL = Boolean(process.env.VERCEL);

async function createApp() {
  const app = express();
  // Express 5 forwards a rejected promise from an async handler to next(err),
  // so failed queries reach the JSON error handler below.
  // Production unless explicitly asked otherwise (see src/server-runtime.ts).
  const RUNTIME_MODE = resolveRuntimeMode();
  const SESSION_TTL_DAYS = Math.max(1, Number(process.env.SESSION_TTL_DAYS) || 14);
  const EXPOSE_RESET_TOKEN = shouldExposeResetToken(RUNTIME_MODE);
  if (EXPOSE_RESET_TOKEN) {
    console.warn("⚠️  DEV ONLY: password-reset tokens are returned in API responses. Never run a real deployment like this.");
  }

  // Behind a host's load balancer (Render, Railway, Fly, Vercel) every request
  // arrives from the proxy's IP. Trust one hop so req.ip is the real visitor
  // and the rate limiter doesn't lock every user out together.
  app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));

  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  // Vault uploads carry base64 files (up to 10 MB of file), so only that route gets a large body.
  app.use("/api/documents", express.json({ limit: "15mb" }));
  app.use(express.json({ limit: "1mb" }));

  // ─── Hardened security headers (CSP on) ──────────────────────────────────────
  // In development, Vite injects an inline React Refresh preamble and opens an
  // HMR websocket, so script-src/connect-src must be relaxed there or the app
  // renders a blank page. Production keeps the strict policy.
  // Uses RUNTIME_MODE (production unless `--dev` or NODE_ENV=development/test),
  // so a host that runs `npm start` with no NODE_ENV keeps the strict policy.
  const isDev = RUNTIME_MODE !== "production";
  app.use(helmet.contentSecurityPolicy({
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": isDev ? ["'self'", "'unsafe-inline'"] : ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "data:", "https:"],
      "connect-src": isDev ? ["'self'", "ws:"] : ["'self'"],
      "object-src": ["'none'"],
      "frame-ancestors": ["'none'"],
    },
  }));

  // ─── Recursive body sanitiser (strips HTML/JS from all string fields) ────────
  const sanitiseBody = (req: any, _res: any, next: any) => {
    const walk = (v: any): any => {
      if (typeof v === "string") return sanitise(v, 50000);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        for (const k of Object.keys(v)) v[k] = walk(v[k]);
        return v;
      }
      return v;
    };
    if (req.body && typeof req.body === "object") {
      // A Vault upload's file_data is base64, checked by src/documents.ts. The
      // text sanitiser would cut it at 50,000 characters and could strip parts
      // of it (for example "onAB=" looks like an event handler), so it skips it.
      const fileData = String(req.path || "").startsWith("/api/documents") ? req.body.file_data : undefined;
      walk(req.body);
      if (typeof fileData === "string") req.body.file_data = fileData;
    }
    next();
  };
  app.use(sanitiseBody);

  // ─── Server-side rate limiter (real, non-bypassable) ─────────────────────────
  const rateLimit = (action: RateAction) => (req: any, res: any, next: any) => {
    // Login is keyed by IP + username so one attacker can't lock a user out
    // from every device, and one shared IP can't lock out everyone.
    const who = action === "login"
      ? `${req.ip}:${String(req.body?.username ?? "").trim().toLowerCase()}`
      : (req.userId || req.ip || "anon");
    const id = who;
    const r = checkRate(action, String(id));
    if (!r.ok) return res.status(429).json({ error: `Too many requests. Try again in ${r.resetIn}s.` });
    next();
  };

  // ─── Content moderation guard for user-generated text ────────────────────────
  const moderateField = (field: string) => (req: any, res: any, next: any) => {
    const text = req.body?.[field];
    if (typeof text === "string") {
      const m = moderate(text);
      if (m.action === "block") return res.status(422).json({ error: "Message blocked: prohibited content." });
    }
    next();
  };

  // ─── Auth Middleware ─────────────────────────────────────────────────────────
  const requireAuth = async (req: any, res: any, next: any) => {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).json({ error: "No token" });
    const session = (await db.get("SELECT user_id FROM sessions WHERE token = ? AND (expires_at IS NULL OR expires_at > now())", [token])) as any;
    if (!session) return res.status(401).json({ error: "Session expired. Please sign in again." });
    const user = (await db.get("SELECT is_suspended FROM users WHERE id = ?", [session.user_id])) as any;
    if (user?.is_suspended === 1) return res.status(403).json({ error: "Account suspended" });
    req.userId = session.user_id;
    next();
  };

  const requireRole = (roles: string[]) => async (req: any, res: any, next: any) => {
    const user = (await db.get("SELECT role, is_admin FROM users WHERE id = ?", [req.userId])) as any;
    if (!roles.includes(effectiveRole(user))) return res.status(403).json({ error: "Forbidden" });
    next();
  };

  // ─── Health ──────────────────────────────────────────────────────────────────
  app.get("/api/health", async (_, res) => {
    try {
      await Promise.race([
        db.get("SELECT 1 AS ok"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("db health timeout")), 5000)),
      ]);
      res.json({ status: "ok", database: true, dbKind: db.kind, ts: Date.now() });
    } catch {
      res.status(503).json({ status: "degraded", database: false, dbKind: db.kind, ts: Date.now() });
    }
  });

  // ─── Auth Routes ─────────────────────────────────────────────────────────────
  app.post("/api/auth/register", rateLimit("register"), async (req, res) => {
    const { username, email, password, facility, location, bio, recovery_stage, interests } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Username and password required" });
    if (email && !isValidEmail(email)) return res.status(400).json({ error: "Invalid email format" });
    if (String(password).length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
    try {
      const id = crypto.randomUUID();
      const avatarColors = ['#4F46E5','#7C3AED','#DB2777','#DC2626','#D97706','#059669','#0284C7'];
      const color = avatarColors[Math.floor(Math.random() * avatarColors.length)];
      (await db.run("INSERT INTO users (id, username, email, password, facility, location, bio, recovery_stage, interests, avatar_color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [id, username, email || null, hashPassword(password), facility || null, location || null, bio || null, recovery_stage || 'early', JSON.stringify(interests || []), color]));
      const token = crypto.randomUUID();
      (await db.run(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, now() + make_interval(days => ?))`, [token, id, SESSION_TTL_DAYS]));
      await awardAchievement(id, "welcome", "Welcome to New Horizon");
      const user = (await db.get("SELECT id, username, email, facility, location, bio, role, is_admin, is_mentor, is_verified, recovery_stage, interests, avatar_color FROM users WHERE id = ?", [id]));
      res.json({ token, user });
    } catch (e: any) {
      res.status(400).json({ error: isUniqueViolation(e) ? "Username or email already taken" : "Registration failed" });
    }
  });

  app.post("/api/auth/login", rateLimit("login"), async (req, res) => {
    const { username, password } = req.body;
    const user = (await db.get("SELECT * FROM users WHERE username = ?", [username])) as any;
    if (!user || !verifyPassword(password, user.password)) return res.status(401).json({ error: "Invalid credentials" });
    if (user.is_suspended === 1) return res.status(403).json({ error: "Account suspended" });
    const token = crypto.randomUUID();
    (await db.run(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, now() + make_interval(days => ?))`, [token, user.id, SESSION_TTL_DAYS]));
    const safeUser = { id: user.id, username: user.username, email: user.email, facility: user.facility, location: user.location, bio: user.bio, role: user.is_admin === 1 ? "super_admin" : user.role, is_admin: user.is_admin, is_mentor: user.is_mentor, is_verified: user.is_verified, recovery_stage: user.recovery_stage, interests: user.interests, avatar_color: user.avatar_color };
    res.json({ token, user: safeUser });
  });

  app.get("/api/auth/me", requireAuth, async (req: any, res) => {
    const user = (await db.get("SELECT id, username, email, facility, location, bio, role, is_admin, is_mentor, is_verified, recovery_stage, interests, avatar_color FROM users WHERE id = ?", [req.userId])) as any;
    if (!user) return res.status(404).json({ error: "User not found" });
    user.role = user.is_admin === 1 ? "super_admin" : user.role;
    res.json({ user });
  });

  app.post("/api/auth/logout", requireAuth, async (req: any, res) => {
    const token = req.headers.authorization?.split(" ")[1];
    (await db.run("DELETE FROM sessions WHERE token = ?", [token]));
    res.json({ success: true });
  });

  app.post("/api/auth/forgot-password", rateLimit("passwordReset"), async (req, res) => {
    const { email } = req.body;
    const user = (await db.get("SELECT id FROM users WHERE email = ?", [email])) as any;
    if (user) {
      const resetToken = crypto.randomBytes(32).toString("hex");
      const expires = new Date(Date.now() + 3600000).toISOString();
      (await db.run("DELETE FROM password_resets WHERE user_id = ?", [user.id]));
      (await db.run("INSERT INTO password_resets (token, user_id, expires_at) VALUES (?, ?, ?)", [resetToken, user.id, expires]));
      // There is no email provider wired up yet. The raw token is a full
      // account-takeover credential, so it is only returned when a developer
      // explicitly opts in outside production (npm run dev does this).
      res.json(forgotPasswordResponse(resetToken, EXPOSE_RESET_TOKEN));
    } else {
      res.json(forgotPasswordResponse(null, EXPOSE_RESET_TOKEN));
    }
  });

  app.post("/api/auth/reset-password", rateLimit("passwordReset"), async (req, res) => {
    const { token, newPassword } = req.body;
    if (typeof newPassword !== "string" || newPassword.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
    const reset = (await db.get("SELECT user_id, expires_at FROM password_resets WHERE token = ?", [token])) as any;
    if (!reset) return res.status(400).json({ error: "Invalid token" });
    if (new Date(reset.expires_at) < new Date()) {
      (await db.run("DELETE FROM password_resets WHERE token = ?", [token]));
      return res.status(400).json({ error: "Token expired" });
    }
    (await db.run("UPDATE users SET password = ? WHERE id = ?", [hashPassword(newPassword), reset.user_id]));
    (await db.run("DELETE FROM password_resets WHERE token = ?", [token]));
    (await db.run("DELETE FROM sessions WHERE user_id = ?", [reset.user_id]));
    res.json({ success: true });
  });

  // ─── Users ───────────────────────────────────────────────────────────────────
  app.get("/api/users", requireAuth, async (req: any, res) => {
    const blocked = (await db.all("SELECT blocked_id FROM blocked_users WHERE blocker_id = ?", [req.userId])).map((r: any) => r.blocked_id);
    const users = (await db.all("SELECT id, username, facility, location, bio, is_mentor, is_verified, is_admin, role, hide_location, hide_history, recovery_stage, interests, avatar_color FROM users WHERE id != ?", [req.userId]));
    const result = users
      .filter((u: any) => !blocked.includes(u.id))
      .map((u: any) => ({
        id: u.id,
        name: u.username,
        bio: u.bio,
        is_mentor: u.is_mentor,
        is_verified: u.is_verified,
        is_admin: u.is_admin,
        role: u.is_admin === 1 ? "super_admin" : u.role,
        recovery_stage: u.recovery_stage,
        interests: u.interests,
        avatar_color: u.avatar_color,
        history: u.hide_history ? "Hidden" : u.facility,
        location: u.hide_location ? "Hidden" : u.location,
      }));
    res.json(result);
  });

  app.get("/api/users/profile", requireAuth, async (req: any, res) => {
    const user = (await db.get("SELECT id, username, email, facility, location, bio, is_mentor, is_verified, is_admin, role, hide_location, hide_history, recovery_stage, interests, avatar_color FROM users WHERE id = ?", [req.userId])) as any;
    if (!user) return res.status(404).json({ error: "Not found" });
    user.role = user.is_admin === 1 ? "super_admin" : user.role;
    res.json(user);
  });

  app.put("/api/users/profile", requireAuth, async (req: any, res) => {
    const { bio, location, facility, hide_location, hide_history, is_mentor, recovery_stage, interests, avatar_color } = req.body;
    (await db.run("UPDATE users SET bio=?, location=?, facility=?, hide_location=?, hide_history=?, is_mentor=?, recovery_stage=?, interests=?, avatar_color=? WHERE id=?", [bio || null, location || null, facility || null,
      hide_location ? 1 : 0, hide_history ? 1 : 0, is_mentor ? 1 : 0,
      recovery_stage || 'early', JSON.stringify(interests || []), avatar_color || '#4F46E5',
      req.userId]));
    res.json({ success: true });
  });

  // ─── Peer Matching (Feature 3) ────────────────────────────────────────────────
  app.get("/api/peer-matches", requireAuth, async (req: any, res) => {
    const me = (await db.get("SELECT * FROM users WHERE id = ?", [req.userId])) as any;
    const others = (await db.all("SELECT * FROM users WHERE id != ? AND is_suspended = 0", [req.userId])) as any[];
    const matches = others.map(u => ({ ...u, score: calcMatchScore(me, u) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(u => ({ id: u.id, name: u.username, bio: u.bio, score: u.score, recovery_stage: u.recovery_stage, interests: u.interests, avatar_color: u.avatar_color, is_verified: u.is_verified }));
    res.json(matches);
  });

  // ─── Anonymous content ────────────────────────────────────────────────────────
  // An anonymous post never leaves the API with its author's id or username,
  // not even to the author. `is_mine` tells the client which posts are yours.
  const ANON_COLOR = "#6B7280";
  const maskAuthor = (row: any, idKey: string, nameKey: string, viewerId: string) => {
    const is_mine = row[idKey] === viewerId;
    if (!row.is_anonymous) return { ...row, is_mine };
    return { ...row, [idKey]: null, [nameKey]: "Anonymous", avatar_color: ANON_COLOR, is_mine };
  };

  // ─── Blocking ─────────────────────────────────────────────────────────────────
  // A block works both ways: neither person can message, kite or request
  // mentorship from the other.
  const isBlocked = async (a: string, b: string) => !!(await db.get(
    "SELECT 1 FROM blocked_users WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
    [a, b, b, a]));

  // ─── Groups (Feature 2) ───────────────────────────────────────────────────────
  // Private groups are invisible and closed to non-members. Members join a
  // private group only when its creator invites them by username.
  const isMember = async (groupId: string, userId: string) =>
    !!(await db.get("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?", [groupId, userId]));

  // A group the viewer may read and post in: any public group, or a private
  // one they belong to. Private groups answer 404 to outsiders, so their
  // existence isn't revealed.
  async function openGroup(groupId: string, userId: string) {
    const g = (await db.get("SELECT id, name, created_by, is_private FROM groups WHERE id = ?", [groupId])) as any;
    if (!g) return null;
    if (g.is_private && !(await isMember(groupId, userId))) return null;
    return g;
  }

  app.get("/api/groups", requireAuth, async (req: any, res) => {
    const groups = (await db.all(`
      SELECT g.*, COUNT(gm.user_id) as member_count,
             u.username as creator_name,
             EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?) as is_member
      FROM groups g
      LEFT JOIN group_members gm ON gm.group_id = g.id
      JOIN users u ON u.id = g.created_by
      GROUP BY g.id, u.username ORDER BY g.created_at DESC
    `, [req.userId])) as any[];
    res.json(groups
      .filter((g) => !g.is_private || g.is_member)
      .map((g) => ({ ...g, is_member: !!g.is_member, is_owner: g.created_by === req.userId })));
  });

  app.post("/api/groups", requireAuth, async (req: any, res) => {
    const { name, description, category, is_private } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO groups (id, name, description, category, created_by, is_private) VALUES (?, ?, ?, ?, ?, ?)", [id, name, description || null, category || 'general', req.userId, is_private ? 1 : 0]));
    (await db.run("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", [id, req.userId]));
    res.json({ success: true, id });
  });

  app.post("/api/groups/:id/join", requireAuth, async (req: any, res) => {
    const g = (await db.get("SELECT is_private FROM groups WHERE id = ?", [req.params.id])) as any;
    if (!g || (g.is_private && !(await isMember(req.params.id, req.userId)))) {
      return res.status(404).json({ error: "Group not found" });
    }
    try {
      (await db.run("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", [req.params.id, req.userId]));
      await awardAchievement(req.userId, "community", "Joined a Community Group");
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // already a member
    }
    res.json({ success: true });
  });

  // The creator of a private group adds members by username.
  app.post("/api/groups/:id/invite", requireAuth, rateLimit("write"), async (req: any, res) => {
    const g = (await db.get("SELECT id, name, created_by, is_private FROM groups WHERE id = ?", [req.params.id])) as any;
    if (!g || (g.is_private && !(await isMember(g.id, req.userId)))) return res.status(404).json({ error: "Group not found" });
    if (g.created_by !== req.userId) return res.status(403).json({ error: "Only the group's creator can invite people." });
    const username = String(req.body?.username ?? "").trim();
    const invitee = username ? ((await db.get("SELECT id FROM users WHERE lower(username) = lower(?)", [username])) as any) : null;
    // Same answer for "no such member" and "they blocked you", so blocks stay private.
    if (!invitee || (await isBlocked(req.userId, invitee.id))) return res.status(404).json({ error: "No member with that username." });
    try {
      (await db.run("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)", [g.id, invitee.id]));
    } catch (e) {
      if (isUniqueViolation(e)) return res.json({ success: true, already_member: true });
      throw e;
    }
    (await db.run("INSERT INTO notifications (id, user_id, type, content, link) VALUES (?, ?, ?, ?, ?)", [crypto.randomUUID(), invitee.id, "group", `You were added to the group "${g.name}".`, "groups"]));
    res.json({ success: true });
  });

  app.delete("/api/groups/:id/leave", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  app.get("/api/groups/:id/messages", requireAuth, async (req: any, res) => {
    if (!(await openGroup(req.params.id, req.userId))) return res.status(404).json({ error: "Group not found" });
    // Messages from people the viewer blocked are hidden, anonymous ones included.
    const msgs = (await db.all(`
      SELECT gm.*, u.username as sender_name, u.avatar_color
      FROM group_messages gm
      JOIN users u ON u.id = gm.sender_id
      WHERE gm.group_id = ?
        AND gm.sender_id NOT IN (SELECT blocked_id FROM blocked_users WHERE blocker_id = ?)
      ORDER BY gm.timestamp ASC LIMIT 100
    `, [req.params.id, req.userId]));
    res.json(msgs.map((m: any) => maskAuthor(m, "sender_id", "sender_name", req.userId)));
  });

  app.post("/api/groups/:id/messages", requireAuth, rateLimit("message"), moderateField("content"), async (req: any, res) => {
    if (!(await openGroup(req.params.id, req.userId))) return res.status(404).json({ error: "Group not found" });
    const { content, is_anonymous } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO group_messages (id, group_id, sender_id, content, is_anonymous) VALUES (?, ?, ?, ?, ?)", [id, req.params.id, req.userId, content, is_anonymous ? 1 : 0]));
    res.json({ success: true, id });
  });

  // ─── Kites / DMs (Feature 5) ──────────────────────────────────────────────────
  // kites.is_anonymous: 0 = a normal kite; 1 = sent anonymously; 2 = the
  // receiver's reply inside an anonymous conversation. The receiver of an
  // anonymous kite sees it in its own conversation, keyed "anon:<first kite id>",
  // so neither the sender's id nor their name ever reaches them. The anonymous
  // sender sees the whole exchange in their normal conversation with the receiver.
  const KITE_ANON = 1;
  const KITE_ANON_REPLY = 2;
  const anonKey = (kiteId: string) => `anon:${kiteId}`;

  // Which conversation a kite belongs to, as the viewer sees it.
  const isAnonForViewer = (k: any, viewerId: string) =>
    (k.receiver_id === viewerId && k.is_anonymous === KITE_ANON) ||
    (k.sender_id === viewerId && k.is_anonymous === KITE_ANON_REPLY);

  // The stable key of each anonymous conversation the viewer received, by sender.
  async function anonKeysFor(viewerId: string): Promise<Map<string, string>> {
    const rows = (await db.all(`
      SELECT DISTINCT ON (sender_id) sender_id, id
      FROM kites WHERE receiver_id = ? AND is_anonymous = ?
      ORDER BY sender_id, "timestamp", id
    `, [viewerId, KITE_ANON])) as any[];
    return new Map(rows.map((r) => [r.sender_id, anonKey(r.id)]));
  }

  // Resolve "anon:<kite id>" to the hidden sender, only for that kite's receiver.
  async function anonSender(key: string, viewerId: string): Promise<string | null> {
    if (!key.startsWith("anon:")) return null;
    const k = (await db.get("SELECT sender_id FROM kites WHERE id = ? AND receiver_id = ? AND is_anonymous = ?", [key.slice(5), viewerId, KITE_ANON])) as any;
    return k?.sender_id ?? null;
  }

  app.get("/api/kites/conversations", requireAuth, async (req: any, res) => {
    const me = req.userId;
    const kites = (await db.all(`
      SELECT k.*, u.username AS other_name, u.avatar_color AS other_avatar
      FROM kites k
      JOIN users u ON u.id = CASE WHEN k.sender_id = ? THEN k.receiver_id ELSE k.sender_id END
      WHERE k.sender_id = ? OR k.receiver_id = ?
      ORDER BY k."timestamp" DESC
    `, [me, me, me])) as any[];
    const keys = await anonKeysFor(me);
    // Conversations with people you blocked drop out of your list.
    const iBlocked = new Set(((await db.all("SELECT blocked_id FROM blocked_users WHERE blocker_id = ?", [me])) as any[]).map((r) => r.blocked_id));
    const convos = new Map<string, any>();
    for (const k of kites) {
      const otherId = k.sender_id === me ? k.receiver_id : k.sender_id;
      const anon = isAnonForViewer(k, me);
      const key = anon ? keys.get(otherId) : otherId;
      if (!key || iBlocked.has(otherId)) continue;
      let c = convos.get(key);
      if (!c) {
        // Rows arrive newest first, so the first kite seen is the latest.
        c = anon
          ? { other_user_id: key, other_user_name: "Anonymous", avatar_color: ANON_COLOR, is_anonymous_thread: true }
          : { other_user_id: otherId, other_user_name: k.other_name, avatar_color: k.other_avatar, is_anonymous_thread: false };
        Object.assign(c, { last_message: k.content, last_message_time: k.timestamp, unread: 0 });
        convos.set(key, c);
      }
      if (k.receiver_id === me && k.is_read === 0) c.unread++;
    }
    res.json([...convos.values()]);
  });

  app.get("/api/kites/thread/:otherId", requireAuth, async (req: any, res) => {
    const me = req.userId;
    const hidden = await anonSender(req.params.otherId, me);
    if (req.params.otherId.startsWith("anon:") && !hidden) return res.status(404).json({ error: "Not found" });
    const otherId = hidden ?? req.params.otherId;
    const rows = (await db.all(`
      SELECT k.*, u.username AS sender_name, u.avatar_color
      FROM kites k JOIN users u ON k.sender_id = u.id
      WHERE (k.sender_id = ? AND k.receiver_id = ?) OR (k.sender_id = ? AND k.receiver_id = ?)
      ORDER BY k."timestamp" ASC
    `, [me, otherId, otherId, me])) as any[];
    const inThread = rows.filter((k) => isAnonForViewer(k, me) === !!hidden);
    const unreadIds = inThread.filter((k) => k.receiver_id === me && k.is_read === 0).map((k) => k.id);
    for (const id of unreadIds) await db.run("UPDATE kites SET is_read = 1 WHERE id = ?", [id]);
    res.json(inThread.map((k) => {
      const is_mine = k.sender_id === me;
      // is_anonymous here means "shown to you as Anonymous".
      if (hidden) {
        return is_mine
          ? { ...k, sender_id: null, receiver_id: null, is_anonymous: 0, is_mine }
          : { ...k, sender_id: null, receiver_id: null, sender_name: "Anonymous", avatar_color: ANON_COLOR, is_anonymous: 1, is_mine };
      }
      return { ...k, is_anonymous: k.is_anonymous === KITE_ANON ? 1 : 0, is_mine };
    }));
  });

  app.post("/api/kites", requireAuth, rateLimit("message"), moderateField("content"), async (req: any, res) => {
    const { receiverId, content, is_anonymous } = req.body;
    if (typeof receiverId !== "string" || !receiverId) return res.status(400).json({ error: "receiverId is required" });
    const sender = (await db.get("SELECT username FROM users WHERE id = ?", [req.userId])) as any;
    const id = crypto.randomUUID();
    // Replying inside an anonymous conversation: deliver to the hidden sender.
    const hidden = await anonSender(receiverId, req.userId);
    if (receiverId.startsWith("anon:")) {
      if (!hidden) return res.status(404).json({ error: "Conversation not found" });
      if (await isBlocked(req.userId, hidden)) return res.status(403).json({ error: "You can't message this member." });
      (await db.run("INSERT INTO kites (id, sender_id, receiver_id, content, is_anonymous) VALUES (?, ?, ?, ?, ?)", [id, req.userId, hidden, content, KITE_ANON_REPLY]));
      (await db.run("INSERT INTO notifications (id, user_id, type, content, link) VALUES (?, ?, ?, ?, ?)", [crypto.randomUUID(), hidden, "kite", `${sender.username} replied to your anonymous kite.`, "kites"]));
      return res.json({ success: true, id });
    }
    const receiver = await db.get("SELECT id FROM users WHERE id = ?", [receiverId]);
    if (!receiver) return res.status(404).json({ error: "That member doesn't exist" });
    if (receiverId === req.userId) return res.status(400).json({ error: "You can't send a kite to yourself." });
    if (await isBlocked(req.userId, receiverId)) return res.status(403).json({ error: "You can't message this member." });
    (await db.run("INSERT INTO kites (id, sender_id, receiver_id, content, is_anonymous) VALUES (?, ?, ?, ?, ?)", [id, req.userId, receiverId, content, is_anonymous ? KITE_ANON : 0]));
    (await db.run("INSERT INTO notifications (id, user_id, type, content, link) VALUES (?, ?, ?, ?, ?)", [crypto.randomUUID(), receiverId, "kite", `${is_anonymous ? "Someone" : sender.username} sent you a kite.`, "kites"]));
    res.json({ success: true, id });
  });

  // ─── Forum / Threads ───────────────────────────────────────────────────────────
  app.get("/api/threads", requireAuth, async (req: any, res) => {
    const category = (req.query as any).category;
    let rows: any[];
    if (category && category !== "all") {
      rows = (await db.all(`SELECT t.*, u.username as author_name, u.avatar_color, (SELECT COUNT(*) FROM replies WHERE thread_id = t.id) as reply_count FROM threads t JOIN users u ON t.author_id = u.id WHERE t.is_flagged = 0 AND t.category = ? ORDER BY t.created_at DESC`, [category]));
    } else {
      rows = (await db.all(`SELECT t.*, u.username as author_name, u.avatar_color, (SELECT COUNT(*) FROM replies WHERE thread_id = t.id) as reply_count FROM threads t JOIN users u ON t.author_id = u.id WHERE t.is_flagged = 0 ORDER BY t.created_at DESC`));
    }
    res.json(rows.map((r: any) => maskAuthor(r, "author_id", "author_name", req.userId)));
  });

  app.post("/api/threads", requireAuth, rateLimit("post"), moderateField("content"), async (req: any, res) => {
    const { title, content, category, is_anonymous } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO threads (id, author_id, title, content, category, is_anonymous) VALUES (?, ?, ?, ?, ?, ?)", [id, req.userId, title, content, category || "general", is_anonymous ? 1 : 0]));
    await awardAchievement(req.userId, "first_post", "First Forum Post");
    res.json({ success: true, id });
  });

  app.get("/api/threads/:id/replies", requireAuth, async (req: any, res) => {
    const replies = (await db.all(`SELECT r.*, u.username as author_name, u.avatar_color FROM replies r JOIN users u ON r.author_id = u.id WHERE r.thread_id = ? AND r.is_flagged = 0 ORDER BY r.created_at ASC`, [req.params.id]));
    res.json(replies.map((r: any) => maskAuthor(r, "author_id", "author_name", req.userId)));
  });

  app.post("/api/threads/:id/replies", requireAuth, rateLimit("post"), moderateField("content"), async (req: any, res) => {
    const { content, is_anonymous } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO replies (id, thread_id, author_id, content, is_anonymous) VALUES (?, ?, ?, ?, ?)", [id, req.params.id, req.userId, content, is_anonymous ? 1 : 0]));
    res.json({ success: true, id });
  });

  // ─── Check-ins (Feature 8) ────────────────────────────────────────────────────
  app.get("/api/checkins", requireAuth, async (req: any, res) => {
    const checkins = (await db.all("SELECT * FROM checkins WHERE user_id = ? ORDER BY date DESC LIMIT 30", [req.userId]));
    res.json(checkins);
  });

  app.post("/api/checkins", requireAuth, async (req: any, res) => {
    const { mood, note, date } = req.body;
    const today = date || new Date().toISOString().split("T")[0];
    const existing = (await db.get("SELECT id FROM checkins WHERE user_id = ? AND date = ?", [req.userId, today]));
    if (existing) {
      (await db.run("UPDATE checkins SET mood = ?, note = ? WHERE user_id = ? AND date = ?", [mood, note || null, req.userId, today]));
    } else {
      (await db.run("INSERT INTO checkins (id, user_id, mood, note, date) VALUES (?, ?, ?, ?, ?)", [crypto.randomUUID(), req.userId, mood, note || null, today]));
    }
    const count = ((await db.get("SELECT COUNT(*) as c FROM checkins WHERE user_id = ?", [req.userId])) as any).c;
    if (count === 7) await awardAchievement(req.userId, "checkin_7", "7-Day Check-in Streak");
    if (count === 30) await awardAchievement(req.userId, "checkin_30", "30-Day Check-in Streak");
    res.json({ success: true });
  });

  // ─── Journal (Feature 9) ──────────────────────────────────────────────────────
  app.get("/api/journal", requireAuth, async (req: any, res) => {
    const entries = (await db.all("SELECT id, title, content, is_shared, created_at FROM journal_entries WHERE user_id = ? ORDER BY created_at DESC", [req.userId]));
    res.json(entries);
  });

  app.post("/api/journal", requireAuth, async (req: any, res) => {
    const { title, content, is_shared } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO journal_entries (id, user_id, title, content, is_shared) VALUES (?, ?, ?, ?, ?)", [id, req.userId, title || null, content, is_shared ? 1 : 0]));
    await awardAchievement(req.userId, "journaler", "Started Journaling");
    res.json({ success: true, id });
  });

  app.put("/api/journal/:id", requireAuth, async (req: any, res) => {
    const { title, content, is_shared } = req.body;
    (await db.run("UPDATE journal_entries SET title=?, content=?, is_shared=? WHERE id=? AND user_id=?", [title || null, content, is_shared ? 1 : 0, req.params.id, req.userId]));
    res.json({ success: true });
  });

  app.delete("/api/journal/:id", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM journal_entries WHERE id = ? AND user_id = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  // ─── Success Stories (Feature 25) ─────────────────────────────────────────────
  app.get("/api/success-stories", requireAuth, async (req: any, res) => {
    const stories = (await db.all(`
      SELECT s.*, u.username as author_name, u.avatar_color
      FROM success_stories s JOIN users u ON s.user_id = u.id
      ORDER BY s.upvotes DESC, s.created_at DESC
    `));
    res.json(stories.map((s: any) => maskAuthor(s, "user_id", "author_name", req.userId)));
  });

  app.post("/api/success-stories", requireAuth, async (req: any, res) => {
    const { title, content, is_anonymous } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO success_stories (id, user_id, title, content, is_anonymous) VALUES (?, ?, ?, ?, ?)", [id, req.userId, title, content, is_anonymous ? 1 : 0]));
    await awardAchievement(req.userId, "success_story", "Shared a Success Story");
    res.json({ success: true, id });
  });

  app.put("/api/success-stories/:id/upvote", requireAuth, async (req: any, res) => {
    (await db.run("UPDATE success_stories SET upvotes = upvotes + 1 WHERE id = ?", [req.params.id]));
    res.json({ success: true });
  });

  // ─── Achievements / Badges (Feature 22) ───────────────────────────────────────
  app.get("/api/achievements", requireAuth, async (req: any, res) => {
    const mine = (await db.all("SELECT * FROM achievements WHERE user_id = ? ORDER BY earned_at DESC", [req.userId]));
    res.json(mine);
  });

  // ─── Jobs (Feature 13) ────────────────────────────────────────────────────────
  app.get("/api/jobs", requireAuth, async (req: any, res) => {
    const { category, felony_friendly } = req.query as any;
    let q = "SELECT j.*, u.username as posted_by_name FROM jobs j JOIN users u ON j.posted_by = u.id WHERE 1=1";
    const params: any[] = [];
    if (category && category !== "all") { q += " AND j.category = ?"; params.push(category); }
    if (felony_friendly === "1") { q += " AND j.is_felony_friendly = 1"; }
    q += " ORDER BY j.created_at DESC";
    res.json((await db.all(q, params)));
  });

  app.post("/api/jobs", requireAuth, async (req: any, res) => {
    const { title, company, location, description, is_felony_friendly, salary_range, support_level, category } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO jobs (id, title, company, location, description, is_felony_friendly, salary_range, support_level, category, posted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [id, title, company, location || null, description || null, is_felony_friendly ? 1 : 0,
      salary_range || null, support_level || 'medium', category || 'general', req.userId]));
    res.json({ success: true, id });
  });

  app.delete("/api/jobs/:id", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM jobs WHERE id = ? AND posted_by = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  // ─── Job Applications (Feature 13) ────────────────────────────────────────────
  app.get("/api/job-applications", requireAuth, async (req: any, res) => {
    res.json((await db.all("SELECT * FROM job_applications WHERE user_id = ? ORDER BY created_at DESC", [req.userId])));
  });

  app.post("/api/job-applications", requireAuth, async (req: any, res) => {
    const { company, position, date_applied, status, notes } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO job_applications (id, user_id, company, position, date_applied, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, req.userId, company, position, date_applied || null, status || 'applied', notes || null]));
    await awardAchievement(req.userId, "job_seeker", "Applied to First Job");
    res.json({ success: true, id });
  });

  app.put("/api/job-applications/:id", requireAuth, async (req: any, res) => {
    const { company, position, date_applied, status, notes } = req.body;
    (await db.run("UPDATE job_applications SET company=?, position=?, date_applied=?, status=?, notes=? WHERE id=? AND user_id=?", [company, position, date_applied, status, notes, req.params.id, req.userId]));
    res.json({ success: true });
  });

  app.delete("/api/job-applications/:id", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM job_applications WHERE id = ? AND user_id = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  // ─── Legal Cases ──────────────────────────────────────────────────────────────
  app.get("/api/legal-cases", requireAuth, async (req: any, res) => {
    res.json((await db.all("SELECT * FROM legal_cases WHERE user_id = ? ORDER BY created_at DESC", [req.userId])));
  });

  app.post("/api/legal-cases", requireAuth, async (req: any, res) => {
    const { case_number, court, status, next_hearing_date, notes } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO legal_cases (id, user_id, case_number, court, status, next_hearing_date, notes) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, req.userId, case_number || null, court || null, status || 'active', next_hearing_date || null, notes || null]));
    res.json({ success: true, id });
  });

  app.put("/api/legal-cases/:id", requireAuth, async (req: any, res) => {
    const { case_number, court, status, next_hearing_date, notes } = req.body;
    (await db.run("UPDATE legal_cases SET case_number=?, court=?, status=?, next_hearing_date=?, notes=? WHERE id=? AND user_id=?", [case_number, court, status, next_hearing_date, notes, req.params.id, req.userId]));
    res.json({ success: true });
  });

  app.delete("/api/legal-cases/:id", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM legal_cases WHERE id = ? AND user_id = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  // ─── Mentorship ───────────────────────────────────────────────────────────────
  app.get("/api/mentors", requireAuth, async (req: any, res) => {
    const mentors = (await db.all(`
      SELECT id, username as name, bio, facility, location, avatar_color, is_verified FROM users
      WHERE is_mentor = 1 AND is_suspended = 0 AND id != ?
        AND id NOT IN (SELECT blocked_id FROM blocked_users WHERE blocker_id = ?)
        AND id NOT IN (SELECT blocker_id FROM blocked_users WHERE blocked_id = ?)
    `, [req.userId, req.userId, req.userId]));
    res.json(mentors);
  });

  app.post("/api/mentorships/request/:mentorId", requireAuth, async (req: any, res) => {
    const mentor = (await db.get("SELECT id FROM users WHERE id = ? AND is_mentor = 1", [req.params.mentorId])) as any;
    // Same answer for "not a mentor" and a block either way, so blocks stay private.
    if (!mentor || mentor.id === req.userId || (await isBlocked(req.userId, mentor.id))) return res.status(404).json({ error: "Mentor not found" });
    const existing = (await db.get("SELECT id FROM mentorships WHERE mentor_id = ? AND mentee_id = ? AND status != 'declined'", [req.params.mentorId, req.userId]));
    if (existing) return res.status(400).json({ error: "Request already exists" });
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO mentorships (id, mentor_id, mentee_id) VALUES (?, ?, ?)", [id, req.params.mentorId, req.userId]));
    const mentee = (await db.get("SELECT username FROM users WHERE id = ?", [req.userId])) as any;
    (await db.run("INSERT INTO notifications (id, user_id, type, content, link) VALUES (?, ?, ?, ?, ?)", [crypto.randomUUID(), req.params.mentorId, "mentorship", `${mentee.username} requested you as a mentor.`, "mentorship"]));
    res.json({ success: true });
  });

  app.get("/api/mentorships", requireAuth, async (req: any, res) => {
    const mentorships = (await db.all(`
      SELECT m.*, 
             mentor.username as mentor_name, mentor.avatar_color as mentor_avatar,
             mentee.username as mentee_name, mentee.avatar_color as mentee_avatar
      FROM mentorships m
      JOIN users mentor ON mentor.id = m.mentor_id
      JOIN users mentee ON mentee.id = m.mentee_id
      WHERE m.mentor_id = ? OR m.mentee_id = ?
      ORDER BY m.created_at DESC
    `, [req.userId, req.userId]));
    res.json(mentorships);
  });

  app.put("/api/mentorships/:id", requireAuth, async (req: any, res) => {
    const { status } = req.body;
    const m = (await db.get("SELECT * FROM mentorships WHERE id = ?", [req.params.id])) as any;
    // Same 404 for "missing" and "not yours", so ids can't be probed.
    if (!m || (m.mentor_id !== req.userId && m.mentee_id !== req.userId)) return res.status(404).json({ error: "Not found" });
    // Only the mentor answers a request; either side can complete an active one.
    const allowed =
      (req.userId === m.mentor_id && m.status === "pending" && (status === "active" || status === "declined")) ||
      (m.status === "active" && status === "completed");
    if (!allowed) return res.status(403).json({ error: "You can't make that change to this mentorship." });
    (await db.run("UPDATE mentorships SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [status, req.params.id]));
    if (status === 'active') await awardAchievement(m.mentee_id, "mentored", "Found a Mentor");
    res.json({ success: true });
  });

  app.put("/api/users/mentor-status", requireAuth, async (req: any, res) => {
    const user = (await db.get("SELECT is_mentor FROM users WHERE id = ?", [req.userId])) as any;
    const newStatus = user.is_mentor ? 0 : 1;
    (await db.run("UPDATE users SET is_mentor = ? WHERE id = ?", [newStatus, req.userId]));
    if (newStatus === 1) await awardAchievement(req.userId, "mentor", "Became a Mentor");
    res.json({ success: true, is_mentor: newStatus });
  });

  // ─── Notifications ────────────────────────────────────────────────────────────
  app.get("/api/notifications", requireAuth, async (req: any, res) => {
    const notifs = (await db.all("SELECT * FROM notifications WHERE user_id = ? ORDER BY timestamp DESC LIMIT 50", [req.userId]));
    res.json(notifs);
  });

  app.put("/api/notifications/:id/read", requireAuth, async (req: any, res) => {
    (await db.run("UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?", [req.params.id, req.userId]));
    res.json({ success: true });
  });

  app.put("/api/notifications/read-all", requireAuth, async (req: any, res) => {
    (await db.run("UPDATE notifications SET is_read = 1 WHERE user_id = ?", [req.userId]));
    res.json({ success: true });
  });

  // ─── Vault / Documents ────────────────────────────────────────────────────────
  // GET/POST /api/documents, GET /api/documents/:id/file, DELETE /api/documents/:id
  registerDocumentRoutes(app, {
    db,
    storage,
    storageColumns: STORAGE_COLUMNS,
    requireAuth,
    uploadLimit: rateLimit("write"),
    onUpload: (userId) => awardAchievement(userId, "vault_user", "Stored First Document"),
  });

  // ─── Housing ──────────────────────────────────────────────────────────────────
  app.get("/api/housing", requireAuth, async (_req, res) => {
    res.json((await db.all("SELECT h.*, u.username as posted_by_name FROM housing h JOIN users u ON h.posted_by = u.id ORDER BY h.created_at DESC")));
  });

  app.post("/api/housing", requireAuth, async (req: any, res) => {
    const { name, type, location, contact_info, description } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO housing (id, name, type, location, contact_info, description, posted_by) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, name, type || null, location || null, contact_info || null, description || null, req.userId]));
    res.json({ success: true, id });
  });

  // ─── Reports / Safety (Feature 24) ────────────────────────────────────────────
  app.post("/api/reports", requireAuth, rateLimit("report"), async (req: any, res) => {
    const { target_type, target_id, reason } = req.body;
    const id = crypto.randomUUID();
    (await db.run("INSERT INTO reports (id, reporter_id, target_type, target_id, reason) VALUES (?, ?, ?, ?, ?)", [id, req.userId, target_type, target_id, reason || null]));
    res.json({ success: true });
  });

  // ─── Block Users (Feature 24) ─────────────────────────────────────────────────
  // :userId can also be the key of an anonymous kite conversation
  // ("anon:<kite id>"), so a member can block someone they can't see.
  app.post("/api/block/:userId", requireAuth, async (req: any, res) => {
    const target = req.params.userId.startsWith("anon:")
      ? await anonSender(req.params.userId, req.userId)
      : ((await db.get("SELECT id FROM users WHERE id = ?", [req.params.userId])) as any)?.id;
    if (!target) return res.status(404).json({ error: "Not found" });
    if (target === req.userId) return res.status(400).json({ error: "You can't block yourself." });
    try {
      (await db.run("INSERT INTO blocked_users (blocker_id, blocked_id) VALUES (?, ?)", [req.userId, target]));
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // already blocked
    }
    res.json({ success: true });
  });

  app.delete("/api/block/:userId", requireAuth, async (req: any, res) => {
    (await db.run("DELETE FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?", [req.userId, req.params.userId]));
    res.json({ success: true });
  });

  // ─── Progress / Goals (Feature 20) ────────────────────────────────────────────
  app.get("/api/progress", requireAuth, async (req: any, res) => {
    const checkins = ((await db.get("SELECT COUNT(*) as c FROM checkins WHERE user_id = ?", [req.userId])) as any).c;
    const journalEntries = ((await db.get("SELECT COUNT(*) as c FROM journal_entries WHERE user_id = ?", [req.userId])) as any).c;
    const applications = ((await db.get("SELECT COUNT(*) as c FROM job_applications WHERE user_id = ?", [req.userId])) as any).c;
    const achievements = ((await db.get("SELECT COUNT(*) as c FROM achievements WHERE user_id = ?", [req.userId])) as any).c;
    const threads = ((await db.get("SELECT COUNT(*) as c FROM threads WHERE author_id = ?", [req.userId])) as any).c;
    res.json({ checkins, journal_entries: journalEntries, job_applications: applications, achievements, forum_posts: threads });
  });

  // ─── Admin Routes ─────────────────────────────────────────────────────────────
  app.get("/api/admin/users", requireAuth, requireRole(["admin", "super_admin", "moderator"]), async (_req, res) => {
    res.json((await db.all("SELECT id, username, email, role, is_admin, is_suspended, is_verified, is_mentor, created_at FROM users ORDER BY created_at DESC")));
  });

  // Admins can't act on themselves or on anyone of equal or higher rank, unless
  // they are a super admin acting on someone else. Every admin action is logged.
  const REPORT_STATUSES = ["pending", "reviewed", "resolved", "dismissed"];

  const logAdmin = (actorId: string, action: string, targetType: string, targetId: string, details?: string) =>
    db.run("INSERT INTO moderation_logs (id, moderator_id, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?)",
      [crypto.randomUUID(), actorId, action, targetType, targetId, details ?? null]);

  // Loads the target user and checks rank. Sends the error and returns null when refused.
  async function adminTarget(req: any, res: any) {
    const target = (await db.get("SELECT id, username, role, is_admin FROM users WHERE id = ?", [req.params.id])) as any;
    if (!target) { res.status(404).json({ error: "User not found" }); return null; }
    const actor = (await db.get("SELECT id, role, is_admin FROM users WHERE id = ?", [req.userId])) as any;
    const refusal = adminRefusal(actor, target);
    if (refusal) { res.status(403).json({ error: refusal }); return null; }
    return target;
  }

  app.put("/api/admin/users/:id/suspend", requireAuth, requireRole(["admin", "super_admin"]), async (req: any, res) => {
    const target = await adminTarget(req, res); if (!target) return;
    (await db.run("UPDATE users SET is_suspended = 1 WHERE id = ?", [target.id]));
    await logAdmin(req.userId, "suspend", "user", target.id);
    res.json({ success: true });
  });

  app.put("/api/admin/users/:id/unsuspend", requireAuth, requireRole(["admin", "super_admin"]), async (req: any, res) => {
    const target = await adminTarget(req, res); if (!target) return;
    (await db.run("UPDATE users SET is_suspended = 0 WHERE id = ?", [target.id]));
    await logAdmin(req.userId, "unsuspend", "user", target.id);
    res.json({ success: true });
  });

  app.put("/api/admin/users/:id/verify", requireAuth, requireRole(["admin", "super_admin"]), async (req: any, res) => {
    const target = await adminTarget(req, res); if (!target) return;
    (await db.run("UPDATE users SET is_verified = 1 WHERE id = ?", [target.id]));
    await logAdmin(req.userId, "verify", "user", target.id);
    res.json({ success: true });
  });

  app.put("/api/admin/users/:id/role", requireAuth, requireRole(["super_admin"]), async (req: any, res) => {
    const { role } = req.body;
    if (!isRole(role)) return res.status(400).json({ error: "Unknown role" });
    const target = await adminTarget(req, res); if (!target) return;
    (await db.run("UPDATE users SET role = ? WHERE id = ?", [role, target.id]));
    await logAdmin(req.userId, "role_change", "user", target.id, `${effectiveRole(target)} -> ${role}`);
    res.json({ success: true });
  });

  app.delete("/api/admin/users/:id", requireAuth, requireRole(["super_admin"]), async (req: any, res) => {
    const target = await adminTarget(req, res); if (!target) return;
    // Logged first and with the username, since the row is about to be gone.
    await logAdmin(req.userId, "delete_user", "user", target.id, target.username);
    // Their documents go with the row (ON DELETE CASCADE); their stored files go first.
    await removeMemberFiles(db, storage, STORAGE_COLUMNS, target.id);
    (await db.run("DELETE FROM users WHERE id = ?", [target.id]));
    res.json({ success: true });
  });

  app.get("/api/admin/reports", requireAuth, requireRole(["admin", "super_admin", "moderator"]), async (_req, res) => {
    res.json((await db.all("SELECT r.*, u.username as reporter_name FROM reports r JOIN users u ON r.reporter_id = u.id ORDER BY r.created_at DESC")));
  });

  app.put("/api/admin/reports/:id", requireAuth, requireRole(["admin", "super_admin", "moderator"]), async (req: any, res) => {
    const { status } = req.body;
    if (!REPORT_STATUSES.includes(status)) return res.status(400).json({ error: "Unknown status" });
    const report = await db.get("SELECT id FROM reports WHERE id = ?", [req.params.id]);
    if (!report) return res.status(404).json({ error: "Report not found" });
    (await db.run("UPDATE reports SET status = ? WHERE id = ?", [status, req.params.id]));
    await logAdmin(req.userId, "report_status", "report", req.params.id, status);
    res.json({ success: true });
  });

  app.put("/api/admin/threads/:id/flag", requireAuth, requireRole(["admin", "super_admin", "moderator"]), async (req: any, res) => {
    const thread = await db.get("SELECT id FROM threads WHERE id = ?", [req.params.id]);
    if (!thread) return res.status(404).json({ error: "Thread not found" });
    (await db.run("UPDATE threads SET is_flagged = 1 WHERE id = ?", [req.params.id]));
    await logAdmin(req.userId, "flag_thread", "thread", req.params.id);
    res.json({ success: true });
  });

  app.delete("/api/admin/posts/:id", requireAuth, requireRole(["moderator", "admin", "super_admin"]), async (req: any, res) => {
    const thread = (await db.get("SELECT id, title FROM threads WHERE id = ?", [req.params.id])) as any;
    if (!thread) return res.status(404).json({ error: "Thread not found" });
    await logAdmin(req.userId, "delete_thread", "thread", thread.id, thread.title);
    (await db.run("DELETE FROM replies WHERE thread_id = ?", [req.params.id]));
    (await db.run("DELETE FROM threads WHERE id = ?", [req.params.id]));
    res.json({ success: true });
  });

  // The audit trail, newest first, for admins.
  app.get("/api/admin/logs", requireAuth, requireRole(["admin", "super_admin"]), async (_req, res) => {
    res.json((await db.all(`
      SELECT l.*, u.username AS moderator_name FROM moderation_logs l
      JOIN users u ON u.id = l.moderator_id
      ORDER BY l."timestamp" DESC LIMIT 200
    `)));
  });

  // Oversized or malformed JSON bodies get a clear JSON error, not a stack trace.
  app.use((err: any, _req: any, res: any, next: any) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "That upload is too large." });
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request body." });
    if (String(_req.path || "").startsWith("/api")) {
      console.error("[api]", err);
      return res.status(500).json({ error: "Something went wrong." });
    }
    next(err);
  });

  // ─── Vite Dev / Static ────────────────────────────────────────────────────────
  if (isDev) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  } else if (!ON_VERCEL) {
    if (!fs.existsSync(path.join(__dirname, "dist", "index.html"))) {
      console.warn("⚠️  Production mode but dist/ is missing. Run `npm run build` first, or `npm run dev` for local development.");
    }
    app.use("/assets", express.static(path.join(__dirname, "dist", "assets"), { immutable: true, maxAge: "1y" }));
    app.use(express.static(path.join(__dirname, "dist"), { index: false }));
    app.get(/.*/, async (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  return app;
}

const app = await createApp();

const isEntrypoint = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
if (isEntrypoint) {
  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, "0.0.0.0", () => console.log(`✅ New Horizon running (${resolveRuntimeMode()}) → http://localhost:${PORT}`));
}

export default app;
