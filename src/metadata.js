// Templated metadata generation for the long video and the Short.
// No network calls — purely local string templating, plus one small persisted
// state file (state/title-rotation.json) so titles don't collide across days;
// see pickMood() below for why a pure seed-hash pick was not enough.

import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const MOODS = [
  'Hypnotic', 'Ambient', 'Mesmerizing', 'Calming', 'Dreamy',
  'Meditative', 'Soothing', 'Ethereal', 'Tranquil', 'Cosmic',
];

// What the video ACTUALLY SHOWS, per engine (2026-09-07). This used to be a
// flat 6-entry list picked from the seed hash, deliberately "engine-agnostic"
// -- which meant the title routinely described something the viewer never
// sees. Real, confirmed examples from production: 2026-08-31 rendered
// solids3d.html (floating lit 3D cubes and octahedra) and was published as
// "Meditative Kaleidoscope Patterns"; 2026-09-02 rendered the drifting-solids
// engine and was published as "Hypnotic Kaleidoscope Patterns". Neither video
// contains a kaleidoscope. User complaint, verbatim: "the title names are
// repeated. based on the video patterns, the title should be different."
//
// Descriptions are kept short (house rule: title = mood + subject, a few
// words) and searchable -- "Penrose Tiling" or "Prime Number Spiral" is both
// more accurate AND a better SEO term than a generic "Geometric Patterns",
// so this is a discovery win, not just a correctness fix. Engines not listed
// here (notably the auto-<date>-<slug> engines Gemini writes, which are new
// every day and whose slug comes from the source PHOTO's title, not from
// what the engine draws) fall back to a dimension-aware generic below.
const ENGINE_SUBJECTS = {
  arcrings: 'Mandala Rings',
  automaton: 'Fractal Cell Growth',
  cascade: 'Cascading Blocks',
  chladni: 'Cymatic Wave Patterns',
  columnarbasalt: 'Basalt Column Field',
  composer: 'Geometric Composition',
  dendrite: 'Fractal Branches',
  diagrid: 'Diagrid Tower Lattice',
  diatomlattice: 'Diatom Shell Lattice',
  doylespiral: 'Doyle Spiral Circles',
  dragonfold: 'Dragon Curve Fractal',
  foamcoarsen: 'Foam Coarsening Cells',
  frostgrowth: 'Frost Crystal Growth',
  geodome: 'Geodesic Dome',
  geometric: 'Sacred Geometry Mandala',
  grid: 'Op-Art Grid',
  herringbone: 'Herringbone Weave',
  hilbertweave: 'Hilbert Curve Weave',
  hoppercrystal: 'Hopper Crystal Staircase',
  hyperbolic: 'Hyperbolic Tiling',
  ikatweave: 'Ikat Weave Patterns',
  juliabands: 'Julia Set Escape Bands',
  fracturepearls: 'Healed Fracture Pearls',
  kumiko: 'Kumiko Lattice',
  ammonite: 'Ammonite Septa Fluting',
  hankin: 'Islamic Star Lattice',
  mondrian: 'Mondrian Block Partition',
  kaleidoscope: 'Kaleidoscope Patterns',
  kolam: 'Kolam Knot Lattice',
  kuramotochimera: 'Synchronizing Oscillator Rings',
  impactshock: 'Shockwave Tile Impacts',
  fireworks: 'Fireworks Bursts',
  langtonsant: "Langton's Ant Colonies",
  lattice3d: 'Spinning Cube Lattice',
  liesegang: 'Liesegang Rings',
  mashrabiya: 'Kinetic Mashrabiya Screen',
  moire: 'Moire Patterns',
  murmuration: 'Starling Murmuration Flock',
  muqarnas: 'Muqarnas Honeycomb Vault',
  orbweb: 'Spider Web Spiral',
  pendulumwave: 'Pendulum Wave',
  phasespikes: 'Hexagon Spike Lattice',
  phyllotaxis: 'Golden Spiral Clusters',
  primespiral: 'Prime Number Spiral',
  quasicrystal: 'Penrose Tiling',
  radiolarian: 'Radiolarian Shell Lattice',
  reactiondiffusion: 'Reaction Diffusion Patterns',
  rosenspikes: 'Ferrofluid Spikes',
  schlieren: 'Liquid Crystal Schlieren Texture',
  solids3d: 'Floating 3D Solids',
  spaceframe: 'Octet Space Frame',
  spinbounce: 'Bouncing Balls',
  spirograph: 'Spirograph Mandala',
  starburst: 'Starburst Mandala',
  strangeattractor: 'Chaotic Strange Attractor',
  stripweave: 'Woven Strip Patterns',
  tabletweave: 'Tablet Weaving Bands',
  taniko: 'Taniko Woven Borders',
  tartansett: 'Tartan Plaid Weave',
  temari: 'Embroidered Temari Spheres',
  tensegritychain: 'Floating Tensegrity Chain',
  prismbloom: 'Layered Glowing Polygons',
  fluidmarble: 'Swirling Neon Dye Marble',
  tessellation: 'Recursive Tessellation',
  torusrings3d: 'Glowing 3D Rings',
  truchet: 'Truchet Tile Maze',
  vegasphere: 'Bulging Op Art Checkerboard',
  tunnel: 'Endless Polygon Tunnel',
  topomap: 'Topographic Contour Lines',
  slidepuzzle: 'Sliding Tile Puzzle',
  mobius: 'Mobius Stripe Band',
  timestables: 'Times Table Chord Circles',
  harmonograph: 'Harmonograph Trails',
  ewaldspots: 'Crystal Diffraction Spots',
  spiralterrace: 'Crystal Spiral Terraces',
  seigaiha: 'Seigaiha Wave Scales',
  brickbond: 'Brick Bond Wall',
  mudcrack: 'Mud Crack Network',
  hitomezashi: 'Hitomezashi Stitch Field',
  pinwheel: 'Pinwheel Triangle Squares',
  hopffibers: 'Linked Hopf Tori',
  hypnospiral: 'Hypnotic Spiral Zoom',
  infinitemirror: 'Infinite Mirror Tunnel',
  streamlines: 'Flowing Streamlines',
  scrollvines: 'Scroll Vine Ornaments',
  voderberg: 'Voderberg Spiral',
  voronoimosaic: 'Voronoi Mosaic',
  widmanstatten: 'Crystal Lattice Bands',
  wingscales: 'Butterfly Wing Scales',
  wireframe: 'Wireframe Polytopes',
  ziggurat: 'Art Deco Mandala',
};

// Engines whose picture genuinely reads as a kaleidoscope / mandala
// (centred, radially symmetric), checked by rendering a frame of each
// candidate and looking at it (2026-09-28). Channel analytics listed
// "Kaleidoscope" and "Sacred Geometry" titles as the videos bringing
// viewers back, so these get mandala/kaleidoscope wording in their subject
// and tags, and src/index.js features them more often (featuredMandala in
// curatedOr). Quasicrystal, muqarnas and orbweb are radial too but did not
// read as mandalas in the check, so they are deliberately left out.
export const MANDALA_ENGINES = ['kaleidoscope', 'starburst', 'spirograph', 'geometric', 'arcrings', 'ziggurat'];
const MANDALA_TAGS = ['mandala', 'kaleidoscope', 'sacred geometry', 'mandala screensaver', 'kaleidoscope screensaver'];

// Fallback for engines with no entry above -- Gemini's daily auto-* engines.
// Their filename slug describes the SOURCE PHOTO ("scenic-view-of-gardens"),
// not the rendered visual, so it would produce actively wrong titles; the one
// thing genuinely known about them is whether they render real lit 3D (see
// isWebGLEngine() in src/index.js, which passes engineIs3D through).
// A single generic subject per dimension made every Gemini day's title the same
// two-word phrase, and the title memory (mood + subject) ran out of fresh
// combinations after six days, so the same title came back (2026-10-24, user
// report). Fallbacks are therefore a pool of subjects that are all still true
// of any lit/flat engine, and buildMetadata() picks a subject + mood pair that
// is not in recent memory.
const GENERIC_SUBJECTS_3D = [
  'Lit 3D Geometry', 'Glowing 3D Forms', 'Rotating 3D Structures', 'Floating 3D Geometry',
];
const GENERIC_SUBJECTS_2D = [
  'Generative Geometry', 'Abstract Geometric Patterns', 'Geometric Light Patterns',
  'Shifting Geometric Forms', 'Layered Geometric Mosaic', 'Geometric Motion Art',
];

// Every subject this engine may be titled with, in preference order. Known
// engines have exactly one; unlisted engines (the Gemini auto-* files) get the
// generic pool for their dimension.
// Gemini's own name for what it drew (the <meta name="pattern-name"> tag, see
// generate.js). Accepted only if it is 2-4 plain words and not a generic filler
// word on its own, so a bad name falls back to the generic pool below.
const GENERIC_WORDS = new Set(['geometric', 'motion', 'art', 'abstract', 'pattern', 'patterns', 'screensaver', 'generative', 'geometry', 'visuals']);
function cleanPatternName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!/^[A-Za-z][A-Za-z -]{3,58}$/.test(name)) return null;
  const words = name.split(' ');
  if (words.length < 2 || words.length > 4) return null;
  if (words.every((w) => GENERIC_WORDS.has(w.toLowerCase()))) return null;
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

// Gemini's pattern names are invented ("Vortex Spire Grid"), so nobody types
// them into search. When a name contains a known visual word, title it with a
// search-friendly subject instead and keep the invented name as a tag
// (2026-11-29, after the Vortex video drew most of its views from Suggested
// videos while its title used an invented name). First match wins.
const SEARCH_SUBJECTS = [
  [/vortex|spiral|swirl|twist|whirl/i, 'Hypnotic Spiral Vortex'],
  [/grid|lattice|mesh|tessel|tile|woven/i, 'Geometric Grid Pattern'],
  [/ring|orbit|torus|circle|loop/i, 'Orbiting Rings'],
  [/wave|ripple|flow|stream|drift/i, 'Flowing Waves'],
  [/nebula|galaxy|cosmic|stellar|astral/i, 'Cosmic Geometry'],
  [/crystal|prism|facet|shard|gem/i, 'Crystal Geometry'],
  [/mandala|kaleid|rosette/i, 'Kaleidoscope Mandala'],
];
export function searchSubjectFor(patternName) {
  if (typeof patternName !== 'string') return null;
  for (const [re, subject] of SEARCH_SUBJECTS) if (re.test(patternName)) return subject;
  return null;
}

function subjectCandidatesFor(engineName, engineIs3D, patternName) {
  const name = String(engineName || '').trim();
  const known = ENGINE_SUBJECTS[name];
  if (known) return [known];
  const searchable = searchSubjectFor(patternName);
  if (searchable) return [searchable];
  const named = cleanPatternName(patternName);
  if (named) return [named];
  // 13 curated engines added 2026-09-10..25 shipped without an entry, so
  // e.g. the 2026-09-27 Doyle spiral video was titled "Generative Geometry".
  // Only Gemini's auto-* engines are expected to land here; say so loudly
  // for anything else so the job log shows the gap.
  if (name && !name.startsWith('auto-')) {
    console.warn(`[metadata] no ENGINE_SUBJECTS entry for curated engine "${name}" -- title falls back to a generic subject; add one in src/metadata.js`);
  }
  return engineIs3D ? GENERIC_SUBJECTS_3D : GENERIC_SUBJECTS_2D;
}

const USE_CASES = [
  'for Focus & Study', 'for Sleep & Relaxation', 'for Deep Work',
  'for Meditation', 'to Unwind', 'for Calm & Concentration',
];

// Broad + LSI (related-term) tags so YouTube's matching has more to work
// with than the same handful of words repeated. Deliberately avoids any
// "music"/audio-implying terms — the videos are fully silent by design (no
// audio track at all), so claiming otherwise would mislead searchers.
const BASE_TAGS = [
  'generative art', 'screensaver', 'ambient', 'relaxing', 'study background',
  'sleep', 'meditation', 'abstract', 'visuals', 'satisfying', 'procedural art',
  'creative coding', 'background video', 'chill', 'focus', 'geometric art',
  'sacred geometry', 'kaleidoscope', 'hypnotic visuals', 'stress relief',
  'deep sleep', 'work from home', 'no talking', 'silent video', 'seamless loop',
  'trippy visuals', 'psychedelic art', 'desktop wallpaper', 'tv screensaver',
  'looping background', 'calming visuals',
];

// Small deterministic hash so we can pick template variants from a seed.
function hashSeed(seed) {
  let h = 2166136261 >>> 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function pick(arr, n) {
  // Robust to negative `n` (JS `>>` is signed, so hashes with the high bit set
  // can give negative indices). Use unsigned modulo into the array length.
  const i = Math.abs(n | 0) % arr.length;
  return arr[i];
}

function formatDate(d = new Date()) {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

// Recently-published titles, so a title can't repeat while it's still fresh
// in a subscriber's feed (2026-09-07). The old scheme picked mood and subject
// from independent slices of the seed hash, with no memory of what shipped
// before -- exactly the same "a date-hash pick can coincidentally collide"
// bug class already fixed twice in this project (curatedOr()'s engine
// rotation, and the since-removed theme-hint rotation; see CLAUDE.md).
// Measured before changing anything, by running the OLD buildMetadata across
// 45 consecutive real dates: only 29 distinct titles, with "Mesmerizing
// Kaleidoscope Patterns" and "Ambient Geometric Patterns" each shipping 3
// times and twelve more titles shipping twice. That is a hash-collision
// problem, not bad luck: 10 moods x 6 subjects = 60 combinations sampled
// with replacement collides constantly (birthday paradox).
//
// Same persistence convention as state/engine-rotation.json and
// state/image-source-rotation.json: the workflow's "Persist rotation state"
// step does `git add state/`, so this file is picked up automatically with
// no workflow change, and that step is already skipped on dry_run so test
// invocations can't consume real titles.
const TITLE_STATE_PATH = path.join(repoRoot, 'state', 'title-rotation.json');
const RECENT_TITLE_MEMORY = 40;

function readRecentTitles() {
  try {
    const data = JSON.parse(readFileSync(TITLE_STATE_PATH, 'utf8'));
    return Array.isArray(data.recent) ? data.recent.filter((t) => typeof t === 'string') : [];
  } catch {
    return []; // missing/corrupt -- behave like a fresh checkout, no constraint
  }
}

function writeRecentTitles(recent) {
  try {
    mkdirSync(path.dirname(TITLE_STATE_PATH), { recursive: true });
    writeFileSync(
      TITLE_STATE_PATH,
      `${JSON.stringify({ recent: recent.slice(0, RECENT_TITLE_MEMORY), updatedAt: new Date().toISOString() }, null, 2)}\n`,
    );
  } catch (e) {
    console.warn(`[metadata] could not persist title rotation state: ${e.message}`);
  }
}

// Choose the mood that makes a title nobody has seen recently. The subject is
// now pinned to whatever engine actually rendered (see ENGINE_SUBJECTS), so
// mood is the free axis: pick, from the moods that would NOT reproduce a
// recent title, the one the seed hash selects. Falls back to a plain
// seed-hash pick over all moods if every combination for this subject is
// already in recent memory (only reachable if one engine ships more than
// MOODS.length times inside the memory window -- the archetype-aware engine
// rotation makes that very unlikely, but the fallback keeps this total
// rather than throwing).
// Picks the (mood, subject) pair. Every pair from the candidate subjects is
// considered; the seed hash chooses among the pairs that are not in recent
// memory, so a generic subject can't stay stuck behind one mood cycle.
function pickMoodAndSubject(subjects, seedHash, recent) {
  const pairs = [];
  for (const subject of subjects) for (const mood of MOODS) pairs.push({ mood, subject });
  const fresh = pairs.filter((p) => !recent.includes(`${p.mood} ${p.subject}`));
  const from = fresh.length > 0 ? fresh : pairs;
  return pick(from, seedHash);
}

// Build metadata for both outputs.
//   info: { seed, date?, durationSec?, engineName?, palette? }
export function buildMetadata(info = {}) {
  const seed = info.seed ?? '0';
  const date = info.date ?? formatDate();
  const h = hashSeed(seed);

  // Subject describes what actually rendered; mood is chosen to avoid
  // repeating a recently-published title (see ENGINE_SUBJECTS / pickMood).
  // `persistTitle: false` lets a caller preview a title without consuming it
  // from the recent-memory window (used by the verification scripts).
  const recent = readRecentTitles();
  const { mood, subject } = pickMoodAndSubject(
    subjectCandidatesFor(info.engineName, info.engineIs3D, info.patternName), h, recent,
  );
  const useCase = pick(USE_CASES, h >>> 6);
  if (info.persistTitle !== false) {
    writeRecentTitles([`${mood} ${subject}`, ...recent.filter((t) => t !== `${mood} ${subject}`)]);
  }

  // Describe the actual render length for the description (kept out of the
  // title, which is intentionally just a few words: mood + subject).
  const durLabel = durationLabel(info.durationSec);
  // Search-intent titles are the DEFAULT since 2026-09-25 (added opt-in that
  // morning for subscriber growth; the owner then said "do all yourself",
  // which switched it on). Every high-view video in this niche puts the words
  // people actually type -- "Screensaver", "1 Hour" -- in the title, while
  // "Ambient Geometric Composition" matches no query anyone searches.
  // TITLE_STYLE=short (repo variable) restores the old mood + subject title.
  // The recent-title memory still keys on mood + subject, so the no-repeat
  // guarantee is identical in both styles.
  const searchStyle = String(info.titleStyle || '').toLowerCase() !== 'short';
  // Keyword form (2026-11-29): the top-performing titles used "Screensaver"
  // and a viewer-use phrase ("for Sleep & Focus"); the 2026-10-31 format
  // dropped both. TITLE_KEYWORDS=0 restores the plain "{subject} 1 Hour Video".
  const keywordTitles = String(process.env.TITLE_KEYWORDS ?? '1') !== '0';
  const longTitle = clampTitle(searchStyle
    ? (keywordTitles
      ? `${subject} Screensaver | ${durLabel.search} ${mood} Visuals for Sleep & Focus`
      : `${subject} ${durLabel.search} Video`)
    : `${mood} ${subject}`);

  // Optional credit when the day's colours were drawn from an image (e.g. NASA
  // APOD). info.imageCredit = { source, title, imageUrl }.
  const ic = info.imageCredit;
  const creditLine = ic && ic.title
    ? `Today's colour palette is inspired by ${ic.source}: "${ic.title}".`
    : undefined;

  // Description structure follows current YouTube SEO guidance: a hook in the
  // first ~150 chars (shown in search results / above the "Show more" fold,
  // so it needs the value proposition + primary keywords up front, not just
  // a mood label), then a longer keyword-rich body (200-500 words performs
  // best), a subscribe CTA (genuinely relevant for a daily-upload channel),
  // then hashtags last. Deliberately says nothing about HOW the video was
  // made (no "generated"/"automated"/"AI"/"seed"/"engine" language, no raw
  // debug fields) — viewers care what it's like to watch, not the pipeline
  // behind it; that's implementation detail, not marketing copy.
  const hasAudio = !!info.hasAudio;
  const audioHookFragment = hasAudio ? ' with calming ambient music' : ', silent & looping';
  const hook = `${mood} ${subject} — ${durLabel.phrase} of vivid, ever-shifting geometric visuals${audioHookFragment}, perfect ${useCase.toLowerCase()}, deep sleep, or focus.`;

  // "every few minutes" is literally true now: src/render.js re-seeds the
  // engine into a fresh composition each scene (~4 min) with a crossfade
  // between them, so this is an accurate description, not marketing spin.
  const visualParagraph = info.sceneMix
    ? `It opens with today's ${subject.toLowerCase()}, then keeps moving: every couple of minutes the scene dissolves into a completely different pattern — tilings, lattices, spirals, lit 3D forms and more, all sharing one colour palette — so the hour is a journey through dozens of designs, never a loop. Expect bold, saturated colour, sharp-edged geometry, and something new on screen whenever you glance back. No two days play the same sequence.`
    : 'Watch bold, saturated colour and crisp geometry keep transforming across the full runtime — every few minutes the pattern dissolves into a fresh arrangement of the same design, so it never settles into a loop. Expect kaleidoscopic symmetry, sharp-edged polygons, and a palette that drifts and deepens the longer you watch. No two days look quite the same, so there\'s always something new if you check back tomorrow.';

  const audioParagraph = hasAudio
    ? 'This video features a soft ambient soundtrack that plays quietly in the background alongside the visuals. Works great as animated wallpaper, a TV or desktop screensaver, or company while you work, study, code, read, journal, do yoga, or wind down before sleep.'
    : 'This video is completely silent — no music, no talking, no sound effects — so you can pair it with your own playlist, a podcast, white noise, or just enjoy it on mute. Works great as animated wallpaper, a TV or desktop screensaver, or an ambient backdrop while working, studying, coding, reading, journaling, meditating, doing yoga, or winding down before sleep.';

  // Music credit is a courtesy, not a legal requirement (only CC0-licensed
  // tracks are used — see src/stockMusic.js), same spirit as the image
  // credit above.
  const mc = info.musicCredit;
  const musicCreditLine = hasAudio && mc && mc.title
    ? (mc.license === 'CC0' || !mc.license
      ? `Music: "${mc.title}" by ${mc.username} (jamendo.com, CC0 license).`
      : `Music: "${mc.title}" by ${mc.username} (jamendo.com, ${mc.license} license: ${mc.licenseUrl}).`)
    : undefined;

  // Subscribe link with YouTube's ?sub_confirmation=1, which opens the
  // subscribe dialog directly instead of just the channel page.
  const subscribeUrl = info.channelId
    ? `https://www.youtube.com/channel/${info.channelId}?sub_confirmation=1`
    : undefined;
  const playlistUrl = info.longPlaylistId
    ? `https://www.youtube.com/playlist?list=${info.longPlaylistId}`
    : undefined;

  // Subscribe ask above the fold (2026-10-20): the only subscribe link used to
  // sit after three paragraphs, below the "Show more" fold where most viewers
  // never reach it. Long-form videos are the conversion engine (Shorts mostly
  // bring reach), so the ask goes straight under the hook. SUB_CTA_TOP=0
  // (info.subCtaTop === false) restores the old bottom-only placement.
  const subCtaTop = !!subscribeUrl && info.subCtaTop !== false;
  const description = [
    hook,
    subCtaTop ? `Subscribe for a new pattern every day: ${subscribeUrl}` : undefined,
    '',
    visualParagraph,
    '',
    audioParagraph,
    creditLine ? '' : undefined,
    creditLine,
    musicCreditLine ? '' : undefined,
    musicCreditLine,
    '',
    `New ${mood.toLowerCase()} ${subject.toLowerCase()} every day — subscribe so you never miss tomorrow's.`,
    subscribeUrl && !subCtaTop ? `Subscribe: ${subscribeUrl}` : undefined,
    playlistUrl ? `Every full-length video so far: ${playlistUrl}` : undefined,
    '',
    '#generativeart #screensaver #ambient #relaxing #hypnotic',
  ].filter((line) => line !== undefined).join('\n');

  const mandalaTags = MANDALA_ENGINES.includes(String(info.engineName || '').trim()) ? MANDALA_TAGS : [];
  // The invented pattern name stays searchable as a tag when the title uses a
  // search-friendly subject instead (see searchSubjectFor above).
  const invented = cleanPatternName(info.patternName);
  const inventedTags = invented && invented !== subject ? [invented, `${invented} screensaver`] : [];
  const tags = buildTags([mood, subject, ...mandalaTags, ...inventedTags, `${subject} screensaver`, `${durLabel.tag} screensaver`, 'relaxing screensaver', 'generative screensaver', durLabel.tag]);

  // YouTube Shorts: keep the title short, lead the description with the same
  // hook style (short-form viewers decide in the first line too), include
  // #Shorts (required for reliable Shorts-shelf placement).
  const shortTitle = clampTitle(searchStyle
    ? `${mood} ${subject} Video #Shorts`
    : `${mood} ${subject} #Shorts`);
  const shortDescription = [
    `A quick taste of today's ${subject.toLowerCase()}${hasAudio ? ', with a calming ambient soundtrack' : ''} — crisp, hypnotic, and endlessly satisfying to watch.`,
    `New pattern every day. Full ${durLabel.phrase} version is on the channel — subscribe for tomorrow's.`,
    subscribeUrl ? `Subscribe: ${subscribeUrl}` : undefined,
    '',
    '#Shorts #generativeart #satisfying #ambient #hypnotic',
  ].filter((line) => line !== undefined).join('\n');

  const shortTags = buildTags(['shorts', mood, subject, 'generative screensaver', durLabel.tag]);

  return {
    date,
    seed,
    channelId: info.channelId,
    // For the custom thumbnail text (src/thumbnail.js).
    subject,
    durationLabel: durLabel.search,
    long: {
      title: longTitle,
      description,
      tags,
      categoryId: '24', // Entertainment
    },
    short: {
      title: shortTitle,
      description: shortDescription,
      tags: shortTags,
      categoryId: '24',
      durationPhrase: durLabel.phrase,
    },
  };
}

// The Short is uploaded AFTER the long video (src/upload.js), so by then the
// long video's ID is known. Put a direct link to it on the Short's FIRST line
// -- the only line visible without expanding the description on the Shorts
// player. Before 2026-09-25 the Short only said "full version is on the
// channel", leaving a viewer who liked the short clip to go hunting for it.
// (Links in Shorts descriptions are not always tappable; the Studio "Related
// video" button is the tappable path and has no API, so this is the part code
// can do.) Returns a new object; the input is not mutated.
export function withFullVideoLink(shortMeta, longVideoId) {
  if (!shortMeta || !longVideoId) return shortMeta;
  const phrase = shortMeta.durationPhrase || 'full';
  return {
    ...shortMeta,
    description: `▶ Full ${phrase} version: https://youtu.be/${longVideoId}\n${shortMeta.description}`
      .replace(/ Full [^\n]* version is on the channel — subscribe/, ' Subscribe'),
  };
}

// Human-readable length labels derived from the render duration (seconds).
//   { title: "14 Minute", phrase: "14-minute", tag: "14 minutes" }
function durationLabel(durationSec) {
  const s = Number(durationSec);
  if (!Number.isFinite(s) || s <= 0) {
    return { title: '1 Hour', search: '1 Hour', phrase: 'one-hour', tag: '1 hour' };
  }
  if (s % 3600 === 0) {
    const h = s / 3600;
    const word = h === 1 ? 'One Hour' : `${h} Hour`;
    return { title: word, search: `${h} Hour`, phrase: h === 1 ? 'one-hour' : `${h}-hour`, tag: `${h} hour` };
  }
  const mins = Math.max(1, Math.round(s / 60));
  return { title: `${mins} Minute`, search: `${mins} Minute`, phrase: `${mins}-minute`, tag: `${mins} minutes` };
}

// YouTube titles must be <= 100 characters.
function clampTitle(t) {
  return t.length <= 100 ? t : t.slice(0, 99).trimEnd() + '…';
}

function dedupe(arr) {
  return [...new Set(arr)];
}

// YouTube's real tags-field limit is ~500 characters total (comma-separated),
// not a fixed item count. Build from priority extras first, then fill from
// BASE_TAGS, stopping before the budget is exceeded.
function buildTags(priorityExtras, charBudget = 480) {
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const raw of [...priorityExtras, ...BASE_TAGS]) {
    const t = String(raw).toLowerCase();
    if (seen.has(t)) continue;
    const added = t.length + (out.length > 0 ? 2 : 0); // ", " separator
    if (total + added > charBudget) continue;
    seen.add(t);
    out.push(t);
    total += added;
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(buildMetadata({ seed: process.argv[2] || '20260528' }), null, 2));
}
