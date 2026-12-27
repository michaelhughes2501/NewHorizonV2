// Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { toPositional, createDb, resolveDatabaseUrl, resolveDirectUrl } from "./db.ts";

test("toPositional numbers each ? and leaves quoted text alone", () => {
  assert.equal(toPositional("SELECT * FROM t WHERE a = ? AND b = ?"), "SELECT * FROM t WHERE a = $1 AND b = $2");
  assert.equal(toPositional("SELECT '?' AS q, \"x?\" FROM t WHERE c = ?"), "SELECT '?' AS q, \"x?\" FROM t WHERE c = $1");
  assert.equal(toPositional("SELECT 'it''s ?' WHERE d = ?"), "SELECT 'it''s ?' WHERE d = $1");
});

test("production refuses to start without a pooled database URL", async () => {
  await assert.rejects(() => createDb({}, true), /DATABASE_URL, V2_DATABASE_URL/);
});

test("pooled URL accepts DATABASE_URL or the V2_ prefixed name, plain first", () => {
  assert.equal(resolveDatabaseUrl({ DATABASE_URL: "postgres://plain", V2_DATABASE_URL: "postgres://prefixed" }), "postgres://plain");
  assert.equal(resolveDatabaseUrl({ V2_DATABASE_URL: "postgres://prefixed" }), "postgres://prefixed");
  assert.equal(resolveDatabaseUrl({ DATABASE_URL: "  " }), undefined);
});

test("direct URL prefers DIRECT_URL, then unpooled names, then pooled", () => {
  const env = { DATABASE_URL: "postgres://pooled", V2_DATABASE_URL_UNPOOLED: "postgres://v2-direct", DATABASE_URL_UNPOOLED: "postgres://unpooled", DIRECT_URL: "postgres://direct" };
  assert.equal(resolveDirectUrl(env), "postgres://direct");
  assert.equal(resolveDirectUrl({ ...env, DIRECT_URL: "" }), "postgres://unpooled");
  assert.equal(resolveDirectUrl({ DATABASE_URL: "postgres://pooled", V2_DATABASE_URL_UNPOOLED: "postgres://v2-direct" }), "postgres://v2-direct");
  assert.equal(resolveDirectUrl({ V2_DATABASE_URL: "postgres://prefixed" }), "postgres://prefixed");
  assert.equal(resolveDirectUrl({}), undefined);
});

test("the in-memory Postgres has every table and returns counts as numbers", async () => {
  const db = await createDb({ DB_DRIVER: "pglite" }, true);
  try {
    const { n } = await db.get("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public'");
    assert.equal(n, 24);
    await db.run("INSERT INTO users (id, username, password) VALUES (?, ?, ?)", ["u1", "sam", "x"]);
    const row = await db.get("SELECT COUNT(*) AS c, MAX(created_at) AS at FROM users");
    assert.equal(row.c, 1);
    assert.match(row.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const { changes } = await db.run("UPDATE users SET bio = ? WHERE id = ?", ["hi", "u1"]);
    assert.equal(changes, 1);
  } finally {
    await db.close();
  }
});
