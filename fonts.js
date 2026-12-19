/*
 * Downloadable fonts, called by sync.js.
 *
 * fonts/catalog.json lists every downloadable font (the app bundles only a
 * few). This writes Firestore config/fonts:
 *   { base, fonts: [{ id, name, category, url, version, size, designer,
 *                     license, licenseUrl, source, script? }],
 *     defaults?: { en: id, hi: id }, updatedAt }
 * `script` is "kn" (left out), "en", "hi" or "en,hi": the app lists fonts
 * made for the text's script first. `defaults` is the font a caption
 * translated to that language switches to.
 * `url` carries ?v=<content version> so a changed file gets a fresh URL past
 * every cache. `base` is the R2 public URL where the environment has R2
 * (r2.js uploads fonts/ as-is), else the jsDelivr URL of this repo.
 *
 * Only fonts with a verified open licence belong in catalog.json; see
 * KannadaPosterMaker/docs/fonts-plan.md for the audit and sources.
 */
const fs = require("fs");
const crypto = require("crypto");

const CATALOG = "fonts/catalog.json";

function buildFontCatalog(base) {
  if (!fs.existsSync(CATALOG)) return [];
  const { fonts } = JSON.parse(fs.readFileSync(CATALOG, "utf8"));
  return fonts.map((f) => {
    const bytes = fs.readFileSync(f.file);
    const version = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 10);
    return {
      id: f.id,
      name: f.name,
      category: f.category,
      url: `${base}/${f.file}?v=${version}`,
      version,
      size: bytes.length,
      designer: f.designer,
      license: f.license,
      licenseUrl: `${base}/${f.licenseFile}`,
      source: f.source,
      ...(f.script && f.script !== "kn" ? { script: f.script } : {}),
    };
  });
}

function fontDefaults() {
  if (!fs.existsSync(CATALOG)) return {};
  return JSON.parse(fs.readFileSync(CATALOG, "utf8")).defaults || {};
}

async function syncFonts({ db, base, dryRun }) {
  const fonts = buildFontCatalog(base);
  const defaults = fontDefaults();
  const kb = Math.round(fonts.reduce((n, f) => n + f.size, 0) / 1024);
  if (dryRun) {
    console.log(`  fonts: ${fonts.length} (${kb} KB) from ${base} — dry run, config/fonts not written`);
    return;
  }
  await db.collection("config").doc("fonts").set({
    base,
    fonts,
    defaults,
    updatedAt: new Date().toISOString(),
  });
  console.log(`  config/fonts: ${fonts.length} fonts (${kb} KB) from ${base}`);
}

module.exports = { buildFontCatalog, syncFonts };
