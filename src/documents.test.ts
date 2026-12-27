// Vault files in object storage (src/documents.ts, src/storage.ts).
// The bucket is a small S3-style server that keeps objects in memory (as in
// The Yard's tests), reached through the real S3 client; the database is PGlite.
// Run with: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import express from "express";
import { createDb, type Db } from "./db.ts";
import { createStorage, type FileStorage } from "./storage.ts";
import {
  registerDocumentRoutes, parseUpload, copyDocumentsToStorage, hasStorageColumns, removeMemberFiles,
  attachmentHeader, MAX_FILE_BYTES,
} from "./documents.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// ─── Fake bucket: PUT, GET and DELETE on /<bucket>/<key> ──────────────────────
const objects = new Map<string, { body: Buffer; type: string }>();
const s3Server = http.createServer((req, res) => {
  const key = decodeURIComponent((req.url || "").split("?")[0]);
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.method === "PUT") {
      objects.set(key, { body: Buffer.concat(chunks), type: String(req.headers["content-type"] || "") });
      res.writeHead(200, { ETag: '"test"' }).end();
    } else if (req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) return res.writeHead(404, { "Content-Type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
      res.writeHead(200, { "Content-Type": obj.type, "Content-Length": obj.body.length }).end(obj.body);
    } else if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204).end();
    } else {
      res.writeHead(405).end();
    }
  });
});
const listen = (s: http.Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as any).port)));

// ─── Test files ───────────────────────────────────────────────────────────────
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png body")]);
const PDF = Buffer.from("%PDF-1.7\nfake pdf body\n");
const b64 = (b: Buffer) => b.toString("base64");

let s3Env: NodeJS.ProcessEnv;
let storage: FileStorage;

// An in-process app with the real routes. "Bearer <user id>" signs in as that user.
async function startApp(opts: { db: Db; storage: FileStorage | null; storageColumns: boolean }) {
  const app = express();
  app.use("/api/documents", express.json({ limit: "15mb" }));
  const requireAuth: express.RequestHandler = (req: any, res, next) => {
    const user = req.headers.authorization?.split(" ")[1];
    if (!user) return res.status(401).json({ error: "No token" });
    req.userId = user;
    next();
  };
  registerDocumentRoutes(app, { ...opts, requireAuth });
  const server = http.createServer(app);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, url: string, user?: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { "content-type": "application/json", ...(user ? { authorization: `Bearer ${user}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    let data: any = buf;
    if ((res.headers.get("content-type") || "").includes("json")) data = JSON.parse(buf.toString());
    return { status: res.status, headers: res.headers, data };
  };
  return { call, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function freshDb() {
  const db = await createDb({ DB_DRIVER: "pglite" }, true);
  await db.run("INSERT INTO users (id, username, password) VALUES ('ann', 'ann', 'x'), ('bob', 'bob', 'x')");
  return db;
}

before(async () => {
  const s3Port = await listen(s3Server);
  s3Env = {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${s3Port}`,
    AWS_ACCESS_KEY_ID: "test-key",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    AWS_REGION: "us-east-2",
    STORAGE_BUCKET: "vault",
  };
  storage = createStorage(s3Env)!;
});

after(() => {
  s3Server.close();
});

// ─── Settings and validation ──────────────────────────────────────────────────
test("storage is off with no settings, and a partial setup names what is missing", () => {
  assert.equal(createStorage({}), null);
  assert.equal(createStorage({ AWS_ACCESS_KEY_ID: "x", AWS_REGION: "us-east-1" }), null, "host-provided AWS_* alone don't turn it on");
  assert.equal(createStorage({ STORAGE_BUCKET: "vault" }), null, "partly configured storage falls back to the database, never crashes the API");
  assert.equal(createStorage({ ...s3Env, STORAGE_BUCKET: "" }), null, "injected AWS_* names without a bucket fall back too");
  assert.equal(createStorage(s3Env)?.bucket, "vault");
});

test("uploads are checked for type, contents and size", () => {
  const ok = parseUpload(b64(PNG), "image/png");
  assert.ok(ok.ok && ok.bytes.equals(PNG));
  const dataUrl = parseUpload(`data:application/pdf;base64,${b64(PDF)}`, undefined);
  assert.ok(dataUrl.ok && dataUrl.type === "application/pdf");

  const bad = (r: ReturnType<typeof parseUpload>) => (r.ok ? 0 : r.status);
  assert.equal(bad(parseUpload(b64(Buffer.from("<svg/>")), "image/svg+xml")), 415, "svg is not allowed");
  assert.equal(bad(parseUpload(b64(Buffer.from("<html>")), "text/html")), 415, "html is not allowed");
  assert.equal(bad(parseUpload(b64(Buffer.from("hello")), "image/png")), 415, "contents must match the type");
  assert.equal(bad(parseUpload(`data:image/png;base64,${b64(PNG)}`, "application/pdf")), 400, "type must match the data URL");
  assert.equal(bad(parseUpload("not base64!", "image/png")), 400);
  assert.equal(bad(parseUpload(b64(PNG), undefined)), 400, "a type is required");
  assert.equal(bad(parseUpload("", "image/png")), 400);
  assert.equal(bad(parseUpload(123, "image/png")), 400);
  const big = Buffer.alloc(MAX_FILE_BYTES + 1, 0x20);
  PDF.copy(big);
  assert.equal(bad(parseUpload(b64(big), "application/pdf")), 413);
  const justRight = Buffer.alloc(MAX_FILE_BYTES, 0x20);
  PDF.copy(justRight);
  assert.ok(parseUpload(b64(justRight), "application/pdf").ok);
});

test("download file names are always a safe header", () => {
  assert.equal(attachmentHeader('a"b\r\nc.pdf'), `attachment; filename="a_b__c.pdf"; filename*=UTF-8''a_b__c.pdf`);
  assert.match(attachmentHeader("Identificación.pdf"), /filename="Identificaci_n.pdf"; filename\*=UTF-8''Identificaci%C3%B3n.pdf/);
});

// ─── Routes with object storage ───────────────────────────────────────────────
test("with storage: upload goes to the bucket, not file_data; only the owner can read or delete it", async () => {
  const db = await freshDb();
  const app = await startApp({ db, storage, storageColumns: await hasStorageColumns(db) });
  try {
    const up = await app.call("POST", "/api/documents", "ann", { title: "State ID", category: "identity", file_name: "id.png", file_type: "image/png", file_data: `data:image/png;base64,${b64(PNG)}` });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    const id = up.data.id;

    const key = `documents/ann/${id}`;
    assert.ok(objects.get(`/vault/${key}`)?.body.equals(PNG), "the bytes are in the bucket");
    assert.equal(objects.get(`/vault/${key}`)?.type, "image/png");
    const row = await db.get("SELECT file_data, storage_key, file_size FROM documents WHERE id = ?", [id]);
    assert.equal(row.file_data, null, "the database holds no copy of the file");
    assert.equal(row.storage_key, key);
    assert.equal(row.file_size, PNG.length);

    const list = await app.call("GET", "/api/documents", "ann");
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].has_file, true);
    assert.equal(list.data[0].file_size, PNG.length);
    assert.equal(list.data[0].file_data, undefined);
    assert.equal(list.data[0].storage_key, undefined, "keys are not exposed");

    const file = await app.call("GET", `/api/documents/${id}/file`, "ann");
    assert.equal(file.status, 200);
    assert.ok(file.data.equals(PNG), "the owner gets the exact bytes back");
    assert.equal(file.headers.get("content-type"), "image/png");
    assert.match(file.headers.get("content-disposition") || "", /^attachment; filename="id.png"/);
    assert.equal(file.headers.get("cache-control"), "private, no-store");

    // Another member, or nobody: same 404 as a missing document, and nothing changes.
    assert.equal((await app.call("GET", `/api/documents/${id}/file`, "bob")).status, 404);
    assert.equal((await app.call("GET", "/api/documents", "bob")).data.length, 0);
    assert.equal((await app.call("DELETE", `/api/documents/${id}`, "bob")).status, 404);
    assert.equal((await app.call("GET", `/api/documents/${id}/file`)).status, 401);
    assert.ok(objects.has(`/vault/${key}`), "bob's delete left the file alone");
    assert.ok(await db.get("SELECT 1 FROM documents WHERE id = ?", [id]));

    // Rejected uploads store nothing.
    const before = objects.size;
    assert.equal((await app.call("POST", "/api/documents", "ann", { title: "x", file_type: "image/svg+xml", file_data: b64(Buffer.from("<svg/>")) })).status, 415);
    assert.equal((await app.call("POST", "/api/documents", "ann", { title: "x", file_type: "image/png", file_data: b64(Buffer.from("hello")) })).status, 415);
    assert.equal((await app.call("POST", "/api/documents", "ann", { file_type: "image/png", file_data: b64(PNG) })).status, 400);
    assert.equal(objects.size, before);

    // The owner's delete removes the object and the row.
    assert.equal((await app.call("DELETE", `/api/documents/${id}`, "ann")).status, 200);
    assert.equal(objects.has(`/vault/${key}`), false, "deleting the document removes the object");
    assert.equal(await db.get("SELECT 1 FROM documents WHERE id = ?", [id]), undefined);
    assert.equal((await app.call("GET", `/api/documents/${id}/file`, "ann")).status, 404);
  } finally {
    await app.close();
    await db.close();
  }
});

test("with storage: older rows that keep base64 in file_data still download and delete", async () => {
  const db = await freshDb();
  const app = await startApp({ db, storage, storageColumns: true });
  try {
    await db.run("INSERT INTO documents (id, user_id, title, file_name, file_type, file_data) VALUES ('old1', 'ann', 'Court letter', 'letter.pdf', 'application/pdf', ?)", [`data:application/pdf;base64,${b64(PDF)}`]);
    await db.run("INSERT INTO documents (id, user_id, title, file_name, file_type, file_data) VALUES ('old2', 'ann', 'Pay stub', 'stub.png', 'image/png', ?)", [b64(PNG)]);
    await db.run("INSERT INTO documents (id, user_id, title) VALUES ('meta', 'ann', 'Birth certificate')");

    const list = (await app.call("GET", "/api/documents", "ann")).data;
    assert.deepEqual(list.map((d: any) => [d.id, d.has_file]).sort(), [["meta", false], ["old1", true], ["old2", true]]);

    const pdf = await app.call("GET", "/api/documents/old1/file", "ann");
    assert.equal(pdf.status, 200);
    assert.ok(pdf.data.equals(PDF), "a data URL row comes back as its bytes");
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.ok((await app.call("GET", "/api/documents/old2/file", "ann")).data.equals(PNG), "a plain base64 row too");
    assert.equal((await app.call("GET", "/api/documents/old1/file", "bob")).status, 404);
    assert.equal((await app.call("GET", "/api/documents/meta/file", "ann")).status, 404, "no file attached");

    const objectsBefore = objects.size;
    assert.equal((await app.call("DELETE", "/api/documents/old1", "ann")).status, 200);
    assert.equal(await db.get("SELECT 1 FROM documents WHERE id = 'old1'"), undefined);
    assert.equal(objects.size, objectsBefore);
  } finally {
    await app.close();
    await db.close();
  }
});

test("without storage: uploads stay in file_data, as before", async () => {
  const db = await freshDb();
  const app = await startApp({ db, storage: null, storageColumns: true });
  try {
    const before = objects.size;
    const up = await app.call("POST", "/api/documents", "ann", { title: "ID", file_name: "id.png", file_type: "image/png", file_data: b64(PNG) });
    assert.equal(up.status, 200);
    const row = await db.get("SELECT file_data, storage_key, file_size FROM documents WHERE id = ?", [up.data.id]);
    assert.equal(row.file_data, b64(PNG));
    assert.equal(row.storage_key, null);
    assert.equal(row.file_size, PNG.length);
    assert.equal(objects.size, before, "nothing went to the bucket");
    assert.ok((await app.call("GET", `/api/documents/${up.data.id}/file`, "ann")).data.equals(PNG));
    assert.equal((await app.call("GET", `/api/documents/${up.data.id}/file`, "bob")).status, 404);
    assert.equal((await app.call("POST", "/api/documents", "ann", { title: "x", file_type: "text/html", file_data: b64(Buffer.from("<b>")) })).status, 415);
    assert.equal((await app.call("DELETE", `/api/documents/${up.data.id}`, "ann")).status, 200);
  } finally {
    await app.close();
    await db.close();
  }
});

test("before the migration runs, the Vault keeps working the old way", async () => {
  const db = await freshDb();
  await db.exec("DROP INDEX documents_storage_key_idx; ALTER TABLE documents DROP COLUMN storage_key; ALTER TABLE documents DROP COLUMN file_size;");
  assert.equal(await hasStorageColumns(db), false);
  const app = await startApp({ db, storage, storageColumns: false });
  try {
    const before = objects.size;
    const up = await app.call("POST", "/api/documents", "ann", { title: "ID", file_type: "application/pdf", file_data: b64(PDF) });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(objects.size, before, "no upload to the bucket without storage_key to record it");
    assert.equal((await app.call("GET", "/api/documents", "ann")).data[0].file_size, null);
    assert.ok((await app.call("GET", `/api/documents/${up.data.id}/file`, "ann")).data.equals(PDF));
    assert.equal((await app.call("DELETE", `/api/documents/${up.data.id}`, "ann")).status, 200);
  } finally {
    await app.close();
    await db.close();
  }
});

test("deleting a member removes their stored files", async () => {
  const db = await freshDb();
  const app = await startApp({ db, storage, storageColumns: true });
  try {
    const a = await app.call("POST", "/api/documents", "ann", { title: "1", file_type: "image/png", file_data: b64(PNG) });
    const b = await app.call("POST", "/api/documents", "bob", { title: "2", file_type: "image/png", file_data: b64(PNG) });
    await removeMemberFiles(db, storage, true, "ann");
    assert.equal(objects.has(`/vault/documents/ann/${a.data.id}`), false);
    assert.ok(objects.has(`/vault/documents/bob/${b.data.id}`), "other members' files stay");
  } finally {
    await app.close();
    await db.close();
  }
});

// ─── Copy script ──────────────────────────────────────────────────────────────
test("copy script: dry run by default, then copy, then clear, and safe to re-run", async () => {
  const db = await freshDb();
  try {
    await db.run("INSERT INTO documents (id, user_id, title, file_type, file_data) VALUES ('c1', 'ann', 'a', 'application/pdf', ?)", [`data:application/pdf;base64,${b64(PDF)}`]);
    await db.run("INSERT INTO documents (id, user_id, title, file_type, file_data) VALUES ('c2', 'bob', 'b', 'image/png', ?)", [b64(PNG)]);
    await db.run("INSERT INTO documents (id, user_id, title, file_type, file_data) VALUES ('c3', 'bob', 'c', 'image/png', '')");
    await db.run("INSERT INTO documents (id, user_id, title) VALUES ('c4', 'bob', 'no file')");
    const state = async () => db.all("SELECT id, storage_key, file_size, file_data IS NULL AS cleared FROM documents ORDER BY id");
    const start = await state();

    // Dry run: nothing uploaded, nothing changed.
    const before = objects.size;
    const dry = await copyDocumentsToStorage(db, storage, { clear: true, batchSize: 1 });
    assert.equal(dry.scanned, 3);
    assert.equal(dry.copied, 2);
    assert.deepEqual(dry.skipped.map((s) => s.id), ["c3"]);
    assert.equal(objects.size, before);
    assert.deepEqual(await state(), start);

    // Apply: uploaded and recorded, file_data kept.
    const run1 = await copyDocumentsToStorage(db, storage, { apply: true, batchSize: 1 });
    assert.equal(run1.copied, 2);
    assert.ok(objects.get("/vault/documents/ann/c1")?.body.equals(PDF));
    assert.equal(objects.get("/vault/documents/ann/c1")?.type, "application/pdf");
    assert.ok(objects.get("/vault/documents/bob/c2")?.body.equals(PNG));
    const afterCopy = await db.get("SELECT storage_key, file_size, file_data FROM documents WHERE id = 'c2'");
    assert.equal(afterCopy.storage_key, "documents/bob/c2");
    assert.equal(afterCopy.file_size, PNG.length);
    assert.equal(afterCopy.file_data, b64(PNG), "file_data is kept until --clear");

    // Re-run: nothing new to copy.
    assert.equal((await copyDocumentsToStorage(db, storage, { apply: true })).copied, 0);

    // A stored copy that went missing is never cleared.
    objects.delete("/vault/documents/bob/c2");
    const clear1 = await copyDocumentsToStorage(db, storage, { apply: true, clear: true });
    assert.equal(clear1.cleared, 1);
    assert.ok(clear1.skipped.some((s) => s.id === "c2"));
    assert.ok((await db.get("SELECT file_data FROM documents WHERE id = 'c2'")).file_data);

    // Put it back and clear again: done, and a further run has nothing to do.
    await storage.put("documents/bob/c2", PNG, "image/png");
    assert.equal((await copyDocumentsToStorage(db, storage, { apply: true, clear: true })).cleared, 1);
    const end = await state();
    assert.deepEqual(end.filter((r: any) => r.cleared).map((r: any) => r.id), ["c1", "c2", "c4"]);
    const last = await copyDocumentsToStorage(db, storage, { apply: true, clear: true });
    assert.equal(last.copied + last.cleared, 0);

    // Copied rows download from the bucket through the API.
    const app = await startApp({ db, storage, storageColumns: true });
    try {
      assert.ok((await app.call("GET", "/api/documents/c1/file", "ann")).data.equals(PDF));
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
});

// ─── The real server.ts, wired to the fake bucket ────────────────────────────
test("server.ts stores Vault uploads in the bucket when storage is configured", async () => {
  const PORT = 4900 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${PORT}`;
  const env: NodeJS.ProcessEnv = { ...process.env, ...s3Env, NODE_ENV: "production", DB_DRIVER: "pglite", PORT: String(PORT), DATABASE_URL: "", V2_DATABASE_URL: "" };
  let log = "";
  const server: ChildProcess = spawn(process.execPath, ["--import", "tsx", "server.ts"], { cwd: root, env });
  server.stdout?.on("data", (d) => (log += d));
  server.stderr?.on("data", (d) => (log += d));
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { up = (await fetch(`${base}/api/health`)).ok; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(up, `server did not start:\n${log}`);
    assert.doesNotMatch(log, /Object storage is not configured/);

    const json = async (method: string, url: string, token?: string, body?: unknown) => {
      const res = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
    };
    const reg = async (username: string) => JSON.parse((await json("POST", "/api/auth/register", undefined, { username, password: "password-1" })).body.toString());
    const a = await reg("vault_a");
    const b = await reg("vault_b");

    // 300 KB: well past the 50,000-character cut the text sanitiser applies to other fields.
    const big = Buffer.concat([PDF, crypto.randomBytes(300 * 1024)]);
    const created = await json("POST", "/api/documents", a.token, { title: "Big", file_name: "big.pdf", file_type: "application/pdf", file_data: b64(big) });
    assert.equal(created.status, 200, created.body.toString() + log.slice(-1500));
    const id = JSON.parse(created.body.toString()).id;
    const key = `/vault/documents/${a.user.id}/${id}`;
    assert.ok(objects.get(key)?.body.equals(big), "the whole file reached the bucket");

    const file = await json("GET", `/api/documents/${id}/file`, a.token);
    assert.equal(file.status, 200);
    assert.ok(file.body.equals(big), "and comes back byte for byte");
    assert.equal((await json("GET", `/api/documents/${id}/file`, b.token)).status, 404);
    assert.equal((await json("DELETE", `/api/documents/${id}`, b.token)).status, 404);
    assert.ok(objects.has(key));
    assert.equal((await json("DELETE", `/api/documents/${id}`, a.token)).status, 200);
    assert.equal(objects.has(key), false);
  } finally {
    server.kill();
  }
});
