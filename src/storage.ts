// Vault files in S3-compatible object storage (Neon Object Storage, Cloudflare
// R2, AWS S3, ...). Same pattern as The Yard's src/storage.ts.
//
// Configure with the bucket's S3 settings (Neon Console > Connect > Storage):
//   AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION
// and STORAGE_BUCKET (the bucket name).
//
// With none of them set, createStorage returns null and uploads stay in
// documents.file_data as before, so local runs and tests need no bucket.
// Partly set (a Neon integration injects the AWS_* names but no bucket name)
// also returns null with a names-only warning: missing object storage must
// never crash the whole API, login and health included.
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

export type FileStorage = {
  bucket: string;
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
};

const REQUIRED = ["AWS_ENDPOINT_URL_S3", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "STORAGE_BUCKET"] as const;

const value = (env: NodeJS.ProcessEnv, name: string) => (env[name] || "").trim();

export function createStorage(env: NodeJS.ProcessEnv): FileStorage | null {
  // Some hosts set AWS_ACCESS_KEY_ID / AWS_REGION for their own use, so only the
  // two settings that are specific to this app decide whether storage is wanted.
  if (!value(env, "AWS_ENDPOINT_URL_S3") && !value(env, "STORAGE_BUCKET")) return null;
  const missing = REQUIRED.filter((name) => !value(env, name));
  if (missing.length) {
    console.error(`[storage] Object storage is partly configured: missing ${missing.join(", ")}. Vault files stay in the database until it is set.`);
    return null;
  }
  const bucket = value(env, "STORAGE_BUCKET");
  const client = new S3Client({
    region: value(env, "AWS_REGION") || "us-east-2",
    endpoint: value(env, "AWS_ENDPOINT_URL_S3"),
    credentials: { accessKeyId: value(env, "AWS_ACCESS_KEY_ID"), secretAccessKey: value(env, "AWS_SECRET_ACCESS_KEY") },
    forcePathStyle: true,
    // S3-compatible stores do not all accept the SDK's default extra checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return {
    bucket,
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType || "application/octet-stream" }));
    },
    async get(key) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

/** The object key for a Vault file: one folder per member. */
export const documentKey = (userId: string, docId: string) => `documents/${userId}/${docId}`;
