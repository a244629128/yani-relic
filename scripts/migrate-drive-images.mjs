// scripts/migrate-drive-images.mjs
//
// Copies Google Drive-hosted product photos into Supabase Storage and
// rewrites the products rows to point at the Supabase public URLs.
//
// Why: Drive links (lh3.googleusercontent.com/d/<fileId>) work only while the
// file stays publicly shared, and Google rate-limits hotlinking. Storefront
// images should live in our own bucket.
//
// Run with:
//   node scripts/migrate-drive-images.mjs           # dry run — prints the plan
//   node scripts/migrate-drive-images.mjs --apply   # actually upload + update
//   node scripts/migrate-drive-images.mjs --apply --id r-01 --id r-02
//
// Idempotent: URLs already on Supabase (or any non-Drive host) are left alone,
// so re-running after a partial failure only picks up what is still on Drive.

import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";

config({ path: ".env.local" });

const BUCKET = "relics";
const MAX_BYTES = 15 * 1024 * 1024; // same paranoid cap as lib/client-upload.js

// Mirrors ALLOWED_EXT in lib/products-actions.js (image half only).
const EXT_BY_MIME = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
};

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const onlyIds = args.flatMap((a, i) => (a === "--id" ? [args[i + 1]] : [])).filter(Boolean);

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !service) {
  console.error(
    "Missing env vars. Make sure .env.local has NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY"
  );
  process.exit(1);
}

const sb = createClient(url, service, { auth: { persistSession: false } });

/**
 * Recognises the Drive URL shapes people actually paste and returns the file id.
 * Returns null for anything that is not a Drive link.
 */
function driveFileId(src) {
  if (typeof src !== "string") return null;
  let u;
  try {
    u = new URL(src);
  } catch {
    return null; // relative path like /relics/foo.jpg
  }
  const host = u.hostname;
  // https://lh3.googleusercontent.com/d/<id>  (the direct-image form)
  if (host === "lh3.googleusercontent.com") {
    const m = u.pathname.match(/^\/d\/([^/=]+)/);
    return m ? m[1] : null;
  }
  // https://drive.google.com/file/d/<id>/view  |  /uc?id=<id>  |  /open?id=<id>
  // https://drive.usercontent.google.com/download?id=<id>
  if (host === "drive.google.com" || host === "drive.usercontent.google.com") {
    const m = u.pathname.match(/\/file\/d\/([^/]+)/);
    if (m) return m[1];
    return u.searchParams.get("id");
  }
  return null;
}

function randomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * Downloads a Drive file and uploads it to Supabase Storage.
 * Returns the new public URL.
 */
async function copyToSupabase(fileId, label) {
  // The /d/<id>=s0 suffix asks Drive for the original, unscaled bytes.
  const res = await fetch(`https://lh3.googleusercontent.com/d/${fileId}=s0`, {
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(
      `Drive returned ${res.status} — is the file shared with "Anyone with the link"?`
    );
  }

  const mime = (res.headers.get("content-type") || "").split(";")[0].trim();
  const ext = EXT_BY_MIME[mime];
  if (!ext) {
    // A Drive file that is not shared publicly answers with an HTML sign-in
    // page and a 200, so this is the common failure — report it as such.
    throw new Error(
      `Unexpected content-type "${mime || "unknown"}" (not a public image file)`
    );
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error("Drive returned an empty body");
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error(
      `Image is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB (cap is 15 MB)`
    );
  }

  const path = `drive-${Date.now()}-${randomSuffix()}.${ext}`;
  const { error } = await sb.storage.from(BUCKET).upload(path, bytes, {
    contentType: mime,
    upsert: false,
  });
  if (error) throw new Error(error.message || "Supabase upload failed");

  const { data: pub } = sb.storage.from(BUCKET).getPublicUrl(path);
  console.log(`      ↑ ${label} → ${path} (${(bytes.byteLength / 1024).toFixed(0)} KB)`);
  return pub.publicUrl;
}

async function main() {
  let query = sb.from("products").select("id, name, images, video").order("id");
  if (onlyIds.length > 0) query = query.in("id", onlyIds);

  const { data: rows, error } = await query;
  if (error) {
    console.error("Could not read products:", error.message);
    process.exit(1);
  }

  console.log(
    `${apply ? "APPLY" : "DRY RUN"} · ${rows.length} product${rows.length === 1 ? "" : "s"} scanned` +
      (onlyIds.length ? ` (filtered to ${onlyIds.join(", ")})` : "")
  );
  console.log("");

  let touchedProducts = 0;
  let movedImages = 0;
  const failures = [];

  for (const row of rows) {
    const images = Array.isArray(row.images) ? row.images : [];
    const driveHits = images
      .map((src, i) => ({ src, i, fileId: driveFileId(src) }))
      .filter((x) => x.fileId);

    // video.poster can hold a Drive link too; video.src is never a Drive file.
    const posterId = driveFileId(row.video?.poster);

    if (driveHits.length === 0 && !posterId) continue;

    touchedProducts++;
    console.log(`  ${row.id} — ${row.name}`);
    for (const hit of driveHits) {
      console.log(`    [${hit.i}] ${hit.src}`);
    }
    if (posterId) console.log(`    [video poster] ${row.video.poster}`);

    if (!apply) {
      movedImages += driveHits.length + (posterId ? 1 : 0);
      console.log("");
      continue;
    }

    const nextImages = [...images];
    let rowFailed = false;

    for (const hit of driveHits) {
      try {
        nextImages[hit.i] = await copyToSupabase(hit.fileId, `[${hit.i}]`);
        movedImages++;
      } catch (err) {
        rowFailed = true;
        failures.push(`${row.id} [${hit.i}]: ${err.message}`);
        console.log(`      ✗ [${hit.i}] ${err.message}`);
      }
    }

    let nextVideo = row.video;
    if (posterId) {
      try {
        const poster = await copyToSupabase(posterId, "[video poster]");
        nextVideo = { ...row.video, poster };
        movedImages++;
      } catch (err) {
        rowFailed = true;
        failures.push(`${row.id} [video poster]: ${err.message}`);
        console.log(`      ✗ [video poster] ${err.message}`);
      }
    }

    // Write whatever succeeded. A partial write is safe because the untouched
    // entries are still their original Drive URLs, which a re-run picks up.
    const patch = { images: nextImages };
    if (nextVideo !== row.video) patch.video = nextVideo;
    const { error: upErr } = await sb.from("products").update(patch).eq("id", row.id);
    if (upErr) {
      failures.push(`${row.id}: DB update failed — ${upErr.message}`);
      console.log(`      ✗ DB update failed: ${upErr.message}`);
    } else {
      console.log(`      ✓ ${row.id} updated${rowFailed ? " (partially)" : ""}`);
    }
    console.log("");
  }

  if (touchedProducts === 0) {
    console.log("No Drive-hosted images found. Nothing to do.");
    return;
  }

  console.log("—");
  console.log(
    apply
      ? `Moved ${movedImages} image${movedImages === 1 ? "" : "s"} across ${touchedProducts} product${touchedProducts === 1 ? "" : "s"}.`
      : `Would move ${movedImages} image${movedImages === 1 ? "" : "s"} across ${touchedProducts} product${touchedProducts === 1 ? "" : "s"}. Re-run with --apply.`
  );

  if (failures.length > 0) {
    console.log("");
    console.log(`${failures.length} failure${failures.length === 1 ? "" : "s"}:`);
    for (const f of failures) console.log(`  • ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
