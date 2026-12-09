// The Vault: members' documents (state ID, court papers, pay stubs, ...).
//
// Files go to object storage (src/storage.ts) when it is configured: the bucket
// holds the bytes under documents/<user id>/<document id> and the row keeps only
// storage_key and file_size. Without object storage, or for rows saved before it,
// the file stays in documents.file_data as base64, and both kinds keep working.
// Files are only ever served through the API after the owner check; the bucket
// is never exposed by a public URL.
import crypto from "node:crypto";
import type { Express, RequestHandler } from "express";
import type { Db } from "./db.ts";
import { documentKey, type FileStorage } from "./storage.ts";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB of file, about 13.4 MB as base64 (the route's JSON limit is 15 MB)

const startsWith = (b: Buffer, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

// Allowed types, each with a check on the file's first bytes, so a file can't
// claim to be a PDF while holding something else.
export const ALLOWED_TYPES: Record<string, (b: Buffer) => boolean> = {
  "application/pdf": (b) => startsWith(b, ascii("%PDF-")),
  "image/png": (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/jpeg": (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  "image/gif": (b) => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")),
  "image/webp": (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8),
  "image/heic": (b) => startsWith(b, ascii("ftyp"), 4),
  "image/heif": (b) => startsWith(b, ascii("ftyp"), 4),
  "text/plain": (b) => {
    if (b.includes(0)) return false;
    try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
  },
  // .docx is a zip; .doc is an OLE compound file.
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]),
  "application/msword": (b) => startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
};

const TYPE_HELP = "Upload a PDF, an image (PNG, JPEG, WEBP, GIF, HEIC), a Word document or a plain text file.";

type UploadResult =
  | { ok: true; type: string; bytes: Buffer; base64: string }
  | { ok: false; status: number; error: string };

/** Splits "data:image/png;base64,AAAA" into its type and base64 text. Plain base64 has no type. */
function splitDataUrl(value: string): { type: string; base64: string } | null {
  if (!value.startsWith("data:")) return { type: "", base64: value };
  const marker = value.indexOf(";base64,");
  if (marker === -1) return null;
  return { type: value.slice(5, marker).split(";")[0].trim().toLowerCase(), base64: value.slice(marker + 8) };
}

/** Checks an upload's type and size before anything is stored. */
export function parseUpload(fileData: unknown, fileType: unknown): UploadResult {
  if (typeof fileData !== "string") return { ok: false, status: 400, error: "file_data must be base64 text." };
  const parts = splitDataUrl(fileData.trim());
  if (!parts) return { ok: false, status: 400, error: "file_data must be base64 or a base64 data URL." };
  const claimed = typeof fileType === "string" ? fileType.trim().toLowerCase() : "";
  if (claimed && parts.type && claimed !== parts.type) return { ok: false, status: 400, error: "file_type does not match the file." };
  const type = claimed || parts.type;
  if (!type) return { ok: false, status: 400, error: "file_type is required." };
  if (!ALLOWED_TYPES[type]) return { ok: false, status: 415, error: `That file type isn't allowed. ${TYPE_HELP}` };

  const base64 = parts.base64.replace(/\s+/g, "");
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    return { ok: false, status: 400, error: "file_data is not valid base64." };
  }
  const size = (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
  if (size === 0) return { ok: false, status: 400, error: "The file is empty." };
  if (size > MAX_FILE_BYTES) return { ok: false, status: 413, error: "Files can be up to 10 MB." };
  const bytes = Buffer.from(base64, "base64");
  if (!ALLOWED_TYPES[type](bytes)) return { ok: false, status: 415, error: `The file's contents don't match its type. ${TYPE_HELP}` };
  return { ok: true, type, bytes, base64 };
}

/** The bytes of a file kept in documents.file_data (plain base64 or a data URL), as older rows hold it. */
export function decodeStoredFileData(fileData: string): Buffer {
  const parts = splitDataUrl(fileData.trim());
  return Buffer.from(parts ? parts.base64 : fileData, "base64");
}

/**
 * Whether the database has the columns from migrations/002_document_storage.sql.
 * A deployment that hasn't run `npm run migrate` yet keeps working the old way.
 */
export async function hasStorageColumns(db: Db): Promise<boolean> {
  const rows = await db.all(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'documents' AND column_name IN ('storage_key', 'file_size')",
  );
  return rows.length === 2;
}

/** A Content-Disposition value that is safe for any file name. */
export function attachmentHeader(name: string): string {
  const clean = name.replace(/[\r\n"\\/]/g, "_").slice(0, 200) || "document";
  const plain = clean.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/**
 * Removes every stored file of one member (before their account is deleted).
 * Best effort: a file that can't be removed is logged, and the account goes either way.
 */
export async function removeMemberFiles(db: Db, storage: FileStorage | null, storageColumns: boolean, userId: string) {
  if (!storage || !storageColumns) return;
  const rows = await db.all("SELECT storage_key FROM documents WHERE user_id = ? AND storage_key IS NOT NULL", [userId]);
  for (const row of rows) {
    await storage.remove(row.storage_key).catch((err) => console.error("[vault] could not remove stored file", row.storage_key, err?.message || err));
  }
}

type RouteDeps = {
  db: Db;
  storage: FileStorage | null;
  storageColumns: boolean;
  requireAuth: RequestHandler;
  uploadLimit?: RequestHandler;
  onUpload?: (userId: string) => Promise<void>;
};

const optionalText = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export function registerDocumentRoutes(app: Express, deps: RouteDeps) {
  const { db, storage, storageColumns, requireAuth } = deps;
  const useStorage = Boolean(storage && storageColumns);
  const passThrough: RequestHandler = (_req, _res, next) => next();

  app.get("/api/documents", requireAuth, async (req: any, res) => {
    const extra = storageColumns
      ? "file_size, (storage_key IS NOT NULL OR file_data IS NOT NULL) AS has_file"
      : "NULL::bigint AS file_size, (file_data IS NOT NULL) AS has_file";
    res.json(await db.all(`SELECT id, title, category, file_name, file_type, created_at, ${extra} FROM documents WHERE user_id = ? ORDER BY created_at DESC`, [req.userId]));
  });

  app.post("/api/documents", requireAuth, deps.uploadLimit || passThrough, async (req: any, res) => {
    const { title, category, file_name, file_type, file_data } = req.body || {};
    if (typeof title !== "string" || !title.trim() || title.length > 200) {
      return res.status(400).json({ error: "title must be 1 to 200 characters." });
    }
    const id = crypto.randomUUID();
    const name = optionalText(file_name, 255);
    const cat = optionalText(category, 50) || "general";

    if (file_data === undefined || file_data === null || file_data === "") {
      // A record with no file attached (what the Vault page saves today).
      await db.run("INSERT INTO documents (id, user_id, title, category, file_name) VALUES (?, ?, ?, ?, ?)", [id, req.userId, title.trim(), cat, name]);
    } else {
      const file = parseUpload(file_data, file_type);
      if (!file.ok) return res.status(file.status).json({ error: file.error });
      if (useStorage) {
        const key = documentKey(req.userId, id);
        await storage!.put(key, file.bytes, file.type);
        try {
          await db.run(
            "INSERT INTO documents (id, user_id, title, category, file_name, file_type, storage_key, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [id, req.userId, title.trim(), cat, name, file.type, key, file.bytes.length],
          );
        } catch (err) {
          await storage!.remove(key).catch(() => {});
          throw err;
        }
      } else if (storageColumns) {
        await db.run(
          "INSERT INTO documents (id, user_id, title, category, file_name, file_type, file_data, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [id, req.userId, title.trim(), cat, name, file.type, file.base64, file.bytes.length],
        );
      } else {
        await db.run(
          "INSERT INTO documents (id, user_id, title, category, file_name, file_type, file_data) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [id, req.userId, title.trim(), cat, name, file.type, file.base64],
        );
      }
    }
    await deps.onUpload?.(req.userId);
    res.json({ success: true, id });
  });

  // The file itself, only for its owner. Anyone else gets the same 404 as for a missing document.
  app.get("/api/documents/:id/file", requireAuth, async (req: any, res) => {
    const doc = await db.get(
      `SELECT title, file_name, file_type, file_data, ${storageColumns ? "storage_key" : "NULL AS storage_key"} FROM documents WHERE id = ? AND user_id = ?`,
      [req.params.id, req.userId],
    );
    if (!doc) return res.status(404).json({ error: "Document not found" });
    let bytes: Buffer;
    if (doc.storage_key && storage) {
      try {
        bytes = await storage.get(doc.storage_key);
      } catch (err: any) {
        console.error("[vault] could not read stored file", doc.storage_key, err?.message || err);
        return res.status(502).json({ error: "Could not load the file. Try again." });
      }
    } else if (doc.file_data) {
      bytes = decodeStoredFileData(doc.file_data);
    } else if (doc.storage_key) {
      return res.status(503).json({ error: "File storage is not configured on this server." });
    } else {
      return res.status(404).json({ error: "This document has no file attached." });
    }
    const type = doc.file_type && ALLOWED_TYPES[doc.file_type] ? doc.file_type : "application/octet-stream";
    res.setHeader("Content-Type", type === "text/plain" ? "text/plain; charset=utf-8" : type);
    res.setHeader("Content-Disposition", attachmentHeader(doc.file_name || doc.title || "document"));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.send(bytes);
  });

  app.delete("/api/documents/:id", requireAuth, async (req: any, res) => {
    const doc = await db.get(
      `SELECT ${storageColumns ? "storage_key" : "NULL AS storage_key"} FROM documents WHERE id = ? AND user_id = ?`,
      [req.params.id, req.userId],
    );
    if (!doc) return res.status(404).json({ error: "Document not found" });
    if (doc.storage_key) {
      // The file goes first, so a failure leaves the row (and the member can try again)
      // rather than a forgotten copy of their document in the bucket.
      if (!storage) return res.status(503).json({ error: "File storage is not configured on this server." });
      try {
        await storage.remove(doc.storage_key);
      } catch (err: any) {
        console.error("[vault] could not remove stored file", doc.storage_key, err?.message || err);
        return res.status(502).json({ error: "Could not delete the file. Try again." });
      }
    }
    await db.run("DELETE FROM documents WHERE id = ? AND user_id = ?", [req.params.id, req.userId]);
    res.json({ success: true });
  });
}

export type CopyOptions = { apply?: boolean; clear?: boolean; batchSize?: number; log?: (line: string) => void };
export type CopyReport = { scanned: number; copied: number; cleared: number; bytes: number; skipped: { id: string; reason: string }[] };

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/**
 * Copies files kept in documents.file_data into object storage (scripts/copy-documents-to-storage.ts).
 * - Dry run unless apply is set: it only reports what it would do.
 * - apply: uploads each file, reads it back to check it, then sets storage_key and file_size.
 *   file_data stays, so nothing is lost if something goes wrong.
 * - apply + clear: for rows already in the bucket, checks the stored copy again and only
 *   then sets file_data to NULL.
 * Safe to re-run: rows already copied are not uploaded again, and each update is conditional.
 */
export async function copyDocumentsToStorage(db: Db, storage: FileStorage, opts: CopyOptions = {}): Promise<CopyReport> {
  const { apply = false, clear = false, batchSize = 50, log = () => {} } = opts;
  const report: CopyReport = { scanned: 0, copied: 0, cleared: 0, bytes: 0, skipped: [] };
  let after = "";
  for (;;) {
    const rows = await db.all(
      "SELECT id, user_id, file_type, file_data, storage_key FROM documents WHERE file_data IS NOT NULL AND id > ? ORDER BY id LIMIT ?",
      [after, batchSize],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      after = row.id;
      report.scanned++;
      const bytes = decodeStoredFileData(row.file_data);
      if (bytes.length === 0) {
        report.skipped.push({ id: row.id, reason: "file_data holds no file" });
        continue;
      }
      let key: string | null = row.storage_key;
      if (!key) {
        key = documentKey(row.user_id, row.id);
        if (!apply) {
          log(`would copy ${row.id} (${bytes.length} bytes) to ${key}`);
        } else {
          try {
            await storage.put(key, bytes, row.file_type && ALLOWED_TYPES[row.file_type] ? row.file_type : "application/octet-stream");
            if (sha256(await storage.get(key)) !== sha256(bytes)) throw new Error("stored copy does not match");
          } catch (err: any) {
            report.skipped.push({ id: row.id, reason: `upload failed: ${err?.message || err}` });
            continue;
          }
          const r = await db.run("UPDATE documents SET storage_key = ?, file_size = ? WHERE id = ? AND storage_key IS NULL", [key, bytes.length, row.id]);
          if (r.changes === 1) log(`copied ${row.id} (${bytes.length} bytes)`);
        }
        report.copied++;
        report.bytes += bytes.length;
      }
      if (clear) {
        if (!apply) {
          log(`would clear file_data for ${row.id}`);
          report.cleared++;
          continue;
        }
        const stored = await storage.get(key).catch(() => null);
        if (!stored || sha256(stored) !== sha256(bytes)) {
          report.skipped.push({ id: row.id, reason: "stored copy missing or different; file_data kept" });
          continue;
        }
        const r = await db.run("UPDATE documents SET file_data = NULL WHERE id = ? AND storage_key = ?", [row.id, key]);
        if (r.changes === 1) {
          report.cleared++;
          log(`cleared file_data for ${row.id}`);
        }
      }
    }
  }
  return report;
}
