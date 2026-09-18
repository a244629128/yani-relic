// lib/drive-import.js
//
// Turns Google Drive image links into images we host ourselves.
//
// Drive links only work while the file stays publicly shared, and Google
// rate-limits hotlinking — so a Drive URL is never allowed to reach the
// products table. saveProduct() runs every image through here on the way in,
// and scripts/migrate-drive-images.mjs uses the same code to sweep rows that
// predate that.
//
// SERVER ONLY — pulls in sharp and the service-role Supabase client. Never
// import this from a client component.

import sharp from "sharp";
import { createAdminSupabase } from "./supabase.js";

const BUCKET = "relics";

// Matches the client-side resize in lib/client-upload.js, so a photo looks the
// same whether it was dragged into the admin form or imported from Drive.
const MAX_DIM = 1600;
const JPEG_QUALITY = 85;

const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024; // pre-resize ceiling on Drive originals
const FETCH_TIMEOUT_MS = 20_000;

const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

/**
 * Recognises the Drive URL shapes people actually paste and returns the file
 * id, or null for anything that is not a Drive link (including relative paths
 * and URLs already pointing at Supabase).
 *
 * @param {unknown} src
 * @returns {string | null}
 */
export function driveFileId(src) {
  if (typeof src !== "string") return null;
  let u;
  try {
    u = new URL(src);
  } catch {
    return null; // relative path like /relics/foo.jpg
  }
  // https://lh3.googleusercontent.com/d/<id>  (the direct-image form)
  if (u.hostname === "lh3.googleusercontent.com") {
    const m = u.pathname.match(/^\/d\/([^/=]+)/);
    return m ? m[1] : null;
  }
  // https://drive.google.com/file/d/<id>/view | /uc?id=<id> | /open?id=<id>
  // https://drive.usercontent.google.com/download?id=<id>
  if (u.hostname === "drive.google.com" || u.hostname === "drive.usercontent.google.com") {
    const m = u.pathname.match(/\/file\/d\/([^/]+)/);
    if (m) return m[1];
    return u.searchParams.get("id");
  }
  return null;
}

function randomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}

async function downloadDriveFile(fileId) {
  // The =s0 suffix asks Drive for the original, unscaled bytes.
  const res = await fetch(`https://lh3.googleusercontent.com/d/${fileId}=s0`, {
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(
      `Drive returned ${res.status} — is the file shared with "Anyone with the link"?`
    );
  }

  const mime = (res.headers.get("content-type") || "").split(";")[0].trim();
  if (!IMAGE_MIME.has(mime)) {
    // A file that is not shared publicly answers with an HTML sign-in page and
    // a 200, so this is the common failure — name it plainly.
    throw new Error(
      `Link did not return a public image (content-type "${mime || "unknown"}")`
    );
  }

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    throw new Error(`Image is too large (${(declared / 1024 / 1024).toFixed(1)} MB)`);
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error("Drive returned an empty body");
  if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
    throw new Error(
      `Image is too large (${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB)`
    );
  }
  return bytes;
}

/**
 * Downsizes to MAX_DIM on the long edge and re-encodes as JPEG. `.rotate()`
 * with no argument bakes in EXIF orientation, which is what the browser path
 * gets from createImageBitmap({imageOrientation:'from-image'}) — without it,
 * phone photos come out sideways.
 */
async function resizeToJpeg(bytes) {
  return sharp(bytes)
    .rotate()
    .resize({ width: MAX_DIM, height: MAX_DIM, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .toBuffer();
}

/**
 * Downloads one Drive image, resizes it, stores it in the relics bucket and
 * returns its public URL.
 *
 * @param {string} fileId
 * @param {{ sb?: import("@supabase/supabase-js").SupabaseClient }} [opts]
 * @returns {Promise<{url: string, bytes: number, path: string}>}
 */
export async function importDriveImage(fileId, { sb } = {}) {
  const client = sb || createAdminSupabase();
  const original = await downloadDriveFile(fileId);

  let payload;
  let contentType;
  try {
    payload = await resizeToJpeg(original);
    contentType = "image/jpeg";
  } catch (err) {
    // A corrupt or exotic file sharp cannot decode should still make it into
    // our bucket — hosting it unresized beats leaving a Drive link behind.
    console.warn(`[drive-import] resize failed for ${fileId}, storing original:`, err);
    payload = original;
    contentType = "image/jpeg";
  }

  const path = `drive-${Date.now()}-${randomSuffix()}.jpg`;
  const { error } = await client.storage
    .from(BUCKET)
    .upload(path, payload, { contentType, upsert: false });
  if (error) throw new Error(error.message || "Supabase upload failed");

  const { data: pub } = client.storage.from(BUCKET).getPublicUrl(path);
  return { url: pub.publicUrl, bytes: payload.byteLength, path };
}

/**
 * Replaces every Drive link in `urls` with a self-hosted one.
 *
 * Fails soft on purpose: if an import fails, the original URL is kept and the
 * reason is returned as a warning. Losing someone's unsaved product edit
 * because Google hiccuped would be worse than briefly storing a Drive link.
 *
 * @param {string[]} urls
 * @param {{ sb?: import("@supabase/supabase-js").SupabaseClient }} [opts]
 * @returns {Promise<{urls: string[], imported: number, warnings: string[]}>}
 */
export async function importDriveUrls(urls, { sb } = {}) {
  const list = Array.isArray(urls) ? [...urls] : [];
  const hits = list
    .map((src, i) => ({ i, src, fileId: driveFileId(src) }))
    .filter((x) => x.fileId);

  if (hits.length === 0) return { urls: list, imported: 0, warnings: [] };

  const client = sb || createAdminSupabase();
  const warnings = [];
  let imported = 0;

  for (const hit of hits) {
    try {
      const { url } = await importDriveImage(hit.fileId, { sb: client });
      list[hit.i] = url;
      imported++;
    } catch (err) {
      warnings.push(`Image ${hit.i + 1}: ${err.message || "Drive import failed"}`);
    }
  }

  return { urls: list, imported, warnings };
}
