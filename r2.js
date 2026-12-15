/*
 * R2 asset publishing, called by sync.js for environments that have an R2
 * bucket configured (staging only, for now).
 *
 * For every image under stickers/, templates/ and designs/ it publishes:
 *   <path-without-ext>.webp          full image: WebP q90, long side <= 2560px
 *   thumbs/<path-without-ext>.webp   grid thumbnail: WebP q80, fits inside 720x1280
 * and every designs/**.json is published as-is (the app rewrites the jsDelivr
 * URLs inside it at load time). video/ (music, sounds, icons and their list for
 * AI videos) is published as-is too.
 *
 * Then it writes Firestore config/assets:
 *   { enabled, thumbnails, base, files: ["stickers/actors/Appu.png|3fa9c1e2b4", ...] }
 * (enabled/thumbnails only when missing — see SWITCH_DEFAULTS.)
 * The app only redirects a jsDelivr URL to R2 when its repo path is listed in
 * `files`, so anything not uploaded keeps loading from jsDelivr. The value
 * after "|" is a content version; the app appends it as ?v= so an edited image
 * gets a fresh URL past every cache.
 *
 * Nothing here touches the existing catalog documents (stickers, templates,
 * designs, quotes, config/ads, config/app).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sharp = require("sharp");
const {
  S3Client,
  ListObjectsV2Command,
  PutObjectCommand,
} = require("@aws-sdk/client-s3");

const ROOTS = ["stickers", "templates", "designs", "fonts", "video"];
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];
// Published as-is (no conversion): font files and their licences.
const RAW_TYPES = {
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
};

// Encoding settings. Full: approved 2026-11-27 (webp-review). Thumbnails:
// 720×1280 box chosen 2026-11-29. A 2-column grid tile is ~480px wide on a
// 1080p phone and ~630px on a 1440p one; Coil shrinks anything bigger to
// the tile anyway, so this looks the same as the full image in every grid
// at ~30% of its size. (v1 used a 360px long side: tall templates came out
// 203px wide and looked blurry.)
// Bump PIPELINE when any of these change: it is part of every file's version,
// so all URLs change and no device keeps an image made with the old settings.
const PIPELINE = "full-q90-2560_thumb-q80-720x1280_v2";
const FULL_MAX_SIDE = 2560; // poster export long side (PosterExporter)
const FULL_OPTS = { quality: 90, alphaQuality: 100, effort: 6 };
const THUMB_BOX = { width: 720, height: 1280 }; // fit inside, never enlarge
const THUMB_OPTS = { quality: 80, alphaQuality: 90, effort: 6 };

// config/assets switches, written only when the document doesn't have them.
//   enabled    — app loads from R2 at all (false = everything from jsDelivr)
//   thumbnails — grids use R2 thumbnails (false = full images in grids too)
const SWITCH_DEFAULTS = { enabled: true, thumbnails: false };

const CACHE_DIR = ".r2-cache";
const CACHE_CONTROL = "public, max-age=31536000, immutable";
const UPLOAD_CONCURRENCY = 6;

const REQUIRED_ENV = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "R2_PUBLIC_BASE",
];

const kb = (n) =>
  n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
const md5 = (buf) => crypto.createHash("md5").update(buf).digest("hex");

function loadR2Env(envFile) {
  if (!fs.existsSync(envFile)) {
    throw new Error(`${envFile} missing (R2 credentials for this environment).`);
  }
  // Parse ourselves rather than process.loadEnvFile, so the credentials stay
  // out of process.env and can't leak into anything else this process runs.
  const env = {};
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`${envFile} is missing: ${missing.join(", ")}`);
  env.R2_PUBLIC_BASE = env.R2_PUBLIC_BASE.replace(/\/+$/, "");
  return env;
}

/** Repo-relative POSIX paths of every publishable file. */
function listAssets() {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else {
        const ext = path.extname(entry.name).toLowerCase();
        const posix = p.split(path.sep).join("/");
        if (posix.startsWith("fonts/")) {
          if ([".ttf", ".otf"].includes(ext) || (ext === ".txt" && posix.startsWith("fonts/licenses/"))) out.push(posix);
        } else if (posix.startsWith("video/")) {
          if ([".ogg", ".m4a", ".json"].includes(ext)) out.push(posix);
        } else if (IMAGE_EXT.includes(ext)) out.push(posix);
        else if (ext === ".json" && posix.startsWith("designs/")) out.push(posix);
      }
    }
  };
  ROOTS.forEach(walk);
  return out.sort();
}

const isImage = (p) => !p.startsWith("fonts/") && IMAGE_EXT.includes(path.extname(p).toLowerCase());
const fullKey = (p) => (isImage(p) ? p.replace(/\.[^.\/]+$/, "") + ".webp" : p);
const thumbKey = (p) => "thumbs/" + fullKey(p);

/** Converts one image, reusing the on-disk cache when the source is unchanged. */
async function convert(repoPath, version) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const fullCache = path.join(CACHE_DIR, `${version}.full.webp`);
  const thumbCache = path.join(CACHE_DIR, `${version}.thumb.webp`);
  if (!fs.existsSync(fullCache) || !fs.existsSync(thumbCache)) {
    // .rotate() applies EXIF orientation so a rotated phone JPEG stays upright.
    await sharp(repoPath)
      .rotate()
      .resize({ width: FULL_MAX_SIDE, height: FULL_MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .webp(FULL_OPTS)
      .toFile(fullCache);
    await sharp(repoPath)
      .rotate()
      .resize({ ...THUMB_BOX, fit: "inside", withoutEnlargement: true })
      .webp(THUMB_OPTS)
      .toFile(thumbCache);
  }
  return { full: fs.readFileSync(fullCache), thumb: fs.readFileSync(thumbCache) };
}

async function listBucket(s3, bucket) {
  const etags = new Map();
  let token;
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })
    );
    for (const o of res.Contents || []) etags.set(o.Key, (o.ETag || "").replace(/"/g, ""));
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return etags;
}

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  });
  await Promise.all(workers);
}

/**
 * Publishes every asset to R2 and (unless dryRun) writes config/assets.
 * dryRun converts and reports, and may list the bucket (read-only), but never
 * uploads and never writes Firestore.
 */
async function publishToR2({ db, envFile, dryRun }) {
  const env = loadR2Env(envFile);
  console.log(`  R2: bucket ${env.R2_BUCKET} → ${env.R2_PUBLIC_BASE}`);

  const assets = listAssets();

  // Two sources must never map to one R2 key (e.g. a.png and a.jpg).
  const seen = new Map();
  for (const p of assets) {
    const k = fullKey(p);
    if (seen.has(k)) throw new Error(`R2 key clash: ${seen.get(k)} and ${p} both become ${k}`);
    seen.set(k, p);
  }

  // Build every object (key, body, type) plus the manifest entry.
  const objects = [];
  const files = [];
  let srcTotal = 0, fullTotal = 0, thumbTotal = 0, n = 0;
  for (const p of assets) {
    const src = fs.readFileSync(p);
    const version = crypto
      .createHash("sha256")
      .update(PIPELINE)
      .update(src)
      .digest("hex")
      .slice(0, 10);
    files.push(`${p}|${version}`);
    srcTotal += src.length;

    if (isImage(p)) {
      const { full, thumb } = await convert(p, version);
      fullTotal += full.length;
      thumbTotal += thumb.length;
      objects.push({ key: fullKey(p), body: full, type: "image/webp" });
      objects.push({ key: thumbKey(p), body: thumb, type: "image/webp" });
    } else {
      fullTotal += src.length;
      objects.push({ key: p, body: src, type: RAW_TYPES[path.extname(p).toLowerCase()] || "application/octet-stream" });
    }
    if (++n % 25 === 0) console.log(`  R2: prepared ${n}/${assets.length}`);
  }
  console.log(
    `  R2: ${assets.length} files — source ${kb(srcTotal)} → full ${kb(fullTotal)}` +
      ` + thumbs ${kb(thumbTotal)}`
  );

  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
    // R2 doesn't need the SDK's default flexible checksums; only send them
    // when an operation requires one.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  const existing = await listBucket(s3, env.R2_BUCKET);
  const pending = objects.filter((o) => existing.get(o.key) !== md5(o.body));
  console.log(
    `  R2: ${pending.length} to upload, ${objects.length - pending.length} already current`
  );

  if (dryRun) {
    console.log("  R2: dry run — nothing uploaded, config/assets not written");
    return env.R2_PUBLIC_BASE;
  }

  let done = 0;
  await pool(pending, UPLOAD_CONCURRENCY, async (o) => {
    await s3.send(
      new PutObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: o.key,
        Body: o.body,
        ContentType: o.type,
        CacheControl: CACHE_CONTROL,
      })
    );
    if (++done % 50 === 0) console.log(`  R2: uploaded ${done}/${pending.length}`);
  });
  if (pending.length) console.log(`  R2: uploaded ${done}`);

  // Written last, so the app never lists a file that isn't in the bucket yet.
  // The switches are console-owned: only filled in when missing, never
  // overwritten, so turning R2 or thumbnails off in the console survives the
  // next sync. base and files are always refreshed.
  const ref = db.collection("config").doc("assets");
  const current = (await ref.get()).data() || {};
  const update = { base: env.R2_PUBLIC_BASE, files };
  for (const [k, v] of Object.entries(SWITCH_DEFAULTS)) {
    if (typeof current[k] !== "boolean") update[k] = v;
  }
  await ref.set(update, { merge: true });
  const switches = Object.keys(SWITCH_DEFAULTS)
    .map((k) => `${k}=${k in update ? update[k] + " (default)" : current[k] + " (kept)"}`)
    .join(", ");
  console.log(`  config/assets: written (${files.length} files; ${switches})`);
  return env.R2_PUBLIC_BASE;
}

module.exports = { publishToR2, listAssets, fullKey, thumbKey };
