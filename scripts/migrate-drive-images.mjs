// scripts/migrate-drive-images.mjs
//
// Sweeps existing products rows for Google Drive image links and re-hosts them
// in Supabase Storage.
//
// saveProduct() already converts Drive links on the way in (see
// lib/drive-import.js), so this is the backfill/repair tool: rows written
// before that existed, or images whose import failed soft and kept the Drive
// URL. Uses the same lib/drive-import.js code as the save path, so resizing
// and naming match exactly.
//
// Run with:
//   node scripts/migrate-drive-images.mjs           # dry run — prints the plan
//   node scripts/migrate-drive-images.mjs --apply   # actually upload + update
//   node scripts/migrate-drive-images.mjs --apply --id r-01 --id r-02
//
// Idempotent: non-Drive URLs are left alone, so re-running after a partial
// failure only picks up what is still on Drive.

import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

// Imported after dotenv so createAdminSupabase() sees the env vars. Both
// modules read process.env lazily, but keeping the order explicit avoids a
// trap for the next person.
const { createAdminSupabase } = await import("../lib/supabase.js");
const { driveFileId, importDriveImage } = await import("../lib/drive-import.js");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const onlyIds = args.flatMap((a, i) => (a === "--id" ? [args[i + 1]] : [])).filter(Boolean);

if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    "Missing env vars. Make sure .env.local has NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY"
  );
  process.exit(1);
}

const sb = createAdminSupabase();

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
    for (const hit of driveHits) console.log(`    [${hit.i}] ${hit.src}`);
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
        const { url, bytes, path } = await importDriveImage(hit.fileId, { sb });
        nextImages[hit.i] = url;
        movedImages++;
        console.log(`      ↑ [${hit.i}] → ${path} (${(bytes / 1024).toFixed(0)} KB)`);
      } catch (err) {
        rowFailed = true;
        failures.push(`${row.id} [${hit.i}]: ${err.message}`);
        console.log(`      ✗ [${hit.i}] ${err.message}`);
      }
    }

    let nextVideo = row.video;
    if (posterId) {
      try {
        const { url, bytes, path } = await importDriveImage(posterId, { sb });
        nextVideo = { ...row.video, poster: url };
        movedImages++;
        console.log(`      ↑ [video poster] → ${path} (${(bytes / 1024).toFixed(0)} KB)`);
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
