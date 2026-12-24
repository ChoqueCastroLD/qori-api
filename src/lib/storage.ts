import { AwsClient } from "aws4fetch";

// Cloudflare R2 (S3-compatible) object storage. Credentials live in env only.
const ENDPOINT = process.env.R2_ENDPOINT || ""; // https://<acct>.r2.cloudflarestorage.com
const BUCKET = process.env.R2_BUCKET || "";
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
// Public base for serving objects (custom domain), no trailing slash.
const PUBLIC_BASE = (process.env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");

export function storageConfigured(): boolean {
  return !!(ENDPOINT && BUCKET && ACCESS_KEY_ID && SECRET_ACCESS_KEY && PUBLIC_BASE);
}

const aws = new AwsClient({
  accessKeyId: ACCESS_KEY_ID,
  secretAccessKey: SECRET_ACCESS_KEY,
  region: "auto",
  service: "s3",
});

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024; // 6 MB

export function extForType(contentType: string): string | null {
  return EXT[contentType.toLowerCase()] ?? null;
}

/** What the bytes really are, whatever the browser claims. */
export function sniffImage(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(4, 8) === "ftyp" && /avif|avis/.test(ascii(8, 24))) return "image/avif";
  return null;
}

/** Validate an uploaded image by size and actual content. */
export async function readImage(file: File): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string; ext: string } | { error: "too_large" | "unsupported_type" }> {
  if (file.size > MAX_UPLOAD_BYTES) return { error: "too_large" };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffImage(bytes);
  const ext = type ? extForType(type) : null;
  return type && ext ? { bytes, type, ext } : { error: "unsupported_type" };
}

export const publicBase = () => PUBLIC_BASE;

/** Upload bytes to R2 under `key`, returning the public URL. Throws on failure. */
export async function uploadObject(key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<string> {
  if (!storageConfigured()) throw new Error("storage_not_configured");
  const url = `${ENDPOINT}/${BUCKET}/${key}`;
  const res = await aws.fetch(url, {
    method: "PUT",
    body: bytes,
    headers: { "content-type": contentType, "cache-control": "public, max-age=31536000, immutable" },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`r2_put_failed ${res.status} ${body.slice(0, 200)}`);
  }
  return `${PUBLIC_BASE}/${key}`;
}
