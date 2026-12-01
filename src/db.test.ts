// Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { toPositional, createDb } from "./db.ts";

test("toPositional numbers each ? and leaves quoted text alone", () => {
  assert.equal(toPositional("SELECT * FROM t WHERE a = ? AND b = ?"), "SELECT * FROM t WHERE a = $1 AND b = $2");
  assert.equal(toPositional("SELECT '?' AS q, \"x?\" FROM t WHERE c = ?"), "SELECT '?' AS q, \"x?\" FROM t WHERE c = $1");
  assert.equal(toPositional("SELECT 'it''s ?' WHERE d = ?"), "SELECT 'it''s ?' WHERE d = $1");
});

test("production refuses to start without DATABASE_URL", async () => {
  await assert.rejects(() => createDb({}, true), /DATABASE_URL must be set/);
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
