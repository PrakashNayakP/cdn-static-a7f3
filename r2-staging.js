/*
 * Publishes files to the STAGING R2 bucket only (and staging config/assets),
 * without touching any catalog document: `node r2-staging.js [--dry-run]`.
 * For a change to files alone, e.g. the AI video library in video/.
 */
const admin = require("firebase-admin");
const { publishToR2, listAssets } = require("./r2");

const key = require("./serviceAccountKey.staging.json");
if (key.project_id !== "kannada-poster-maker-stg") throw new Error("not the staging key");
admin.initializeApp({ credential: admin.credential.cert(key) });
const db = admin.firestore();

(async () => {
  const now = new Set(((await db.doc("config/assets").get()).data()?.files || []).map((f) => f.split("|")[0]));
  const next = listAssets();
  const gone = [...now].filter((f) => !next.includes(f));
  console.log(`  listed now ${now.size}, next ${next.length}; new: ${next.filter((f) => !now.has(f)).length}, no longer listed: ${gone.length}`, gone.slice(0, 5));
  await publishToR2({ db, envFile: ".env.r2", dryRun: process.argv.includes("--dry-run") });
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
