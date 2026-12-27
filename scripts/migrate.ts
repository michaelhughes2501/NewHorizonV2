// Applies every file in migrations/ (in name order) to the database in DATABASE_URL_UNPOOLED
// (or DATABASE_URL). Every statement uses IF NOT EXISTS, so re-running is safe.
//   DATABASE_URL_UNPOOLED=postgres://... npm run migrate
import { config as loadDotenv } from "dotenv";
import pg from "pg";
import { SCHEMA_SQL, resolveDirectUrl, DIRECT_URL_NAMES } from "../src/db.ts";

loadDotenv({ quiet: true });

const url = resolveDirectUrl(process.env);
if (!url) {
  console.error(`Set one of ${DIRECT_URL_NAMES.join(", ")} first.`);
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(SCHEMA_SQL);
  console.log("Schema is up to date.");
} finally {
  await client.end();
}
