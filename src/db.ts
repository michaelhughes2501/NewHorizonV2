// Postgres access for NewHorizonV2.
//
// Production talks to Neon through DATABASE_URL (the pooled connection
// string). Without DATABASE_URL, outside production (or with DB_DRIVER=pglite),
// the server runs on PGlite: a real Postgres compiled to WebAssembly, kept in
// memory, so tests and quick local runs need no database server.
//
// The API keeps the shape the SQLite code had, but async:
//   await db.get(sql, params)  -> first row or undefined
//   await db.all(sql, params)  -> rows
//   await db.run(sql, params)  -> { changes }
// SQL may use "?" placeholders; they become $1, $2, ... before the query runs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Every file in migrations/, in name order. Each statement is safe to re-run.
const MIGRATIONS_DIR = path.join(here, "..", "migrations");
export const SCHEMA_SQL = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"))
  .join("\n");

export type Db = {
  kind: "postgres" | "pglite";
  get: (sql: string, params?: unknown[]) => Promise<any>;
  all: (sql: string, params?: unknown[]) => Promise<any[]>;
  run: (sql: string, params?: unknown[]) => Promise<{ changes: number }>;
  exec: (sql: string) => Promise<void>;
  close: () => Promise<void>;
};

// "?" outside quotes becomes $1, $2, ... Quoted text ('...', "...") is left alone.
export function toPositional(sql: string): string {
  let out = "";
  let n = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += sql[++i]; } else { quote = null; }
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

// COUNT(*) comes back as int8; the API compares it with numbers.
const INT8 = 20;
const TIMESTAMPTZ = 1184;
const toNumber = (v: string | null) => (v === null ? null : Number(v));
const toIso = (v: string | null) => (v === null ? null : new Date(v).toISOString());

type RawQuery = (text: string, params: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null; affectedRows?: number }>;

function wrap(kind: Db["kind"], query: RawQuery, exec: (sql: string) => Promise<unknown>, close: () => Promise<void>): Db {
  const q = (sql: string, params: unknown[] = []) => query(toPositional(sql), params);
  return {
    kind,
    get: async (sql, params) => (await q(sql, params)).rows[0],
    all: async (sql, params) => (await q(sql, params)).rows,
    run: async (sql, params) => {
      const r = await q(sql, params);
      return { changes: Number(r.rowCount ?? r.affectedRows ?? 0) };
    },
    exec: async (sql) => { await exec(sql); },
    close,
  };
}

async function createPgDb(connectionString: string): Promise<Db> {
  const { default: pg } = await import("pg");
  pg.types.setTypeParser(INT8, toNumber as any);
  pg.types.setTypeParser(TIMESTAMPTZ, toIso as any);
  const pool = new pg.Pool({ connectionString, max: Number(process.env.PG_POOL_MAX || 5) });
  pool.on("error", (err) => console.error("[db] idle client error:", err.message));
  return wrap("postgres", (t, p) => pool.query(t, p as any[]), (s) => pool.query(s), () => pool.end());
}

async function createPgliteDb(): Promise<Db> {
  const { PGlite, types } = await import("@electric-sql/pglite");
  const pglite = new PGlite({ parsers: { [types.INT8]: toNumber, [types.TIMESTAMPTZ]: toIso } });
  await pglite.exec(SCHEMA_SQL);
  return wrap("pglite", (t, p) => pglite.query(t, p), (s) => pglite.exec(s), () => pglite.close());
}

// Env-name resolution. Plain names are canonical; the V2_* prefixed names a
// Vercel-Neon integration can inject are accepted as fallbacks so a prefixed
// integration never leaves the app blind to its own database. Errors name the
// accepted variables only, never values.
export const POOLED_URL_NAMES = ["DATABASE_URL", "V2_DATABASE_URL"] as const;
export const DIRECT_URL_NAMES = ["DIRECT_URL", "DATABASE_URL_UNPOOLED", "V2_DATABASE_URL_UNPOOLED"] as const;

const firstSet = (env: NodeJS.ProcessEnv, names: readonly string[]) => {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
};

/** Pooled connection string for runtime queries. */
export const resolveDatabaseUrl = (env: NodeJS.ProcessEnv = process.env) =>
  firstSet(env, POOLED_URL_NAMES);

/** Unpooled/direct connection string for migrations and imports. Falls back
 *  to the pooled string only when no direct name is set. */
export const resolveDirectUrl = (env: NodeJS.ProcessEnv = process.env) =>
  firstSet(env, DIRECT_URL_NAMES) ?? resolveDatabaseUrl(env);

export async function createDb(env: NodeJS.ProcessEnv = process.env, production = true): Promise<Db> {
  const url = resolveDatabaseUrl(env);
  if (url) return createPgDb(url);
  if (production && env.DB_DRIVER !== "pglite") {
    throw new Error(
      `Missing required environment variable: one of ${POOLED_URL_NAMES.join(", ")} must be set in production. ` +
      "Set DB_DRIVER to pglite only for a throwaway local run.",
    );
  }
  console.warn(`[db] ${POOLED_URL_NAMES.join(" / ")} is not set: using an in-memory Postgres (PGlite). Data is lost on restart.`);
  return createPgliteDb();
}

// A Postgres unique-constraint violation (duplicate username, email, member, ...).
export const isUniqueViolation = (e: any) => e?.code === "23505";
