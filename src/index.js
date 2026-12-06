// Orchestrator: render today's video, generate metadata, upload both the long
// video and the Short. Phase 1 uses the built-in Bloom engine. Phase 2 will add
// AI engine generation + validation ahead of the render step (see generate.js /
// validate.js) and fall back here to Bloom on failure.
//
// Flags / env:
//   --no-upload | DRY_RUN=1     render only, skip YouTube upload
//   --duration=N | DURATION     override duration (seconds)
//   --engine=path | ENGINE      override engine HTML
//   (all other render flags pass through — see src/render.js)

import path from 'node:path';
import {
  existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync,
} from 'node:fs';
import { readFile, copyFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import 'dotenv/config';

import { render, resolveConfig } from './render.js';
import { buildMetadata, MANDALA_ENGINES } from './metadata.js';
import { composeThumbnail } from './thumbnail.js';
import { uploadAll } from './upload.js';
import { generateEngine } from './generate.js';
import { validateEngine } from './validate.js';
import { encodeColors, encodeStructure } from './palette.js';
import { dailyImage } from './imageSources.js';
import { fingerprintEngine, zscoreMatrix, distance } from './fingerprint.js';
import { dailyStockTrack } from './stockMusic.js';
import { archiveEngine } from './archive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) out[arg.slice(2)] = true;
    else out[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return out;
}

const BLOOM = path.join(repoRoot, 'engines', 'bloom.html');
const MANUAL_DIR = path.join(repoRoot, 'engines', 'manual');

// The curated pool: every hand-crafted GEOMETRIC engine in engines/manual/.
// Bloom is kept on disk as a last-resort emergency fallback (see curatedOr)
// but excluded from the normal rotation — it's organic, not the house style.
function curatedPool() {
  const pool = [];
  if (existsSync(MANUAL_DIR)) {
    for (const f of readdirSync(MANUAL_DIR).filter((f) => f.endsWith('.html')).sort()) {
      pool.push(path.join(MANUAL_DIR, f));
    }
  }
  return pool;
}

// Classify an engine file as real WebGL 3D (getContext('webgl'/'webgl2'))
// vs everything else (Canvas2D, incl. wireframe.html which only fakes 3D by
// projecting edges onto a flat canvas -- see CLAUDE.md's "3D / WebGL
// engines" section for why that distinction matters). Content-sniffed
// rather than a hardcoded name list so future engines -- hand-written OR
// Gemini-generated-then-promoted via promoteToCuratedPool() -- are
// classified automatically without needing this list maintained.
const WEBGL_RE = /getContext\(\s*['"]webgl2?['"]/;
function isWebGLEngine(enginePath) {
  try {
    return WEBGL_RE.test(readFileSync(enginePath, 'utf8'));
  } catch {
    return false;
  }
}

// Persisted rotation cursor for the curated pool (committed to git by the
// workflow after each run — see .github/workflows/daily.yml). Tracks the
// NAME of the last curated engine used PER DIMENSION BUCKET (3D vs 2D, see
// below), not a numeric index. This matters once the pool can grow (see
// promoteToCuratedPool() below): curatedPool() is sorted alphabetically, so
// inserting a new file can shift every OTHER engine's position in that sort
// order. A persisted numeric index would then silently point at a
// different engine than intended the moment the pool changes shape -- e.g.
// adding "auto-2026-08-05-....html" (sorts before "geometric") would shift
// geometric from index 0 to 1, kaleidoscope from 2 to 3, etc., breaking the
// "never immediately repeat" guarantee without any error. Storing the NAME
// and looking up its current position each time sidesteps this entirely:
// "next after whatever we last used" is always computed against the pool
// as it exists right now.
const ROTATION_STATE_PATH = path.join(repoRoot, 'state', 'engine-rotation.json');

function readRotationState() {
  try {
    const data = JSON.parse(readFileSync(ROTATION_STATE_PATH, 'utf8'));
    // Old schema (pre dimension-weighting, single `lastEngine` field, no
    // 3D/2D split): migrate it into whichever bucket it turns out to
    // belong to, rather than discarding it and losing the "don't
    // immediately repeat" guarantee for one bucket right after this
    // change ships. The other bucket just bootstraps normally below.
    if (typeof data.lastEngine === 'string' && data.last3D === undefined && data.last2D === undefined) {
      const p = curatedPool().find((f) => path.basename(f, '.html') === data.lastEngine);
      if (p && isWebGLEngine(p)) return { last3D: data.lastEngine, last2D: null };
      if (p) return { last3D: null, last2D: data.lastEngine };
    }
    return {
      last3D: typeof data.last3D === 'string' ? data.last3D : null,
      last2D: typeof data.last2D === 'string' ? data.last2D : null,
      // Archetype cursors (2026-09-02, see SHAPE_ARCHETYPES below) -- must
      // be read through here too, or curatedOr() always sees them as
      // undefined regardless of what writeRotationState() persisted,
      // silently disabling the same-archetype-skip logic entirely. Caught
      // by direct verification (300 synthetic curatedOr() calls), not by
      // inspection -- this exact bug shipped once already in this file's
      // history for a different field (see the old-schema migration
      // comment above) and repeated here until the test caught it.
      // Featured-mandala cursor (2026-09-28, see curatedOr). Listed here for
      // the same whitelist reason as every field below.
      lastMandala: typeof data.lastMandala === 'string' ? data.lastMandala : null,
      // Rolling record of recent curated-fallback CALENDAR days (2026-10-10,
      // see effectiveMandalaPct below) -- the dates (YYYYMMDD strings, same
      // format as the production seed) on which curatedOr() was actually
      // invoked, i.e. Gemini failed or was disabled that day. Used to make
      // the featured-mandala rate self-correct against how often the
      // pipeline is ALREADY leaning on the curated pool, the same
      // self-correction principle effectiveP3D() already applies to the
      // 3D/2D bucket weighting.
      recentCuratedDates: Array.isArray(data.recentCuratedDates)
        ? data.recentCuratedDates.filter((d) => typeof d === 'string') : [],
      last3DArchetype: typeof data.last3DArchetype === 'string' ? data.last3DArchetype : null,
      last2DArchetype: typeof data.last2DArchetype === 'string' ? data.last2DArchetype : null,
      // Per-archetype internal cursors (2026-09-06, see nextInBucket()
      // above) -- read through the same explicit whitelist as every other
      // field here, learned the hard way (see the comment just above)
      // that this whitelist silently drops anything not listed even
      // though writeRotationState() persisted it correctly.
      last3DByArchetype: (data.last3DByArchetype && typeof data.last3DByArchetype === 'object') ? data.last3DByArchetype : {},
      last2DByArchetype: (data.last2DByArchetype && typeof data.last2DByArchetype === 'object') ? data.last2DByArchetype : {},
    };
  } catch { /* missing or corrupt state file -- caller bootstraps instead */ }
  return {
    last3D: null, last2D: null, last3DArchetype: null, last2DArchetype: null, last3DByArchetype: {}, last2DByArchetype: {},
    lastMandala: null, recentCuratedDates: [],
  };
}

function writeRotationState(state) {
  try {
    mkdirSync(path.dirname(ROTATION_STATE_PATH), { recursive: true });
    writeFileSync(
      ROTATION_STATE_PATH,
      `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    );
  } catch (e) {
    console.warn(`[index] could not persist engine rotation state: ${e.message}`);
  }
}

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// Round-robin within a single bucket (a list of engine paths + that
// bucket's persisted "last used" name). Bootstraps deterministically from
// the seed if there's no usable cursor (first run, or the last-used engine
// no longer exists in this bucket), same logic as the pre-weighting
// version, just parameterised over which subset of the pool to cycle.
// Basic-unit / shape-vocabulary tags (2026-09-02). Real user complaint,
// verbatim: "when I say a repeated pattern is basic unit making the pattern
// is the same... we've seen this type of 3d cube pattern many times
// before. define what is repeated pattern correctly and avoid it."
// Investigated with src/fingerprint.js's measured distances first, not
// assumed: solids3d.html (sparse orbiting solids) and the Gemini-promoted
// auto-2026-08-27-field-of-small-lit-3d-solids-drifting-th.html (a
// scattered field of the same kind of solids) measure FAR apart on
// composition statistics -- solids3d's orbit creates strong rotational/
// mirror symmetry the Aug-27 engine's scattered field doesn't have -- even
// after adding connected-component "basic unit" features to
// fingerprint.js (blobCount/blobSizeCV/largestBlobFrac) specifically to
// try to catch this. A per-feature diagnostic (same method already used
// for phyllotaxis.html's novelty-gate iteration, see CLAUDE.md) confirmed
// the blob features DO carry real signal (largestBlobFrac 0.87 vs 0.61,
// blobSizeCV 0.48 vs 1.20) but contribute under 4% of the aggregate
// z-scored distance, dwarfed by symmetry/layout features that measure a
// real but DIFFERENT thing (spatial ARRANGEMENT, not shape VOCABULARY).
// A fully general "what is the repeated element" descriptor is a much
// harder, unverified research problem than fits this fix -- applying the
// same fix this project already used successfully for the analogous 2D
// problem instead (CLAUDE.md's "Archetype clustering": kaleidoscope/
// starburst/spirograph all read as "centred radial mandala" despite the
// round-robin never repeating a FILE): an explicit, human-assigned
// archetype tag, and a rotation that avoids repeating the TAG, not just
// the filename.
//
// Only the 3D bucket has a confirmed shared-vocabulary problem right now:
// solids3d, lattice3d, and the Aug-27 promoted engine all render several
// individual flat-shaded convex polyhedra as their basic unit (differing
// only in arrangement -- sparse orbit, dense grid, scattered field).
// torusrings3d (smooth lit tori) and geodome (one continuous triangulated
// mesh) are visually distinct vocabularies and are left untagged. Any
// engine not listed here defaults to its own name as its tag (its own
// unique archetype), so this can never silently misclassify an engine
// this map doesn't know about, including future Gemini-promoted engines --
// extend this map by hand when a future promotion is recognisably "more of
// the same basic unit" as something already here, the same way
// cascade.html was hand-added for the 2D case rather than waiting for an
// automated detector to notice.
// 2026-09-06 update: a real recurrence of the exact bug this map exists to
// prevent. User complaint (screenshot of a dense cube/prism grid): "the
// basic unit of the pattern is cube/prism, which has been used multiple
// times before... this is the repetition that I'm talking about." Root
// cause was NOT a flaw in archetypeSeparatedOrder()'s math -- it was that
// this map had gone stale: two Gemini engines promoted into the pool
// (auto-2026-08-30-scenic-view-of-gardens, ~20-150 individually
// orbiting/clustered cubes; auto-2026-09-03-the-poets-henj-and-jichin-...,
// 2-8 individually rotating cube shapes -- confirmed by reading their
// source, not guessed) render the exact same "several individual
// flat-shaded cube meshes" basic unit as solids3d/lattice3d/the aug-27
// engine, but were never added here. The 2026-08-30 engine was promoted
// BEFORE this map was even created and was missed during that fix; the
// 2026-09-03 engine was promoted AFTER and nothing flagged it for review
// (see the promotion-time warning added in promoteToCuratedPool() the same
// day this comment was added, specifically to stop this from silently
// recurring a third time). Consequence: the archetype-separated rotation
// picked auto-2026-08-30-scenic-view-of-gardens on 2026-09-05 and lattice3d
// on 2026-09-06 back to back -- both untagged-as-same-archetype at the
// time, so the no-adjacent-repeat guarantee never triggered even though a
// viewer correctly saw two consecutive cube/prism videos.
const SHAPE_ARCHETYPES = {
  solids3d: 'discrete-3d-solids',
  lattice3d: 'discrete-3d-solids',
  'auto-2026-08-27-field-of-small-lit-3d-solids-drifting-th': 'discrete-3d-solids',
  'auto-2026-08-30-scenic-view-of-gardens': 'discrete-3d-solids',
  'auto-2026-09-03-the-poets-henj-and-jichin-from-stylus-il': 'discrete-3d-solids',
};
function archetypeOf(name) {
  return SHAPE_ARCHETYPES[name] || name;
}

// 2026-09-06 REDESIGN. The previous approach (archetypeSeparatedOrder(),
// removed here) computed one fixed cyclic visiting order over individual
// engines and tried to arrange it so no two ADJACENT engines shared an
// archetype, falling back to plain alphabetical order when that was
// mathematically infeasible. That fallback condition turned out not to be
// a rare edge case: the moment SHAPE_ARCHETYPES correctly tagged all the
// engines that actually share the "individual cube mesh" basic unit (see
// the 2026-09-06 comment on SHAPE_ARCHETYPES above), discrete-3d-solids
// held 5 of the 3D bucket's 7 members -- a strict majority (>floor(7/2)).
// Verified directly (not assumed): with a majority that large, NO
// arrangement of individual engines around a cycle can avoid at least one
// run of 3+ consecutive same-archetype entries (pigeonhole: 2 minority
// members can break at most 2 of the majority's internal adjacencies,
// so >=3 of the 5 majority members must sit consecutively somewhere) --
// confirmed by brute-checking both the greedy order and the plain-order
// fallback, which both landed on exactly 3 unavoidable violations. So the
// "separate individual engines" approach could never have solved this
// bucket composition, no matter how the interleaving was computed.
//
// Fixed by changing what gets round-robinned. Instead of one round-robin
// over N individual engines, this is now a round-robin over ARCHETYPES
// (each archetype -- however many members it has -- gets exactly one
// "turn" per lap), with a nested round-robin over that archetype's own
// members advancing only when that archetype's turn comes up. This
// guarantees no two consecutive picks share an archetype whenever the
// bucket has >=2 distinct archetypes, REGARDLESS of how skewed the
// member counts are -- unlike the old per-engine interleaving, this
// invariant doesn't degrade as one archetype accumulates more members
// (e.g. via future Gemini promotions), so it doesn't need re-verifying
// every time SHAPE_ARCHETYPES grows. The real trade-off, and the point:
// an over-represented archetype (discrete-3d-solids, 5 members) now gets
// picked only 1/3 as often as before per fallback day (once per archetype
// lap, same as every other archetype in this bucket), and any individual
// member within it is visited only once every 5 times that archetype's
// turn comes up -- directly suppressing the over-exposure the user
// complained about, rather than just rearranging when it happens.
function archetypeGroups(bucketPool) {
  const names = bucketPool.map((p) => path.basename(p, '.html'));
  const order = []; // distinct archetypes, first-seen order (stable/deterministic given curatedPool()'s alphabetical listing)
  const members = new Map(); // archetype -> [engine names]
  names.forEach((n) => {
    const a = archetypeOf(n);
    if (!members.has(a)) { members.set(a, []); order.push(a); }
    members.get(a).push(n);
  });
  return { names, archetypeOrder: order, membersByArchetype: members };
}

// Pick the next engine in the bucket via the two-level round-robin above.
// `lastName`/`lastArchetype` are this bucket's persisted top-level cursor
// (same convention as before: engine NAME, not index, since curatedPool()
// re-sorts alphabetically and a numeric index would silently drift --
// see the 2026-08-19 comment on ROTATION_STATE_PATH). `byArchetype` is a
// NEW piece of persisted state: the last engine used FROM EACH archetype,
// needed so a multi-member archetype's own internal rotation (e.g.
// discrete-3d-solids's 5 members) can resume correctly on its next turn,
// several picks later, rather than restarting or repeating. Returns the
// updated `byArchetype` map for the caller to persist alongside the new
// top-level cursor.
function nextInBucket(bucketPool, lastName, lastArchetype, byArchetype, seed) {
  const { archetypeOrder, membersByArchetype } = archetypeGroups(bucketPool);
  const seedNum = Number(String(seed).replace(/\D/g, '')) || 0;

  const lastArchetypeIdx = lastArchetype ? archetypeOrder.indexOf(lastArchetype) : -1;
  const nextArchetypeIdx = lastArchetypeIdx === -1
    ? seedNum % archetypeOrder.length
    : (lastArchetypeIdx + 1) % archetypeOrder.length;
  const archetype = archetypeOrder[nextArchetypeIdx];

  const members = membersByArchetype.get(archetype);
  const lastMemberName = (byArchetype || {})[archetype];
  const lastMemberIdx = lastMemberName ? members.indexOf(lastMemberName) : -1;
  const nextMemberIdx = lastMemberIdx === -1
    ? seedNum % members.length
    : (lastMemberIdx + 1) % members.length;
  const name = members[nextMemberIdx];

  return {
    engine: bucketPool.find((p) => path.basename(p, '.html') === name),
    name,
    archetype,
    byArchetype: { ...(byArchetype || {}), [archetype]: name },
  };
}

// Fallback when Gemini isn't available or fails: pick the next curated
// engine in true round-robin order (persisted across runs), not a date-hash
// pick. A date-hash pick (previous approach: seed % pool.length) can
// coincidentally repeat the same engine on two different fallback days --
// this happened for real (2026-07-21 and 2026-07-24 both hashed to
// kaleidoscope, producing two visually-similar videos days apart even
// though Gemini succeeded on the days in between). Round-robin guarantees
// the pool cycles before any curated engine repeats, regardless of how many
// Gemini-generated days fall in between fallbacks. Falls back to Bloom only
// if the manual pool is somehow empty (should never happen in normal
// operation).
//
// Dimension-weighted, 2026-08-19 (user request: "generate more 3d patterns
// than 2d patterns"): the pool is split into a 3D bucket (real WebGL
// engines, content-sniffed via isWebGLEngine) and a 2D bucket (everything
// else), each with its OWN independent round-robin cursor so neither bucket
// can repeat before it fully cycles. Which bucket today's pick comes FROM
// is a deterministic weighted choice from the seed (not true randomness --
// keeps this project's "same seed -> same everything" reproducibility
// convention), favouring 3D on clear majority of days without starving 2D
// variety entirely. Falls back to whichever bucket is non-empty if the
// other is (e.g. before any 3D engine existed).
//
// DESIRED_P_3D (0.65) is a TARGET, not applied blindly -- see
// effectiveP3D() below for why a fixed target regressed real-world variety
// once it was actually shipped (2026-08-22 incident, documented in
// CLAUDE.md): weighting 65% of days toward a bucket that only had 2
// engines gave one specific file (solids3d) a ~32.5% chance on ANY
// curated-fallback day, a WORSE single-engine repeat rate than the flat,
// unweighted round-robin this replaced. The fix is to cap how much total
// weight a bucket can be given based on how many engines are actually in
// it, so the weighting is self-correcting as the pool grows (via
// promoteToCuratedPool() or the daily creative-research routine) instead
// of requiring a human to notice and manually re-tune a percentage again.
const DESIRED_P_3D = 0.65;
// No single engine's expected pick frequency should exceed ~20% -- chosen
// to be comfortably better than the ~13-way flat round-robin's ~7-8%
// per-engine rate this project ran before dimension-weighting existed,
// while still allowing a real bias once a bucket is big enough to support
// it (e.g. 4+ engines fully supports the full 65% target: 0.65/4 ≈ 16%).
const MAX_SINGLE_ENGINE_FREQ = 0.20;
function effectiveP3D(n3D) {
  return Math.min(DESIRED_P_3D, MAX_SINGLE_ENGINE_FREQ * n3D);
}
const MANDALA_DAY_PCT = 33;
// Self-correcting mandala rate (2026-10-10). Real user complaint: a
// specific kaleidoscope video (2026-10-09, youtu.be/lrWix6_P4ZQ -- the
// correctly-rotated "featured mandala day" pick, confirmed directly from
// that day's production job log) read as "a pattern I've seen before".
// Pulling the real job logs for the prior 12 days showed Gemini succeeded
// only 1 of 12 days, so curatedOr() ran on 11 of those 12 -- and
// MANDALA_DAY_PCT's flat 33%-of-curated-days rate put a mandala-archetype
// engine on screen 4 of those 11 curated days (ziggurat, arcrings,
// geometric, kaleidoscope): a much higher CALENDAR-day rate than 33% was
// designed around, entirely because Gemini's success rate collapsed, not
// because the mandala rotation repeated a file (it correctly visited 4
// distinct engines in a row -- verified against state/engine-rotation.json
// and the job logs, not assumed). This is the exact "a fixed percentage
// weight applied against an abnormally large/frequent resource
// concentrates exposure" lesson effectiveP3D() already fixed for the
// 3D-bucket weighting (see its own comment above), applied here to
// MANDALA_DAY_PCT instead of bucket size: scale the mandala percentage
// down when the pipeline has recently been leaning on curated fallback
// far more than usual, so the CALENDAR-day mandala rate stays roughly
// constant (~1 in TARGET_MANDALA_DAYS days) regardless of how healthy
// Gemini currently is, self-adjusting back up automatically once Gemini's
// success rate recovers, without needing a human to notice and re-tune a
// percentage again.
const TARGET_MANDALA_DAYS = 10;
const RECENT_CURATED_WINDOW = 10;
function dateKeyFromSeed(seed) {
  const digits = String(seed).replace(/\D/g, '');
  return digits.slice(0, 8);
}
function daysBetweenDateKeys(a, b) {
  const parse = (k) => Date.UTC(Number(k.slice(0, 4)), Number(k.slice(4, 6)) - 1, Number(k.slice(6, 8)));
  return Math.abs(parse(b) - parse(a)) / 86400000;
}
function effectiveMandalaPct(recentCuratedDates) {
  const dates = [...new Set(recentCuratedDates)].sort();
  const recent = dates.slice(-RECENT_CURATED_WINDOW);
  // Fewer than 3 recorded curated days isn't enough to estimate a
  // calendar-day rate with any confidence -- stay at the original rate
  // rather than guess (the same "don't trust a tiny sample" caution
  // effectiveP3D() applies via MAX_SINGLE_ENGINE_FREQ).
  if (recent.length < 3) return MANDALA_DAY_PCT;
  const span = Math.max(1, daysBetweenDateKeys(recent[0], recent[recent.length - 1]));
  const curatedRate = (recent.length - 1) / span;
  const targetDailyFrac = 1 / TARGET_MANDALA_DAYS;
  // min(): never exceeds the original 33% even if curatedRate is very low
  // (a healthy Gemini stretch), the same two-sided cap shape effectiveP3D()
  // uses.
  return Math.min(MANDALA_DAY_PCT, (targetDailyFrac / Math.max(curatedRate, 0.01)) * 100);
}
function curatedOr(reason, seed) {
  const pool = curatedPool();
  if (pool.length === 0) {
    if (!existsSync(BLOOM)) throw new Error(`No curated engines found (need engines/manual/*.html or engines/bloom.html)`);
    if (reason) console.warn(`[index] ${reason} — engines/manual/ is empty, using emergency Bloom fallback.`);
    return { engine: BLOOM, source: 'curated:bloom' };
  }
  const pool3D = pool.filter(isWebGLEngine);
  const pool2D = pool.filter((p) => !isWebGLEngine(p));
  const state = readRotationState();

  // Record today as a curated-fallback calendar day BEFORE computing the
  // mandala rate, so an elevated Gemini-failure streak (including today's
  // own fallback) is reflected immediately rather than with a one-day lag.
  const dateKey = dateKeyFromSeed(seed);
  const recentCuratedDates = Array.isArray(state.recentCuratedDates) ? [...state.recentCuratedDates] : [];
  if (dateKey.length === 8 && recentCuratedDates[recentCuratedDates.length - 1] !== dateKey) {
    recentCuratedDates.push(dateKey);
  }
  while (recentCuratedDates.length > RECENT_CURATED_WINDOW) recentCuratedDates.shift();
  state.recentCuratedDates = recentCuratedDates;

  // Featured mandala day (2026-09-28). Channel analytics showed the
  // "Kaleidoscope"/"Sacred Geometry" videos are the ones bringing viewers
  // back, and the 2026-09-14 research found radial symmetry the most
  // reliably liked shape family. On about 1 in 3 curated days (self-
  // corrected against recent curated-fallback frequency, see
  // effectiveMandalaPct() above) the pick comes from MANDALA_ENGINES
  // instead (own name-keyed round-robin, so they take turns), on top of
  // their normal turns in the main rotation. Seed-hashed like the 3D/2D
  // choice, so the same date always decides the same way. FEATURE_MANDALA=0
  // turns it off.
  const mandalaPool = pool.filter((p) => MANDALA_ENGINES.includes(path.basename(p, '.html')));
  const mandalaPct = effectiveMandalaPct(recentCuratedDates);
  if (process.env.FEATURE_MANDALA !== '0' && mandalaPool.length > 0
      && (hashStr(`${seed}:mandala`) % 100) < mandalaPct) {
    const names = mandalaPool.map((p) => path.basename(p, '.html'));
    const lastIdx = names.indexOf(state.lastMandala);
    let idx = lastIdx >= 0 ? (lastIdx + 1) % names.length : hashStr(String(seed)) % names.length;
    // Don't repeat yesterday's curated pick if the main rotation just used it.
    if (names.length > 1 && (names[idx] === state.last2D || names[idx] === state.last3D)) idx = (idx + 1) % names.length;
    const name = names[idx];
    writeRotationState({ ...state, lastMandala: name });
    console.log(`[index] featured mandala day -- using curated engine ${name}${reason ? ` (${reason})` : ''}.`);
    return { engine: mandalaPool[idx], source: `curated:${name}` };
  }

  const p3D = effectiveP3D(pool3D.length);
  const want3D = pool3D.length > 0 && (pool2D.length === 0 || (hashStr(`${seed}:dim`) % 100) < p3D * 100);
  const bucketPool = want3D ? pool3D : pool2D;
  const bucketKey = want3D ? 'last3D' : 'last2D';
  const archetypeKey = `${bucketKey}Archetype`;
  const byArchetypeKey = `${bucketKey}ByArchetype`;

  const picked = nextInBucket(bucketPool, state[bucketKey], state[archetypeKey], state[byArchetypeKey], seed);
  writeRotationState({
    ...state,
    [bucketKey]: picked.name,
    [archetypeKey]: picked.archetype,
    [byArchetypeKey]: picked.byArchetype,
  });
  if (reason) console.warn(`[index] ${reason} — using curated engine ${picked.name} (${want3D ? '3D' : '2D'} bucket, archetype ${picked.archetype}).`);
  return { engine: picked.engine, source: `curated:${picked.name}` };
}

// Decide which engine to render:
//   1. explicit --engine wins (with Bloom fallback if the path is missing);
//   2. otherwise, if GEMINI_API_KEY is set and generation isn't disabled, ask
//      Gemini for today's engine and run it through the quality gate — on any
//      failure, fall back to Bloom;
//   3. otherwise, Bloom.
// Gemini repair rounds after the first attempt (2026-10-27): 3 attempts in total.
// A generated engine can throw inside the page during frame rendering (e.g.
// "mat4.copy is not a function"); page.evaluate rethrows that here. Treat it as
// a failed attempt with a reason, so the repair path runs instead of skipping
// the day outright (2026-11-05: a runtime error on attempt 1 skipped the day).
async function validateEngineSafe(enginePath, opts) {
  try {
    return await validateEngine(enginePath, opts);
  } catch (e) {
    return { ok: false, reasons: [`runtime error during validation: ${e.message}`], stats: null };
  }
}

const MAX_REPAIRS = 2;
// One extra Gemini attempt after all others fail, following a wait long enough
// for overload (503) spikes to clear (2026-11-04: two 503s, then a skip).
// LATE_RETRY_MIN=0 disables it.
const LATE_RETRY_MIN = Number(process.env.LATE_RETRY_MIN ?? 15);

async function chooseEngine(cli, imageInfo) {
  const seed = cli.seed ?? (process.env.SEED || defaultSeedStr());

  // ENGINE (env) was documented at the top of this file but never read;
  // the workflow's manual-run "engine" input needs it to re-render a
  // specific day's pattern (2026-09-28: re-upload a video without music).
  const wanted = cli.engine || process.env.ENGINE;
  if (wanted) {
    const requested = path.isAbsolute(wanted) ? wanted : path.resolve(repoRoot, wanted);
    if (existsSync(requested)) return { engine: requested, source: 'explicit' };
    return curatedOr(`requested engine not found (${requested})`, seed);
  }

  // One-day override (state/engine-override.json): {"date":"YYYYMMDD","engine":"engines/manual/x.html"}.
  // Applies only when the run's seed date matches, so it expires by itself.
  try {
    const ovPath = path.join(repoRoot, 'state', 'engine-override.json');
    if (existsSync(ovPath)) {
      const ov = JSON.parse(readFileSync(ovPath, 'utf8'));
      if (ov && String(ov.date) === String(seed) && ov.engine) {
        const forced = path.resolve(repoRoot, ov.engine);
        if (existsSync(forced)) {
          console.log(`[index] one-day engine override for ${seed}: ${ov.engine}`);
          return { engine: forced, source: 'override' };
        }
      }
    }
  } catch (e) {
    console.warn(`[index] engine override ignored: ${e.message}`);
  }

  const generateEnabled = !!process.env.GEMINI_API_KEY
    && cli['no-generate'] !== true
    && process.env.GENERATE !== '0';

  if (!generateEnabled) {
    return curatedOr(process.env.GEMINI_API_KEY ? null : 'no GEMINI_API_KEY', seed);
  }

  // 2026-12-06: with no photo, Gemini had only the generic "invent a concept"
  // prompt, and three such days in a row produced near-identical grid designs
  // that were then promoted into the pool. Use the curated rotation instead,
  // which has archetype-aware variety. NO_PHOTO_GEMINI=1 restores the old path.
  if (!imageInfo && process.env.NO_PHOTO_GEMINI !== '1') {
    return curatedOr('no photo today -- curated rotation instead of a generic Gemini design', seed);
  }

  const validateOpts = { seed: Number(String(seed).replace(/\D/g, '')) || 1 };
  const genOpts = { seed, imageInfo };

  try {
    // The first call can fail outright (Gemini overloaded past its retries,
    // or an empty response). Before 2026-11-12 that skipped the whole day
    // without the repair rounds or the late retry ever running, so give it
    // one more attempt after the same LATE_RETRY_MIN wait.
    let gen;
    try {
      gen = await generateEngine(genOpts);
    } catch (firstErr) {
      if (LATE_RETRY_MIN <= 0) throw firstErr;
      console.warn(`[index] first generation produced no engine: ${firstErr.message}`);
      console.log(`[index] waiting ${LATE_RETRY_MIN} min before one more generation attempt.`);
      await new Promise((r) => setTimeout(r, LATE_RETRY_MIN * 60000));
      gen = await generateEngine(genOpts);
    }
    console.log('[index] validating generated engine…');
    let result = await validateEngineSafe(gen.path, validateOpts);
    if (result.ok) {
      console.log(`[index] generated engine passed (peakStd=${result.stats.peakStd.toFixed(1)}, motion=${result.stats.motion.toFixed(1)}, ${result.stats.avgMsPerFrame}ms/frame, ~${result.stats.projectedHourRenderMin}min for 1h).`);
      return {
        engine: gen.path, source: 'gemini', themeHint: gen.themeHint, date: gen.date,
      };
    }

    // One repair attempt: hand the validator's reasons + the previous file
    // back to Gemini and ask for a fix. imageInfo (via genOpts) is the same
    // object as the first attempt, so generateEngine() derives the
    // identical theme again -- no special reuse needed, since it's a pure
    // function of imageInfo rather than a stateful rotation cursor.
    //
    // Dimension is the one exception (2026-09-01 fix): if the first
    // attempt was WebGL, force the repair to Canvas2D instead of asking
    // Gemini to fix WebGL a second time. Real evidence, not a guess: two
    // consecutive real production days (2026-08-31, 2026-09-01) each had a
    // WebGL first attempt fail, then the WebGL repair attempt fail AGAIN
    // with a genuinely different runtime bug each time (a temporal-dead-
    // zone ReferenceError on 'mat4', then an unrelated 'finalNormNormals
    // is not defined' the next day) -- both days then fell back to the
    // curated pool, directly causing the repeat-pattern complaints this
    // fix responds to. Raw WebGL (hand-written shaders/matrices/buffers)
    // is a much larger, more failure-prone code surface for a single-shot
    // LLM generation than Canvas2D, so two independent chances split
    // across the easier and harder path is a better repair strategy than
    // stacking both chances on the harder one. This is NOT the same
    // mistake as the theme-switching bug documented elsewhere in this
    // file (a repair silently picking a NEW creative direction) --
    // imageInfo/theme stay byte-identical; only the rendering technology
    // changes, in service of actually fixing the reported problem instead
    // of doubling down on whatever just failed. Long-run 3D share drops
    // only modestly below the 65% target from this (only repair attempts
    // following a WebGL failure are affected, not first attempts).
    console.warn(`[index] first attempt failed: ${result.reasons.join('; ')}`);
    await logEngineSnippet('first attempt', gen.path);
    if (gen.wantWebGL) {
      console.log('[index] first attempt was WebGL and failed -- repairing as Canvas2D instead of retrying WebGL.');
    }
    // Up to MAX_REPAIRS repair rounds (2026-10-27). Each round gets the
    // previous attempt's file and the validator's reasons. If every attempt
    // fails, the day is SKIPPED (no video uploaded) rather than falling back
    // to a curated engine, which is what made repeats appear on screen.
    let current = gen;
    let reasons = result.reasons;
    for (let round = 1; round <= MAX_REPAIRS; round++) {
      console.log(`[index] asking Gemini to repair (attempt ${round + 1} of ${MAX_REPAIRS + 1})…`);
      const previousHtml = await readFile(current.path, 'utf8');
      let next;
      try {
        next = await generateEngine({
          ...genOpts,
          wantWebGL: gen.wantWebGL ? false : undefined,
          repair: { previousHtml, reasons },
        });
      } catch (e) {
        // A failed Gemini call (empty/RECITATION-blocked output, a 5xx that
        // outlasted its retries) costs this round, not the whole day
        // (2026-11-07: an empty repair response skipped the day before the
        // late attempt could run).
        console.warn(`[index] repair attempt ${round} produced no engine: ${e.message}`);
        reasons = [`generation error: ${e.message}`];
        continue;
      }
      result = await validateEngineSafe(next.path, validateOpts);
      if (result.ok) {
        console.log(`[index] repaired engine passed (peakStd=${result.stats.peakStd.toFixed(1)}, motion=${result.stats.motion.toFixed(1)}, ${result.stats.avgMsPerFrame}ms/frame, ~${result.stats.projectedHourRenderMin}min for 1h).`);
        return {
          engine: next.path, source: 'gemini-repaired', themeHint: next.themeHint, date: next.date,
        };
      }
      await logEngineSnippet(`repair attempt ${round}`, next.path);
      current = next;
      reasons = result.reasons;
    }
    if (LATE_RETRY_MIN > 0) {
      console.log(`[index] all attempts failed; waiting ${LATE_RETRY_MIN} min for one last Gemini attempt.`);
      await new Promise((r) => setTimeout(r, LATE_RETRY_MIN * 60000));
      let late;
      try {
        late = await generateEngine({
          ...genOpts,
          wantWebGL: gen.wantWebGL ? false : undefined,
          repair: { previousHtml: await readFile(current.path, 'utf8'), reasons },
        });
      } catch (e) {
        return { skip: true, reason: `late generation error: ${e.message}` };
      }
      result = await validateEngineSafe(late.path, validateOpts);
      if (result.ok) {
        console.log(`[index] late attempt passed (peakStd=${result.stats.peakStd.toFixed(1)}, motion=${result.stats.motion.toFixed(1)}, ${result.stats.avgMsPerFrame}ms/frame, ~${result.stats.projectedHourRenderMin}min for 1h).`);
        return {
          engine: late.path, source: 'gemini-repaired', themeHint: late.themeHint, date: late.date,
        };
      }
      await logEngineSnippet('late attempt', late.path);
      reasons = result.reasons;
    }
    return { skip: true, reason: `generated engine failed validation after ${MAX_REPAIRS + 1 + (LATE_RETRY_MIN > 0 ? 1 : 0)} attempts: ${reasons.join('; ')}` };
  } catch (e) {
    return { skip: true, reason: `generation error: ${e.message}` };
  }
}

// Match render.js's default per-day seed (YYYYMMDD, UTC) so the curated
// rotation and the render agree when no seed is supplied.
function defaultSeedStr() {
  const d = new Date();
  return String(d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate());
}

// Diagnostic aid for validation failures: engines/auto/*.html is git-ignored
// (ephemeral per-run) and only otherwise preserved as a CI artifact, which
// some sandboxed dev environments cannot download (network policy blocks
// the artifact blob-storage host). Logging a snippet directly into the job
// log means a failure is debuggable from `get_job_logs` alone, no artifact
// access needed. Kept short so it doesn't bloat every log -- this is a
// diagnostic breadcrumb, not a full dump.
//
// A recurring failure signature ("locally blown out to white" + "near-zero
// motion" together -- consistent with the canvas rendering something bad
// once and then effectively freezing, not a slow drift) turned out to be
// undiagnosable from just the file's first 500 chars: that's always the
// boilerplate URL-param/canvas-setup header, never the actual draw loop
// where a bug like this would live. Also capture a window of context
// around the REAL advanceFrame assignment (distinguished from an earlier
// placeholder like "window.advanceFrame = null;" by matching an actual
// function/arrow assignment), which is far more likely to contain the bug.
async function logEngineSnippet(label, htmlPath) {
  try {
    const html = await readFile(htmlPath, 'utf8');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    const script = scriptMatch ? scriptMatch[1] : html;
    const suspiciousPatterns = ['getContext(\'webgl', 'getContext("webgl', 'white', 'rgba(255,255,255', '#fff', '#FFF'];
    const found = suspiciousPatterns.filter((p) => script.includes(p));

    console.log(`[index] ${label} head (first 300 chars of script):\n${script.slice(0, 300)}`);

    const assignMatches = script.match(/advanceFrame\s*=\s*(?:function|\()/g);
    const anchorText = assignMatches ? assignMatches[assignMatches.length - 1] : 'advanceFrame';
    const anchor = script.lastIndexOf(anchorText);
    if (anchor >= 0) {
      const start = Math.max(0, anchor - 100);
      const region = script.slice(start, start + 1400);
      console.log(`[index] ${label} render-loop region (near advanceFrame):\n${region}`);
    } else {
      console.log(`[index] ${label} could not locate "advanceFrame" anywhere in the script (${script.length} chars total) -- likely missing entirely.`);
    }

    console.log(`[index] ${label} suspicious tokens present: ${found.length ? found.join(', ') : '(none)'}`);
  } catch (e) {
    console.warn(`[index] could not log ${label} snippet: ${e.message}`);
  }
}

function slugify(s, maxLen = 40) {
  const slug = String(s || 'engine').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (slug || 'engine').slice(0, maxLen).replace(/-+$/g, '');
}

// Standing requirement (user-stated): every video should be genuinely new,
// not just "not an exact repeat." Beyond rotating the fixed pool of
// hand-written curated engines and Gemini theme hints (see CLAUDE.md), the
// combinatorial space itself grows every day this runs: any Gemini engine
// that passes the SAME quality gate used to approve it for today's actual
// published video also gets copied into the permanent curated pool
// (engines/manual/), so it becomes available as a fallback option on any
// future day Gemini fails or is disabled -- engines x themes x palettes x
// seeds compounds daily instead of staying fixed at 6 hand-written engines.
// Not gated on "first attempt only" -- if it was good enough to publish
// today, it's good enough to be a future fallback candidate, same bar.
async function promoteToCuratedPool(enginePath, themeHint, date) {
  const destName = `auto-${date}-${slugify(themeHint)}.html`;
  const destPath = path.join(MANUAL_DIR, destName);
  await copyFile(enginePath, destPath);
  console.log(`[index] promoted today's Gemini engine to the curated pool: engines/manual/${destName}`);

  // 2026-09-06: SHAPE_ARCHETYPES (see above) requires a human to manually
  // classify each new 3D engine's basic-unit "shape vocabulary" -- it has
  // no way to do this automatically (a fully general "what is the repeated
  // element" descriptor is a harder, unverified research problem, per the
  // comment above). That manual step has already silently failed to happen
  // twice for real promoted engines (auto-2026-08-30-scenic-view-of-gardens,
  // auto-2026-09-03-the-poets-henj-and-jichin-...), both of which render
  // individual cube meshes -- the same basic unit as solids3d/lattice3d --
  // but sat unclassified until a user complaint (screenshot of a repeated
  // cube/prism pattern) surfaced it. A silent gap that depends on someone
  // remembering to check by hand, with nothing prompting the check, is
  // exactly how it recurred. This warning makes the gap loud instead: any
  // future WebGL promotion prints directly in the job log so it can't be
  // missed the same way again -- it does not block promotion (an
  // unclassified engine still ships and joins the pool; the fallback
  // rotation just treats it as its own archetype until a human adds it
  // here, same behaviour as before this warning existed).
  if (isWebGLEngine(destPath) && !(destName in SHAPE_ARCHETYPES)) {
    console.warn(`[index] NOTE: ${destName} is a new WebGL (3D) engine not yet classified in `
      + `SHAPE_ARCHETYPES (src/index.js). If it renders the same basic unit as an existing `
      + `entry (currently: ${[...new Set(Object.values(SHAPE_ARCHETYPES))].join(', ')}), add it `
      + `by hand so the fallback rotation can't pick two same-basic-unit engines back to back.`);
  }
  return destPath;
}

// Novelty gate on promotion (2026-08-25). promoteToCuratedPool() used to
// admit anything that passed validate.js -- but validate.js scores an engine
// in ISOLATION against absolute thresholds and has no cross-engine
// comparison at all, so a Gemini engine that merely re-renders an existing
// curated composition passed cleanly and became a permanent pool member.
// That is not hypothetical: auto-2026-08-12-radial-mandala-built-from-
// straight-line was admitted this way and measured 0.546 from
// kaleidoscope -- a near-duplicate, and the closest pair in the whole pool
// (next-closest unrelated pair 0.674, median 1.263). It was removed and this
// gate added, because deleting the one file does nothing to stop the next
// one. Same lesson as the earlier "too white" incident: when a promoted
// engine turns out bad, the fix belongs in the gate so it can't recur for
// ANY engine.
//
// Reads precomputed fingerprints from state/engine-fingerprints.json
// (refresh with `node scripts/analyze-pool.js`) so a production run only
// has to fingerprint the ONE new candidate (~20s) rather than re-render the
// whole pool.
//
// FAILS CLOSED: if the cache is missing/unusable or fingerprinting throws,
// promotion is skipped rather than allowed. Promotion is entirely optional
// -- the day's video still renders and publishes either way -- so declining
// to grow the pool is strictly cheaper than admitting an unverified engine.
const FINGERPRINT_CACHE_PATH = path.join(repoRoot, 'state', 'engine-fingerprints.json');
const MIN_NOVELTY_DISTANCE = 0.60;

async function noveltyDistance(enginePath) {
  const cache = JSON.parse(readFileSync(FINGERPRINT_CACHE_PATH, 'utf8'));
  const names = Object.keys(cache.vectors || {});
  if (names.length < 3) throw new Error(`fingerprint cache has only ${names.length} entries`);
  const candidate = await fingerprintEngine(enginePath);
  const { z } = zscoreMatrix([...names.map((n) => cache.vectors[n]), candidate]);
  const cz = z[z.length - 1];
  let nearest = null, best = Infinity;
  for (let i = 0; i < names.length; i++) {
    const d = distance(cz, z[i]);
    if (d < best) { best = d; nearest = names[i]; }
  }
  return { nearest, distance: best, vector: candidate };
}

// Reads the pattern name Gemini was asked to write into its file's <head>
// (see generate.js, PATTERN NAME). Returns null if the tag is missing; the
// title then falls back to a generic subject in metadata.js.
async function readPatternName(enginePath) {
  try {
    const html = await readFile(enginePath, 'utf8');
    const m = html.match(/<meta\s+name="pattern-name"\s+content="([^"]{1,80})"/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  const dryRun = cli['no-upload'] === true || process.env.DRY_RUN === '1';

  console.log(`[index] === daily run ${new Date().toISOString()} ===`);

  // Fetch today's image ONCE, up front, from whichever source the daily
  // rotation picks (NASA APOD / Pixabay / The Met / Smithsonian -- see
  // src/imageSources.js) -- it now drives BOTH Gemini's creative theme
  // (imageThemeHint() in generate.js, replacing the old round-robin
  // theme-hint list -- see CLAUDE.md/generate.js for why) and curated-
  // engine recoloring below, instead of being fetched twice for two
  // separate purposes. Non-fatal: imageInfo stays null on any/every
  // source's failure and both consumers degrade gracefully (Gemini falls
  // back to a generic "invent your own" instruction; curated engines keep
  // their built-in palette).
  const wantImage = process.env.IMAGE_PALETTE !== '0' && cli['no-image'] !== true;
  let imageInfo = null;
  if (wantImage) {
    try {
      const dateStr = new Date().toISOString().slice(0, 10);
      const seedForImage = cli.seed ?? (process.env.SEED || defaultSeedStr());
      imageInfo = await dailyImage({ date: dateStr, seed: seedForImage });
      if (!imageInfo) console.log('[index] no image available today (every source failed or is unconfigured).');
    } catch (e) {
      console.warn(`[index] image fetch skipped: ${e.message}`);
    }
  }

  const choice = await chooseEngine(cli, imageInfo);
  if (choice.skip) {
    console.warn(`[index] SKIPPING today's video: ${choice.reason}. Nothing rendered or uploaded.`);
    return;
  }
  const { engine, source, themeHint, date } = choice;
  const engineName = path.basename(engine, '.html');

  // Resolve config once so render + metadata agree on seed/duration.
  const cfg = resolveConfig({ ...cli, engine });

  console.log(`[index] engine=${engineName} (${source}) seed=${cfg.seed} duration=${cfg.duration}s upload=${!dryRun}`);

  // Grow the curated pool from today's approved Gemini engine (see
  // promoteToCuratedPool for why). Skipped on dry runs so ad-hoc/test
  // invocations don't leave permanent files behind, and skippable via
  // --no-promote / PROMOTE_ENGINES=0 as an escape hatch.
  const promoteEnabled = process.env.PROMOTE_ENGINES !== '0' && cli['no-promote'] !== true;
  let noveltyVector = null;
  if (!dryRun && promoteEnabled && source.startsWith('gemini')) {
    try {
      // Novelty gate first -- see noveltyDistance() for why validate.js
      // passing is not sufficient grounds to admit an engine permanently.
      const nov = await noveltyDistance(engine);
      noveltyVector = nov.vector;
      if (nov.distance < MIN_NOVELTY_DISTANCE) {
        console.warn(`[index] NOT promoting: too similar to ${nov.nearest} `
          + `(novelty ${nov.distance.toFixed(3)} < ${MIN_NOVELTY_DISTANCE}). `
          + `Today's video still ships; the pool just doesn't gain a near-duplicate.`);
      } else {
        console.log(`[index] novelty ok: ${nov.distance.toFixed(3)} from nearest (${nov.nearest}).`);
        await promoteToCuratedPool(engine, themeHint, date);
      }
    } catch (e) {
      // Fail closed -- skip promotion rather than admit an unverified engine.
      console.warn(`[index] skipping promotion (novelty check unavailable): ${e.message}`);
    }
  }

  // Remember every published Gemini engine, promoted or not, so the novelty
  // gate and the next Gemini prompt can see designs that never reach
  // engines/manual/ (see src/archive.js). Skipped on dry runs.
  if (!dryRun && source.startsWith('gemini')) {
    try {
      const dest = await archiveEngine({ repoRoot, enginePath: engine, date, vector: noveltyVector });
      console.log(`[index] archived today's engine: ${path.relative(repoRoot, dest)}`);
    } catch (e) {
      console.warn(`[index] archive failed (video still ships): ${e.message}`);
    }
  }

  // Recolor curated engines from the same already-fetched NASA image (see
  // the fetch near the top of main()). Only for curated engines -- Gemini
  // engines generate their own colours. An explicit --colors/COLORS
  // override always wins.
  const renderCli = { ...cli, engine };
  // Scene playlist (src/render.js buildPlaylist, 2026-09-08): describe the
  // whole curated pool -- path, dimension, shape archetype -- so the hour
  // can rotate through different engines after the headline scene, never
  // playing two same-archetype engines back to back. A file byte-identical
  // to today's headline (its just-promoted copy, on a Gemini day) is left
  // out so the "different" engine isn't secretly the same one.
  const headlineBytes = readFileSync(engine);
  renderCli.scenePool = [engine, ...curatedPool()]
    .filter((p, i, arr) => arr.indexOf(p) === i)
    .filter((p) => p === engine || !readFileSync(p).equals(headlineBytes))
    .map((p) => ({ path: p, is3D: isWebGLEngine(p), archetype: archetypeOf(path.basename(p, '.html')) }));
  let imageCredit = null;
  const wantRecolor = imageInfo && !source.startsWith('gemini') && !cli.colors && !process.env.COLORS;
  if (wantRecolor) {
    renderCli.colors = encodeColors(imageInfo.colors);
    imageCredit = imageInfo;
    console.log(`[index] recolouring ${engineName} from ${imageInfo.source}: "${imageInfo.title}" (${imageInfo.colors.length} colours)`);
    // Structure (a low-res luminance grid sampled from the same image) is
    // only meaningful to engines that read the `lum` param (currently
    // composer.html) -- harmless no-op extra URL param for every other
    // engine, which just ignores params it doesn't know.
    if (imageInfo.structure) {
      renderCli.lum = encodeStructure(imageInfo.structure, imageInfo.gridW, imageInfo.gridH);
    }
  } else if (!imageInfo) {
    console.log('[index] no image palette today; using engine default palette.');
  }
  // Playlist scenes after a Gemini headline still share the day's palette
  // (the Gemini engine draws its own colours; the curated engines that
  // follow it would otherwise each fall back to a different built-in one).
  if (imageInfo && !renderCli.colors && !cli.colors && !process.env.COLORS) {
    renderCli.sceneColors = encodeColors(imageInfo.colors);
    if (imageInfo.structure) renderCli.sceneLum = encodeStructure(imageInfo.structure, imageInfo.gridW, imageInfo.gridH);
  }

  // Optional license-free (CC0) background music, fetched from Jamendo
  // (src/stockMusic.js) rather than synthesized -- user request 2026-08-19,
  // "don't make music yourself, get a license free music somewhere".
  // Enabled/disabled by the same cfg.music flag render() itself would use
  // (--music=0 / MUSIC=0). Any failure is non-fatal: renderCli.musicTrackPath
  // just stays unset and render() ships the video silent, same as before
  // this feature existed.
  let musicCredit = null;
  if (cfg.music) {
    try {
      mkdirSync(cfg.outDir, { recursive: true });
      const dateStr = new Date().toISOString().slice(0, 10);
      const trackPath = path.join(cfg.outDir, 'stock-track.mp3');
      const track = await dailyStockTrack({ date: dateStr, seed: cfg.seed, destPath: trackPath });
      if (track) {
        renderCli.musicTrackPath = track.path;
        musicCredit = track;
        console.log(`[index] background music: "${track.title}" by ${track.username} (${track.license || 'CC0'}, jamendo.com)`);
      } else {
        console.log('[index] no stock music available today; video will be silent.');
      }
    } catch (e) {
      console.warn(`[index] stock music skipped: ${e.message}`);
    }
  }

  const renderResult = await render(renderCli);

  const metadata = buildMetadata({
    seed: cfg.seed,
    durationSec: cfg.duration,
    imageCredit,
    engineName,
    // Lets metadata.js title a Gemini-generated engine (which has no entry in
    // its ENGINE_SUBJECTS map -- a fresh file every day) as 3D vs 2D rather
    // than guessing from its photo-derived filename slug.
    engineIs3D: isWebGLEngine(engine),
    patternName: await readPatternName(engine),
    hasAudio: renderResult.hasAudio,
    musicCredit: renderResult.hasAudio ? musicCredit : null,
    // >1 distinct engine in the scene playlist: the description can say the
    // hour moves through a series of different patterns, not one design.
    sceneMix: new Set(renderResult.playlist || []).size > 1,
    // Growth wiring (2026-09-25): opt-in search-style titles, and the
    // channel/playlist IDs the descriptions link to. Default channel is the
    // one production uploads land on ("Pattern Flow", confirmed from the
    // upload response in the job log); src/upload.js warns if that changes.
    titleStyle: process.env.TITLE_STYLE,
    subCtaTop: process.env.SUB_CTA_TOP !== '0',
    channelId: process.env.YT_CHANNEL_ID || 'UCh2l3pS4l1J0mInJ23FjKsg',
    longPlaylistId: process.env.YT_PLAYLIST_LONG,
  });
  if (renderResult.playlist && renderResult.playlist.length > 1) {
    console.log(`[index] scene playlist: ${renderResult.playlist.join(' > ')}`);
  }

  // Custom thumbnail: most vivid candidate frame + big text (see
  // src/thumbnail.js). Non-fatal: on any failure the plain frame render()
  // already wrote is uploaded instead. THUMB_TEXT=0 turns it off.
  if (process.env.THUMB_TEXT !== '0' && renderResult.thumbnailCandidates?.length) {
    try {
      const t = await composeThumbnail({
        candidates: renderResult.thumbnailCandidates,
        outPath: renderResult.thumbnail,
        // No duration text on the thumbnail (owner request 2026-10-02);
        // the title already says "1 Hour". Just the pattern name.
        subline: metadata.subject,
      });
      console.log(`[index] thumbnail: picked ${path.basename(t.picked)} of ${t.scores.length} candidates, added text`);
    } catch (e) {
      console.warn(`[index] custom thumbnail failed, using the plain frame: ${e.message}`);
    }
  }
  console.log(`[index] long title : ${metadata.long.title}`);
  console.log(`[index] short title: ${metadata.short.title}`);

  if (dryRun) {
    console.log('[index] DRY RUN — skipping upload. Outputs:');
    console.log(`        long : ${renderResult.long}`);
    console.log(`        short: ${renderResult.short}`);
    console.log(`        thumb: ${renderResult.thumbnail}`);
    return;
  }

  const uploaded = await uploadAll({
    longFile: renderResult.long,
    shortFile: renderResult.short,
    thumbnailFile: renderResult.thumbnail,
    metadata,
  });

  console.log('[index] uploaded:');
  if (uploaded.long) console.log(`        long : https://youtu.be/${uploaded.long.id}`);
  if (uploaded.short) console.log(`        short: https://youtu.be/${uploaded.short.id}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('[index] FAILED:', e.stack || e.message);
    process.exit(1);
  });
}

export { main };
