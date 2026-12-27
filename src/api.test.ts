// End-to-end check of the API on an in-memory Postgres (PGlite).
// Starts the real server.ts in production mode and calls each module's routes,
// so every converted query runs at least once against real Postgres.
// Run with: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3400 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${PORT}`;
let server: ChildProcess;
let log = "";

before(async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", DB_DRIVER: "pglite", PORT: String(PORT) };
  // Empty (not deleted) so the server's dotenv load cannot pull a real
  // DATABASE_URL in from a developer's .env file.
  env.DATABASE_URL = "";
  env.V2_DATABASE_URL = "";
  server = spawn(process.execPath, ["--import", "tsx", "server.ts"], { cwd: root, env });
  server.stdout?.on("data", (d) => (log += d));
  server.stderr?.on("data", (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${log}`);
});

after(() => {
  server?.kill();
});

async function call(method: string, url: string, token?: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data };
}

async function ok(method: string, url: string, token?: string, body?: unknown) {
  const r = await call(method, url, token, body);
  assert.ok(r.status < 300, `${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}\n${log.slice(-2000)}`);
  return r.data;
}

test("every module works on Postgres", async () => {
  // Auth
  const a = await ok("POST", "/api/auth/register", undefined, { username: "alex", email: "alex@example.com", password: "password-1", facility: "North", location: "Denver", interests: ["art"] });
  const b = await ok("POST", "/api/auth/register", undefined, { username: "blair", email: "blair@example.com", password: "password-2", facility: "North", location: "Denver", interests: ["art"] });
  const dup = await call("POST", "/api/auth/register", undefined, { username: "alex", password: "password-3" });
  assert.equal(dup.status, 400);
  assert.equal(dup.data.error, "Username or email already taken");
  const login = await ok("POST", "/api/auth/login", undefined, { username: "alex", password: "password-1" });
  const A = login.token as string;
  const B = b.token as string;
  const me = await ok("GET", "/api/auth/me", A);
  assert.equal(me.user.username, "alex");
  assert.equal((await call("GET", "/api/auth/me", "nope")).status, 401);

  // Profile and people
  await ok("PUT", "/api/users/profile", A, { bio: "hi", hide_location: true, interests: ["art", "music"] });
  const profile = await ok("GET", "/api/users/profile", A);
  assert.equal(profile.hide_location, 1);
  const users = await ok("GET", "/api/users", A);
  assert.equal(users.length, 1);
  const matches = await ok("GET", "/api/peer-matches", A);
  assert.equal(matches[0].id, b.user.id);
  assert.ok(matches[0].score >= 30); // same facility; the profile update above cleared location

  // Groups
  const g = await ok("POST", "/api/groups", A, { name: "Art", description: "d" });
  await ok("POST", `/api/groups/${g.id}/join`, B);
  await ok("POST", `/api/groups/${g.id}/join`, B); // second join is a no-op
  const groups = await ok("GET", "/api/groups", A);
  assert.equal(groups[0].member_count, 2);
  assert.equal(groups[0].creator_name, "alex");
  await ok("POST", `/api/groups/${g.id}/messages`, B, { content: "hello group" });
  const gm = await ok("GET", `/api/groups/${g.id}/messages`, A);
  assert.equal(gm[0].sender_name, "blair");
  await ok("DELETE", `/api/groups/${g.id}/leave`, B);

  // Kites (direct messages)
  await ok("POST", "/api/kites", A, { receiverId: b.user.id, content: "first" });
  await ok("POST", "/api/kites", B, { receiverId: a.user.id, content: "second" });
  await ok("POST", "/api/kites", A, { receiverId: b.user.id, content: "third" });
  const convos = await ok("GET", "/api/kites/conversations", B);
  assert.equal(convos.length, 1);
  assert.equal(convos[0].other_user_name, "alex");
  assert.equal(convos[0].last_message, "third");
  assert.equal(convos[0].unread, 2);
  const kthread = await ok("GET", `/api/kites/thread/${a.user.id}`, B);
  assert.deepEqual(kthread.map((k: any) => k.content), ["first", "second", "third"]);
  const after = await ok("GET", "/api/kites/conversations", B);
  assert.equal(after[0].unread, 0);

  // Forum
  const t = await ok("POST", "/api/threads", A, { title: "T", content: "C", category: "support" });
  await ok("POST", `/api/threads/${t.id}/replies`, B, { content: "R", is_anonymous: true });
  const threads = await ok("GET", "/api/threads?category=support", A);
  assert.equal(threads[0].reply_count, 1);
  assert.equal((await ok("GET", "/api/threads", A)).length, 1);
  const replies = await ok("GET", `/api/threads/${t.id}/replies`, A);
  assert.equal(replies[0].author_name, "Anonymous");

  // Check-ins, journal, stories, achievements
  await ok("POST", "/api/checkins", A, { mood: 3, date: "2026-11-30" });
  await ok("POST", "/api/checkins", A, { mood: 5, date: "2026-11-30" });
  const checkins = await ok("GET", "/api/checkins", A);
  assert.equal(checkins.length, 1);
  assert.equal(checkins[0].mood, 5);
  const j = await ok("POST", "/api/journal", A, { title: "J", content: "x" });
  await ok("PUT", `/api/journal/${j.id}`, A, { title: "J2", content: "y", is_shared: true });
  assert.equal((await ok("GET", "/api/journal", A))[0].title, "J2");
  await ok("DELETE", `/api/journal/${j.id}`, A);
  const s = await ok("POST", "/api/success-stories", A, { title: "S", content: "s" });
  await ok("PUT", `/api/success-stories/${s.id}/upvote`, B);
  assert.equal((await ok("GET", "/api/success-stories", B))[0].upvotes, 1);
  const badges = (await ok("GET", "/api/achievements", A)).map((x: any) => x.badge);
  for (const badge of ["welcome", "first_post", "journaler", "success_story"]) assert.ok(badges.includes(badge), badge);

  // Jobs and applications
  const job = await ok("POST", "/api/jobs", A, { title: "Cook", company: "Diner", is_felony_friendly: true, category: "food" });
  await ok("POST", "/api/jobs", A, { title: "Clerk", company: "Shop", is_felony_friendly: false });
  assert.equal((await ok("GET", "/api/jobs?felony_friendly=1", B)).length, 1);
  assert.equal((await ok("GET", "/api/jobs?category=food", B))[0].posted_by_name, "alex");
  await ok("DELETE", `/api/jobs/${job.id}`, A);
  const app1 = await ok("POST", "/api/job-applications", A, { company: "Diner", position: "Cook" });
  await ok("PUT", `/api/job-applications/${app1.id}`, A, { company: "Diner", position: "Cook", date_applied: "2026-11-30", status: "interview", notes: "" });
  assert.equal((await ok("GET", "/api/job-applications", A))[0].status, "interview");
  await ok("DELETE", `/api/job-applications/${app1.id}`, A);

  // Legal cases
  const lc = await ok("POST", "/api/legal-cases", A, { case_number: "1" });
  await ok("PUT", `/api/legal-cases/${lc.id}`, A, { case_number: "2", court: "c", status: "closed", next_hearing_date: null, notes: null });
  assert.equal((await ok("GET", "/api/legal-cases", A))[0].case_number, "2");
  await ok("DELETE", `/api/legal-cases/${lc.id}`, A);

  // Mentorship
  const ms = await ok("PUT", "/api/users/mentor-status", B);
  assert.equal(ms.is_mentor, 1);
  assert.equal((await ok("GET", "/api/mentors", A)).length, 1);
  await ok("POST", `/api/mentorships/request/${b.user.id}`, A);
  assert.equal((await call("POST", `/api/mentorships/request/${b.user.id}`, A)).status, 400);
  const mlist = await ok("GET", "/api/mentorships", B);
  assert.equal(mlist[0].mentee_name, "alex");
  await ok("PUT", `/api/mentorships/${mlist[0].id}`, B, { status: "active" });

  // Notifications
  const notifs = await ok("GET", "/api/notifications", B);
  assert.ok(notifs.length >= 3);
  await ok("PUT", `/api/notifications/${notifs[0].id}/read`, B);
  await ok("PUT", "/api/notifications/read-all", B);
  assert.ok((await ok("GET", "/api/notifications", B)).every((n: any) => n.is_read === 1));

  // Vault, housing, reports, blocking, progress
  // No storage settings here, so the file stays in documents.file_data. 80 KB is
  // past the 50,000-character cut the text sanitiser applies to other fields.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80 * 1024, 7)]);
  const doc = await ok("POST", "/api/documents", A, { title: "ID", file_name: "id.png", file_type: "image/png", file_data: png.toString("base64") });
  assert.equal((await ok("GET", "/api/documents", A))[0].file_name, "id.png");
  const file = await fetch(`${base}/api/documents/${doc.id}/file`, { headers: { authorization: `Bearer ${A}` } });
  assert.equal(file.status, 200);
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(png), "the file comes back whole");
  assert.equal((await call("GET", `/api/documents/${doc.id}/file`, B)).status, 404);
  assert.equal((await call("POST", "/api/documents", A, { title: "x", file_type: "image/png", file_data: "aGVsbG8=" })).status, 415);
  const note = await ok("POST", "/api/documents", A, { title: "Birth certificate", category: "identity", file_name: "Birth certificate" });
  await ok("DELETE", `/api/documents/${note.id}`, A);
  await ok("DELETE", `/api/documents/${doc.id}`, A);
  await ok("POST", "/api/housing", A, { name: "House" });
  assert.equal((await ok("GET", "/api/housing", B))[0].posted_by_name, "alex");
  await ok("POST", "/api/reports", B, { target_type: "thread", target_id: t.id, reason: "spam" });
  await ok("POST", `/api/block/${b.user.id}`, A);
  await ok("POST", `/api/block/${b.user.id}`, A);
  assert.equal((await ok("GET", "/api/users", A)).length, 0);
  await ok("DELETE", `/api/block/${b.user.id}`, A);
  const progress = await ok("GET", "/api/progress", A);
  assert.deepEqual(progress, { checkins: 1, journal_entries: 0, job_applications: 0, achievements: progress.achievements, forum_posts: 1 });
  assert.equal(typeof progress.achievements, "number");

  // Admin routes stay closed to ordinary members
  assert.equal((await call("GET", "/api/admin/users", A)).status, 403);
  assert.equal((await call("GET", "/api/admin/reports", A)).status, 403);

  // Password reset and logout
  await ok("POST", "/api/auth/forgot-password", undefined, { email: "alex@example.com" });
  assert.equal((await call("POST", "/api/auth/reset-password", undefined, { token: "bad", newPassword: "password-9" })).status, 400);
  await ok("POST", "/api/auth/logout", A);
  assert.equal((await call("GET", "/api/auth/me", A)).status, 401);
});


// Each call registers from its own forwarded IP, so it never hits the
// per-IP sign-up limit (3 an hour).
let nextIp = 10;
async function register(username: string) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `10.9.9.${nextIp++}` },
    body: JSON.stringify({ username, email: `${username}@example.com`, password: `password-${username}` }),
  });
  const data: any = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return { id: data.user.id as string, token: data.token as string };
}

test("only the mentor or mentee can change a mentorship", async () => {
  const mentor = await register("mentor1");
  const mentee = await register("mentee1");
  const stranger = await register("stranger1");
  await ok("PUT", "/api/users/mentor-status", mentor.token);
  await ok("POST", `/api/mentorships/request/${mentor.id}`, mentee.token);
  const [m] = await ok("GET", "/api/mentorships", mentor.token);

  // Someone outside the mentorship gets the same 404 as for a missing one.
  assert.equal((await call("PUT", `/api/mentorships/${m.id}`, stranger.token, { status: "active" })).status, 404);
  assert.equal((await call("PUT", "/api/mentorships/missing", mentor.token, { status: "active" })).status, 404);
  // The mentee can't accept their own request, and nobody can set a made-up status.
  assert.equal((await call("PUT", `/api/mentorships/${m.id}`, mentee.token, { status: "active" })).status, 403);
  assert.equal((await call("PUT", `/api/mentorships/${m.id}`, mentor.token, { status: "hacked" })).status, 403);
  assert.equal((await ok("GET", "/api/mentorships", mentor.token))[0].status, "pending");

  await ok("PUT", `/api/mentorships/${m.id}`, mentor.token, { status: "active" });
  // A request can't be answered twice, but either side can complete an active one.
  assert.equal((await call("PUT", `/api/mentorships/${m.id}`, mentor.token, { status: "declined" })).status, 403);
  await ok("PUT", `/api/mentorships/${m.id}`, mentee.token, { status: "completed" });
  assert.equal((await ok("GET", "/api/mentorships", mentee.token))[0].status, "completed");
});

test("anonymous posts and kites never reveal their author", async () => {
  const author = await register("anonauthor");
  const reader = await register("anonreader");
  const leaks = (data: unknown) => {
    const json = JSON.stringify(data);
    return json.includes(author.id) || json.includes("anonauthor");
  };

  // Group messages: hidden from everyone, flagged as yours for the author.
  const g = await ok("POST", "/api/groups", reader.token, { name: "Quiet", description: "d" });
  await ok("POST", `/api/groups/${g.id}/join`, author.token);
  await ok("POST", `/api/groups/${g.id}/messages`, author.token, { content: "anon hello", is_anonymous: true });
  await ok("POST", `/api/groups/${g.id}/messages`, author.token, { content: "named hello" });
  const seen = await ok("GET", `/api/groups/${g.id}/messages`, reader.token);
  assert.ok(!leaks(seen.filter((m: any) => m.content === "anon hello")));
  assert.equal(seen.find((m: any) => m.content === "anon hello").sender_name, "Anonymous");
  assert.equal(seen.find((m: any) => m.content === "named hello").sender_name, "anonauthor");
  const own = await ok("GET", `/api/groups/${g.id}/messages`, author.token);
  assert.ok(own.every((m: any) => m.is_mine === true));
  assert.equal(own.find((m: any) => m.content === "anon hello").sender_id, null);

  // Forum threads, replies and success stories.
  const t = await ok("POST", "/api/threads", author.token, { title: "Anon T", content: "c", category: "anon-test", is_anonymous: true });
  await ok("POST", `/api/threads/${t.id}/replies`, author.token, { content: "anon reply", is_anonymous: true });
  assert.ok(!leaks(await ok("GET", "/api/threads?category=anon-test", reader.token)));
  assert.ok(!leaks(await ok("GET", `/api/threads/${t.id}/replies`, reader.token)));
  await ok("POST", "/api/success-stories", author.token, { title: "Anon S", content: "s", is_anonymous: true });
  const stories = await ok("GET", "/api/success-stories", reader.token);
  assert.ok(!leaks(stories.filter((s: any) => s.title === "Anon S")));

  // Kites: the reader gets an anonymous conversation and can reply without
  // ever seeing who sent it.
  await ok("POST", "/api/kites", author.token, { receiverId: reader.id, content: "you're doing great", is_anonymous: true });
  const convos = await ok("GET", "/api/kites/conversations", reader.token);
  assert.equal(convos.length, 1);
  assert.ok(!leaks(convos), JSON.stringify(convos));
  assert.equal(convos[0].other_user_name, "Anonymous");
  assert.equal(convos[0].is_anonymous_thread, true);
  assert.equal(convos[0].unread, 1);
  const key = convos[0].other_user_id as string;
  assert.match(key, /^anon:/);
  const thread = await ok("GET", `/api/kites/thread/${encodeURIComponent(key)}`, reader.token);
  assert.ok(!leaks(thread), JSON.stringify(thread));
  assert.deepEqual(thread.map((k: any) => k.content), ["you're doing great"]);
  assert.equal((await ok("GET", "/api/kites/conversations", reader.token))[0].unread, 0);
  // The real thread with the author holds nothing anonymous.
  assert.deepEqual(await ok("GET", `/api/kites/thread/${author.id}`, reader.token), []);

  await ok("POST", "/api/kites", reader.token, { receiverId: key, content: "thank you" });
  const replyThread = await ok("GET", `/api/kites/thread/${encodeURIComponent(key)}`, reader.token);
  assert.deepEqual(replyThread.map((k: any) => [k.content, k.is_mine]), [["you're doing great", false], ["thank you", true]]);
  assert.ok(!leaks(replyThread));
  // A named kite later opens a separate, named conversation.
  await ok("POST", "/api/kites", author.token, { receiverId: reader.id, content: "it's me" });
  const both = await ok("GET", "/api/kites/conversations", reader.token);
  assert.deepEqual(both.map((c: any) => c.other_user_name).sort(), ["Anonymous", "anonauthor"]);
  assert.ok(!leaks(await ok("GET", `/api/kites/thread/${encodeURIComponent(key)}`, reader.token)));
  assert.deepEqual((await ok("GET", `/api/kites/thread/${author.id}`, reader.token)).map((k: any) => k.content), ["it's me"]);

  // The author sees the whole exchange with the reader, by name.
  const authorThread = await ok("GET", `/api/kites/thread/${reader.id}`, author.token);
  assert.deepEqual(authorThread.map((k: any) => k.content), ["you're doing great", "thank you", "it's me"]);
  const authorConvos = await ok("GET", "/api/kites/conversations", author.token);
  assert.equal(authorConvos.length, 1);
  assert.equal(authorConvos[0].other_user_name, "anonreader");

  // Nobody else can use the key, and unknown targets are refused.
  assert.equal((await call("GET", `/api/kites/thread/${encodeURIComponent(key)}`, author.token)).status, 404);
  assert.equal((await call("POST", "/api/kites", author.token, { receiverId: key, content: "x" })).status, 404);
  assert.equal((await call("POST", "/api/kites", author.token, { receiverId: "no-such-user", content: "x" })).status, 404);
});

test("private groups are invisible and closed to non-members", async () => {
  const owner = await register("pgowner");
  const friend = await register("pgfriend");
  const outsider = await register("pgoutsider");
  const g = await ok("POST", "/api/groups", owner.token, { name: "Inner circle", description: "d", is_private: true });
  await ok("POST", `/api/groups/${g.id}/messages`, owner.token, { content: "members only" });

  // Outsiders can't see, join, read or post.
  assert.ok(!(await ok("GET", "/api/groups", outsider.token)).some((x: any) => x.id === g.id));
  assert.equal((await call("POST", `/api/groups/${g.id}/join`, outsider.token)).status, 404);
  assert.equal((await call("GET", `/api/groups/${g.id}/messages`, outsider.token)).status, 404);
  assert.equal((await call("POST", `/api/groups/${g.id}/messages`, outsider.token, { content: "let me in" })).status, 404);
  // Only the creator invites, by username.
  assert.equal((await call("POST", `/api/groups/${g.id}/invite`, outsider.token, { username: "pgoutsider" })).status, 404);
  assert.equal((await call("POST", `/api/groups/${g.id}/invite`, owner.token, { username: "nobody-here" })).status, 404);
  await ok("POST", `/api/groups/${g.id}/invite`, owner.token, { username: "PGFriend" });
  assert.equal((await ok("POST", `/api/groups/${g.id}/invite`, owner.token, { username: "pgfriend" })).already_member, true);
  const mine = (await ok("GET", "/api/groups", friend.token)).find((x: any) => x.id === g.id);
  assert.equal(mine.is_member, true);
  assert.equal(mine.is_owner, false);
  assert.equal(mine.member_count, 2);
  assert.deepEqual((await ok("GET", `/api/groups/${g.id}/messages`, friend.token)).map((m: any) => m.content), ["members only"]);
  // A member who isn't the creator can't invite.
  assert.equal((await call("POST", `/api/groups/${g.id}/invite`, friend.token, { username: "pgoutsider" })).status, 403);
  // Leaving closes the door again.
  await ok("DELETE", `/api/groups/${g.id}/leave`, friend.token);
  assert.equal((await call("GET", `/api/groups/${g.id}/messages`, friend.token)).status, 404);

  // Public groups stay open to everyone.
  const pub = await ok("POST", "/api/groups", owner.token, { name: "Open door", description: "d" });
  assert.equal((await ok("GET", "/api/groups", outsider.token)).find((x: any) => x.id === pub.id).is_member, false);
  await ok("POST", `/api/groups/${pub.id}/join`, outsider.token);
  await ok("POST", `/api/groups/${pub.id}/messages`, outsider.token, { content: "hi all" });
  assert.equal((await call("POST", "/api/groups/no-such-group/join", outsider.token)).status, 404);
});

test("a block stops kites, mentorship requests and group messages both ways", async () => {
  const blocker = await register("blocker1");
  const pest = await register("pest1");
  await ok("PUT", "/api/users/mentor-status", blocker.token);
  await ok("PUT", "/api/users/mentor-status", pest.token);
  const g = await ok("POST", "/api/groups", blocker.token, { name: "Shared room", description: "d" });
  await ok("POST", `/api/groups/${g.id}/join`, pest.token);
  await ok("POST", `/api/groups/${g.id}/messages`, pest.token, { content: "named noise" });
  await ok("POST", `/api/groups/${g.id}/messages`, pest.token, { content: "anon noise", is_anonymous: true });
  await ok("POST", "/api/kites", pest.token, { receiverId: blocker.id, content: "hey" });

  await ok("POST", `/api/block/${pest.id}`, blocker.token);
  await ok("POST", `/api/block/${pest.id}`, blocker.token); // blocking twice is fine
  assert.equal((await call("POST", `/api/block/${blocker.id}`, blocker.token)).status, 400);
  assert.equal((await call("POST", "/api/block/no-such-user", blocker.token)).status, 404);

  // Kites refused both ways, named or anonymous; the conversation leaves the blocker's list.
  assert.equal((await call("POST", "/api/kites", pest.token, { receiverId: blocker.id, content: "again" })).status, 403);
  assert.equal((await call("POST", "/api/kites", pest.token, { receiverId: blocker.id, content: "anon", is_anonymous: true })).status, 403);
  assert.equal((await call("POST", "/api/kites", blocker.token, { receiverId: pest.id, content: "x" })).status, 403);
  assert.deepEqual(await ok("GET", "/api/kites/conversations", blocker.token), []);
  // Mentorship: hidden from each other's mentor list and requests refused.
  assert.ok(!(await ok("GET", "/api/mentors", pest.token)).some((m: any) => m.id === blocker.id));
  assert.ok(!(await ok("GET", "/api/mentors", blocker.token)).some((m: any) => m.id === pest.id));
  assert.equal((await call("POST", `/api/mentorships/request/${blocker.id}`, pest.token)).status, 404);
  assert.equal((await call("POST", `/api/mentorships/request/${pest.id}`, blocker.token)).status, 404);
  // Group messages from the blocked person disappear for the blocker, anonymous ones too.
  assert.deepEqual(await ok("GET", `/api/groups/${g.id}/messages`, blocker.token), []);

  await ok("DELETE", `/api/block/${pest.id}`, blocker.token);
  await ok("POST", "/api/kites", pest.token, { receiverId: blocker.id, content: "sorry" });
});

test("an anonymous kite sender can be blocked without being revealed", async () => {
  const sender = await register("anonsender2");
  const receiver = await register("anonreceiver2");
  await ok("POST", "/api/kites", sender.token, { receiverId: receiver.id, content: "guess who", is_anonymous: true });
  const [c] = await ok("GET", "/api/kites/conversations", receiver.token);
  assert.equal(c.other_user_name, "Anonymous");
  // Only the receiver can use the key to block.
  assert.equal((await call("POST", `/api/block/${encodeURIComponent(c.other_user_id)}`, sender.token)).status, 404);
  await ok("POST", `/api/block/${encodeURIComponent(c.other_user_id)}`, receiver.token);
  assert.deepEqual(await ok("GET", "/api/kites/conversations", receiver.token), []);
  assert.equal((await call("POST", "/api/kites", sender.token, { receiverId: receiver.id, content: "again", is_anonymous: true })).status, 403);
});

test("admin routes stay closed to members, and the audit log is admin-only", async () => {
  const member = await register("plainmember");
  assert.equal((await call("GET", "/api/admin/logs", member.token)).status, 403);
  assert.equal((await call("PUT", `/api/admin/users/${member.id}/suspend`, member.token)).status, 403);
  assert.equal((await call("PUT", "/api/admin/reports/x", member.token, { status: "resolved" })).status, 403);
});
