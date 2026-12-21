/*
 * Syncs sticker + template images from this repo into Firestore.
 *
 * For every image file it builds a jsDelivr CDN URL and writes the matching
 * Firestore document, so the app picks it up. The repo is the source of truth.
 *
 *   node sync.js            upsert (add / update; never deletes)
 *   node sync.js --prune    also remove Firestore entries whose files/categories
 *                           no longer exist here (full reconcile)
 *   --only designs          write the designs list (or: stickers, templates) and nothing else (no config,
 *                           no files: publish those first with r2-staging.js)
 *   --env staging           target the staging project instead of production
 *   --dry-run               write NOTHING: no Firestore, no R2 upload. Converts
 *                           and reports only. Use this to check a change.
 *
 * Environments with an `r2EnvFile` also publish WebP copies of every image to
 * Cloudflare R2 and write config/assets (see r2.js). Production has none yet,
 * so a production sync is unchanged.
 *
 * Setup: see README.md (edit CONFIG below, add serviceAccountKey.json,
 * run `npm install`).
 */

const admin = require("firebase-admin");
const fs = require("fs");
const path = require("path");
const { publishToR2 } = require("./r2");
const { syncFonts } = require("./fonts");

// ===== EDIT THESE =========================================================
const CONFIG = {
  githubUser: "PrakashNayakP", // <-- your GitHub username
  githubRepo: "cdn-static-a7f3", // <-- your repo name
  branch: "main",
};
// ==========================================================================

const PRUNE = process.argv.includes("--prune");
const DRY_RUN = process.argv.includes("--dry-run");
const onlyFlag = process.argv.indexOf("--only");
const ONLY = onlyFlag === -1 ? null : process.argv[onlyFlag + 1];
if (onlyFlag !== -1 && !["designs", "stickers", "templates"].includes(ONLY)) {
  console.error('✗ --only supports "designs", "stickers" and "templates".');
  process.exit(1);
}
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];

if (CONFIG.githubUser === "YOUR_GITHUB_USERNAME") {
  console.error("✗ Edit CONFIG.githubUser in sync.js first.");
  process.exit(1);
}
// --env selects the Firebase project. Production stays the default so a bare
// `npm run sync` behaves exactly as before.
//   node sync.js --env staging   -> kannada-poster-maker-stg (debug builds)
const ENVIRONMENTS = {
  prod: { projectId: "kannada-poster-maker", keyFile: "serviceAccountKey.json" },
  staging: {
    projectId: "kannada-poster-maker-stg",
    keyFile: "serviceAccountKey.staging.json",
    // Bucket belaku-assets-staging (see r2.js). Production gets its own bucket
    // and file once staging is proven.
    r2EnvFile: ".env.r2",
  },
};
const envFlag = process.argv.indexOf("--env");
const ENV_NAME = envFlag === -1 ? "prod" : process.argv[envFlag + 1];
const ENV = ENVIRONMENTS[ENV_NAME];
if (!ENV) {
  console.error(
    `✗ Unknown --env "${ENV_NAME}". Use one of: ${Object.keys(ENVIRONMENTS).join(", ")}.`
  );
  process.exit(1);
}

const keyPath = `./${ENV.keyFile}`;
if (!fs.existsSync(keyPath)) {
  console.error(
    `✗ ${ENV.keyFile} missing — download a service-account key for ` +
      `${ENV.projectId} (Firebase console → Project settings → Service accounts).`
  );
  process.exit(1);
}
const serviceAccount = require(keyPath);
// A key saved under the wrong filename would otherwise silently write one
// project's catalog into the other.
if (serviceAccount.project_id !== ENV.projectId) {
  console.error(
    `✗ ${ENV.keyFile} belongs to "${serviceAccount.project_id}", ` +
      `expected "${ENV.projectId}". Refusing to sync.`
  );
  process.exit(1);
}
console.log(`→ Target: ${ENV_NAME} (${ENV.projectId})`);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});
const db = admin.firestore();

function cdnUrl(relPath) {
  const clean = relPath.split(path.sep).join("/");
  return (
    `https://cdn.jsdelivr.net/gh/${CONFIG.githubUser}/` +
    `${CONFIG.githubRepo}@${CONFIG.branch}/${clean}`
  );
}

function listImages(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => IMAGE_EXT.includes(path.extname(f).toLowerCase()))
    .sort();
}

/**
 * Resolves a "premium" catalog entry to the value stored in `items`: an image
 * filename becomes its CDN URL; anything else (an emoji, a quote) is kept as-is.
 */
function resolvePremium(subdir, id, entry) {
  if (IMAGE_EXT.includes(path.extname(entry).toLowerCase())) {
    return cdnUrl(path.join(subdir, id, entry));
  }
  return entry;
}

/**
 * Resolves the keys of a search-metadata map ({ itemKey: "keywords" }) the same
 * way items are resolved — a filename becomes its CDN URL, an emoji / quote text
 * is kept as-is — so the app can look it up by the item's stored value.
 */
function resolveMap(subdir, id, map) {
  const out = {};
  for (const [key, val] of Object.entries(map || {})) {
    out[resolvePremium(subdir, id, key)] = val;
  }
  return out;
}

/** Writes `docs`, and (only with --prune) deletes docs not in `docs`. */
async function reconcile(collection, docs) {
  const batch = db.batch();

  for (const [id, data] of Object.entries(docs)) {
    batch.set(db.collection(collection).doc(id), data);
  }

  let removed = 0;
  if (PRUNE) {
    const snapshot = await db.collection(collection).get();
    for (const doc of snapshot.docs) {
      if (!docs[doc.id]) {
        batch.delete(doc.ref);
        removed++;
      }
    }
  }

  await batch.commit();
  console.log(
    `  ${collection}: ${Object.keys(docs).length} written` +
      (PRUNE ? `, ${removed} removed` : "")
  );
}

async function syncStickers() {
  const catalog = JSON.parse(fs.readFileSync("./catalog.json", "utf8"));
  const docs = {};

  for (const cat of catalog.stickers) {
    const imageUrls = listImages(path.join("stickers", cat.id)).map((f) =>
      cdnUrl(path.join("stickers", cat.id, f))
    );
    const items = [...(cat.emojis || []), ...imageUrls];

    // Skip empty categories so the app doesn't show a blank tab.
    if (items.length === 0) continue;

    const premium = (cat.premium || []).map((e) =>
      resolvePremium("stickers", cat.id, e)
    );

    docs[cat.id] = {
      name: cat.name,
      order: cat.order,
      items,
      premium,
      tags: resolveMap("stickers", cat.id, cat.tags),
      desc: resolveMap("stickers", cat.id, cat.desc),
    };
  }

  await reconcile("stickers", docs);
}

async function syncTemplates() {
  const catalog = JSON.parse(fs.readFileSync("./catalog.json", "utf8"));
  const docs = {};

  for (const cat of catalog.templates || []) {
    // `stagingOnly` files stay out of production until they are taken off that list.
    const held = new Set(ENV_NAME === "prod" ? cat.stagingOnly || [] : []);
    const imageUrls = listImages(path.join("templates", cat.id))
      .filter((f) => !held.has(f))
      .map((f) => cdnUrl(path.join("templates", cat.id, f)));

    // Skip empty categories so the app doesn't show a blank tab.
    if (imageUrls.length === 0) continue;

    const premium = (cat.premium || []).map((e) =>
      resolvePremium("templates", cat.id, e)
    );

    docs[cat.id] = {
      name: cat.name,
      order: cat.order,
      items: imageUrls,
      premium,
      tags: resolveMap("templates", cat.id, cat.tags),
      desc: resolveMap("templates", cat.id, cat.desc),
    };
  }

  await reconcile("templates", docs);
}

/**
 * Editable "designs": each catalog item points to a layout JSON and a
 * full-composite thumbnail under designs/<catId>/<id>.{json,png}. Only items
 * whose .json file exists are written, so catalog entries can be scaffolded
 * ahead of their assets without creating broken cards in the app.
 */
async function syncDesigns() {
  const catalog = JSON.parse(fs.readFileSync("./catalog.json", "utf8"));
  const docs = {};

  for (const cat of catalog.designs || []) {
    const items = (cat.items || [])
      .filter((it) =>
        // `stagingOnly` items wait for an app update that understands them.
        (ENV_NAME !== "prod" || !it.stagingOnly) &&
        // `prodOnly` items are being retired: gone from staging, live until the next release.
        (ENV_NAME === "prod" || !it.prodOnly) &&
        fs.existsSync(path.join("designs", cat.id, `${it.id}.json`))
      )
      .map((it) => ({
        name: it.name || "",
        json: cdnUrl(path.join("designs", cat.id, `${it.id}.json`)),
        thumb: cdnUrl(path.join("designs", cat.id, `${it.id}.${fs.existsSync(path.join("designs", cat.id, `${it.id}.jpg`)) ? "jpg" : "png"}`)),
        premium: !!it.premium,
        tags: it.tags || "",
      }));

    // Skip empty categories so the app doesn't show a blank tab.
    if (items.length === 0) continue;

    docs[cat.id] = { name: cat.name, order: cat.order, items };
  }

  await reconcile("designs", docs);
}

async function syncQuotes() {
  const data = JSON.parse(fs.readFileSync("./quotes.json", "utf8"));
  const docs = {};

  for (const cat of data.quotes || []) {
    if (!cat.quotes || cat.quotes.length === 0) continue;
    docs[cat.id] = {
      name: cat.name,
      order: cat.order,
      quotes: cat.quotes,
      premium: cat.premium || [],
      tags: resolveMap("quotes", cat.id, cat.tags),
      desc: resolveMap("quotes", cat.id, cat.desc),
    };
  }

  await reconcile("quotes", docs);
}

/**
 * Writes config.json to Firestore config/ads (the app's remote ad config).
 * A single document, so it's a plain overwrite — config.json is the source of
 * truth. Keys starting with "_" are documentation only and are stripped.
 */
async function syncConfig() {
  if (!fs.existsSync("./config.json")) return;

  const config = JSON.parse(fs.readFileSync("./config.json", "utf8"));
  // Strip every doc-only key, not just "_comment", so notes can be added
  // next to the field they explain without leaking into Firestore.
  for (const k of Object.keys(config)) if (k.startsWith("_")) delete config[k];

  await db.collection("config").doc("ads").set(config);
  console.log("  config/ads: written");
}

/**
 * Writes app-config.json to Firestore config/app (privacy policy URL, Play
 * Store URL, support email — see docs/asset-management.md). Same shape as
 * syncConfig(): a plain overwrite, app-config.json is the source of truth.
 */
async function syncAppConfig() {
  if (!fs.existsSync("./app-config.json")) return;

  const config = JSON.parse(fs.readFileSync("./app-config.json", "utf8"));
  // Strip every doc-only key, not just "_comment", so notes can be added
  // next to the field they explain without leaking into Firestore.
  for (const k of Object.keys(config)) if (k.startsWith("_")) delete config[k];

  await db.collection("config").doc("app").set(config);
  console.log("  config/app: written");
}

(async () => {
  console.log(
    `Syncing to gh/${CONFIG.githubUser}/${CONFIG.githubRepo}@${CONFIG.branch}` +
      (PRUNE ? "  (prune ON)" : "")
  );
  if (ONLY) {
    if (DRY_RUN) console.log("  DRY RUN — nothing written");
    else await { designs: syncDesigns, stickers: syncStickers, templates: syncTemplates }[ONLY]();
    console.log(`✓ Only ${ONLY}.`);
    process.exit(0);
  }
  if (DRY_RUN) {
    console.log("  DRY RUN — Firestore catalog/config writes skipped");
  } else {
    await syncQuotes();
    await syncStickers();
    await syncTemplates();
    await syncDesigns();
    await syncConfig();
    await syncAppConfig();
  }
  // Fonts are served from R2 where the environment has it, else from jsDelivr.
  let fontBase = cdnUrl("").replace(/\/$/, "");
  if (ENV.r2EnvFile) {
    fontBase = await publishToR2({ db, envFile: ENV.r2EnvFile, dryRun: DRY_RUN });
  } else {
    console.log(`  R2: not configured for ${ENV_NAME} — skipped`);
  }
  await syncFonts({ db, base: fontBase, dryRun: DRY_RUN });
  console.log(DRY_RUN ? "✓ Dry run complete (nothing written)." : "✓ Sync complete.");
  process.exit(0);
})().catch((e) => {
  console.error("✗ Sync failed:", e.message);
  process.exit(1);
});
