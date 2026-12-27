// Copies Vault files that still live in documents.file_data into object storage.
// Dry run by default: it lists what it would do and changes nothing.
//
//   npm run storage:copy-documents                       # dry run
//   npm run storage:copy-documents -- --apply            # upload, verify, set storage_key (file_data kept)
//   npm run storage:copy-documents -- --apply --clear    # also clear file_data once the stored copy checks out
//
// Needs DATABASE_URL_UNPOOLED (or DATABASE_URL) and the storage settings
// (AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION,
// STORAGE_BUCKET), and `npm run migrate` first. Safe to re-run: copied rows are
// skipped. Try it on a Neon branch before the real database.
import { config as loadDotenv } from "dotenv";
import { createDb, resolveDirectUrl, DIRECT_URL_NAMES } from "../src/db.ts";
import { createStorage } from "../src/storage.ts";
import { copyDocumentsToStorage, hasStorageColumns } from "../src/documents.ts";

loadDotenv({ quiet: true });

const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const clear = args.has("--clear");

const url = resolveDirectUrl(process.env);
if (!url) {
  console.error(`Set one of ${DIRECT_URL_NAMES.join(", ")} first.`);
  process.exit(1);
}
const storage = createStorage(process.env);
if (!storage) {
  console.error("Set AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION and STORAGE_BUCKET first.");
  process.exit(1);
}

const db = await createDb({ ...process.env, DATABASE_URL: url }, true);
try {
  if (!(await hasStorageColumns(db))) {
    console.error("documents.storage_key is missing. Run `npm run migrate` first.");
    process.exit(1);
  }
  console.log(`${apply ? "Copying" : "Dry run (add --apply to copy)"}: documents.file_data -> bucket "${storage.bucket}"${clear ? ", then clearing file_data" : ""}`);
  const report = await copyDocumentsToStorage(db, storage, { apply, clear, log: (line) => console.log(`  ${line}`) });
  const verb = apply ? "" : "would be ";
  console.log(`Scanned ${report.scanned} rows with file_data. ${report.copied} ${verb}copied (${report.bytes} bytes).${clear ? ` ${report.cleared} ${verb}cleared.` : ""}`);
  for (const s of report.skipped) console.log(`  skipped ${s.id}: ${s.reason}`);
  if (report.skipped.length) process.exitCode = 2;
} finally {
  await db.close();
}
