// Phase 2: ask the Gemini API to write today's generative-art engine as a
// single self-contained HTML file that conforms to the engine contract. The
// result is written to engines/auto/YYYY-MM-DD.html and returned. Validation
// (src/validate.js) and Bloom fallback are handled by the orchestrator.
//
// Uses the Gemini REST API via global fetch (Node 20+); no extra dependency.
//   env: GEMINI_API_KEY (required), GEMINI_MODEL (default gemini-2.0-flash)

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { recentDesignNames } from './archive.js';
import { fileURLToPath } from 'node:url';
import { describeImageMood } from './palette.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Theme sourcing (2026-08-29 redesign). Previously this file picked a theme
// by round-robining a fixed, hand-written list of ~20-26 English phrases
// (THEME_HINTS_2D/3D). User complaint, verbatim: "I really don't like round
// robin them list. WE SHOULD NOT HAVE them list at all. A theme should be
// somehow picked from images from web or somewhere else." Correct call: a
// round-robin over ANY fixed list -- however large, however often it grows
// -- necessarily starts repeating verbatim once the list is exhausted, and
// "grows daily from research" (the previous fix) only pushed that ceiling
// out, it didn't remove it.
//
// Fix: derive the theme from that day's actual real photograph instead of
// any hand-written catalogue -- reusing the NASA Astronomy Picture of the
// Day integration this project already has (src/palette.js), which is
// fetched once per day, is legally safe (public domain, credited), and is
// already deterministic per date. imageInfo (title + explanation + the
// already-extracted colour palette + luminance grid) is fetched ONCE in
// src/index.js's main(), before chooseEngine() runs, and threaded through
// to generateEngine() here -- see imageThemeHint() below. Because the
// photo is genuinely different content every single day (not a fixed
// pool), there is no ceiling to run into, and no list to maintain, grow,
// or rotate at all.
//
// Why not have this file call WebSearch itself instead: generate.js runs
// as a plain Node script inside the GitHub Actions job (a REST call to the
// Gemini API), not an agentic Claude session -- it has no web-search
// capability, and adding one would mean a new external search API, a new
// secret, and a new failure mode just to duplicate what the NASA
// integration already does reliably.
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// Compose today's creative-direction text from the already-fetched NASA
// image (or a generic invent-your-own fallback when no image was
// available -- API down, non-image APOD, IMAGE_PALETTE=0, etc). Pure
// function of imageInfo: no state, no rotation, so a repair call naturally
// gets the identical theme back just by being given the same imageInfo,
// with no special reuse plumbing needed (there is no cursor left to
// accidentally advance twice).
//
// Returns { label, text }: `label` is a short human-readable tag (the
// image's own title, e.g. "The Sky Turns Above Paranal") used for logging
// and the promoted-engine filename slug; `text` is the longer sentence
// actually spliced into the Gemini prompt. Explicitly instructs an
// ABSTRACT interpretation (color family / mood / light-dark composition),
// not a literal depiction -- this is an ambient geometric screensaver, not
// astrophotography, and the house style already forbids recognisable
// objects/text on canvas.
export function imageThemeHint(imageInfo) {
  if (!imageInfo || !imageInfo.title) {
    return {
      label: 'no-photo-inspiration',
      text: 'No photographic inspiration was available today (the image fetch failed, was unavailable, or is disabled). Invent an original abstract geometric concept from your own knowledge of mathematics, nature, or architecture -- avoid defaulting to a generic mandala or grid; make a genuinely distinct structural choice.',
    };
  }
  const { title, explanation, colors, structure } = imageInfo;
  const mood = describeImageMood(colors, structure);
  const snippet = (explanation || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const truncated = explanation && explanation.length > 220 ? '…' : '';
  return {
    label: title,
    text: `Draw abstract inspiration from today's real photograph, NASA's Astronomy Picture of the Day, titled "${title}"${snippet ? `: ${snippet}${truncated}` : '.'} Visually the photo reads as ${mood.colorFamily} tones, ${mood.brightness}, with ${mood.contrast}. Do NOT depict the photo literally (no recognisable stars-as-dots, planets, nebula shapes, or text) -- instead translate its colour family, mood, and light/dark composition into an ORIGINAL abstract geometric pattern built from shapes, symmetry, tiling, or lit 3D structure.`,
  };
}

// Whether today's engine should be genuine lit 3D WebGL vs Canvas2D. This
// used to be implicit in which theme-hint bucket got picked (see the
// removed THEME_HINTS_3D list); now that theme content comes from a photo
// and carries no inherent dimension, the "more 3D than 2D" requirement
// (user request 2026-08-19) is instead a small, purely mechanical,
// content-independent decision -- a seed-hashed weighted coin flip, same
// determinism convention as everywhere else in this project. No bucket-
// size self-correction cap is needed here (unlike curatedOr()'s
// effectiveP3D()): that cap existed because a small FILE pool could get
// over-concentrated on one engine; Gemini can invent a fresh 3D engine
// every time, so there's no small pool to over-concentrate on.
// This is a FIRST-ATTEMPT default only -- chooseEngine() (src/index.js) can
// override the repair attempt's dimension to Canvas2D regardless of this
// function's result. See that override's own comment for why (2026-09-01:
// two real production days in a row failed BOTH attempts on a WebGL-
// specific bug -- doubling down on WebGL for the harder-to-get-right repair
// attempt was measurably worse than giving it an easier path to succeed).
const DESIRED_P_3D = 0.65;
function wantWebGL3D(seed) {
  return (hashStr(`${seed}:dim`) % 100) < DESIRED_P_3D * 100;
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

// Wrap the base prompt with the previous (failed) attempt and the validator's
// reasons so Gemini can produce a corrected file in one more shot.
// Concrete, reason-specific fixes for the repair prompt (2026-10-28). Generic
// "make it vivid" advice was ignored by Gemini; these name the exact change.
function repairFixes(reasons) {
  const text = reasons.join(' | ').toLowerCase();
  const blocks = [];
  if (text.includes('near-max brightness') || text.includes('blown out') || text.includes('solid white')) {
    blocks.push('FIX FOR WHITE-OUT: too many pixels are near-white. Lower every fill lightness to 35-60% (the house budget is 35-70%, so stay in its lower half here), cut glow-stroke alpha to 0.2-0.3, remove any globalCompositeOperation "lighter" fills, draw fewer and smaller overlapping shapes, and keep only a few tiny bright highlights. Most of the frame must be deep saturated colour on black.');
  }
  if (text.includes('pale') || text.includes('saturation')) {
    blocks.push('FIX FOR PALE COLOUR: the colours are too grey. Set every hsl() saturation to 80-100% and lightness to 40-65%. Do not use white, grey, or low-saturation colours except for tiny highlights.');
  }
  if (text.includes('near-black') || text.includes('lacks spatial structure') || text.includes('max diff 0.00') || text.includes('never develops') || text.includes('frozen')) {
    blocks.push('FIX FOR AN EMPTY OR FROZEN FRAME: the last attempt drew almost nothing (or the same static image every frame). Make sure the full composition is drawn on every advanceFrame() call at full visible size, that every shape is actually given a fill or stroke colour with non-zero alpha, that the palette arrays are populated before the first draw, and that the composition changes over time (see EVOLVE OVER THE HOUR). Do not hide the drawing behind a condition that is false at startup.');
  }
  if (text.includes('total_frames') || text.includes('total frames')) {
    blocks.push('FIX FOR TOTAL_FRAMES: the renderer reads window.TOTAL_FRAMES, which is currently undefined. Add the exact line window.TOTAL_FRAMES = Math.round(duration * fps); during startup, before window.READY is set to true.');
  }
  if (text.includes('cannot read properties of undefined') || text.includes('cannot read property')) {
    blocks.push('FIX FOR THE MISSING OBJECT: a property was read from undefined, which usually means a getElementById() returned null or a variable was used before it was assigned. Use the canvas id "c" or "canvas" that the file itself creates, and check that each DOM element you read exists before you touch it. Assign every variable a value before the first use.');
  }
  if (text.includes('math.fmod')) {
    blocks.push('FIX FOR Math.fmod: Math.fmod does not exist in JavaScript and throws "is not a function". Replace every Math.fmod(a, b) with the % operator (a % b), or with a - b * Math.floor(a / b) for a negative-safe remainder.');
  }
  if (text.includes('shadersource') || text.includes('webglshader') || text.includes('page errors') || text.includes('readyerror') || text.includes('is not defined') || text.includes('is not a function') || text.includes('runtime error') || text.includes('before initialization')) {
    blocks.push('FIX FOR THE RUNTIME ERROR: check every createShader, createProgram and createBuffer result for null and throw a clear Error if one is null. Declare every helper and variable above the first line that uses it, and call init() only at the very end of the file. Use only functions you define yourself in the file (a matrix or vector helper such as mat4.copy must be written out in the file, not assumed from a library).');
  }
  if (text.includes('too slow') || text.includes('ms/frame') || text.includes('render budget')) {
    blocks.push('FIX FOR SPEED: the engine is too slow for a one-hour render. Cut the work done per frame: draw at most about 150 shapes per frame, precompute all geometry once in the startup code, do not allocate new arrays or objects inside advanceFrame, and avoid shadowBlur and per-shape createRadialGradient. Fewer, larger, bolder shapes are better than many small ones.');
  }
  if (blocks.length === 0) return '';
  return '\n' + blocks.join('\n\n') + '\n';
}

export function buildRepairPrompt({ seed, date, themeHint, wantWebGL, previousHtml, reasons }) {
  let base = buildPrompt({ seed, date, themeHint, wantWebGL });
  // A WebGL attempt that failed is repaired as Canvas2D (index.js passes
  // wantWebGL false). The previous file is WebGL, though, and the model
  // tends to copy its structure, so the repair kept writing getContext('webgl')
  // (2026-11-26: both repair attempts did). Say so explicitly.
  if (wantWebGL === false && /getContext\(\s*['"]webgl/.test(previousHtml)) {
    base = base + `

HARD RULE FOR THIS REPAIR: the previous attempt used WebGL and crashed. Write the new engine with Canvas2D ONLY: do not call getContext('webgl') or getContext('webgl2'), do not write shaders, buffers or matrix code. Use getContext('2d') and draw with the Canvas2D API.`;
  }
  const trimmed = previousHtml.length > 18000
    ? previousHtml.slice(0, 9000) + '\n\n<!-- ...truncated... -->\n\n' + previousHtml.slice(-6000)
    : previousHtml;
  return base + `

=== REPAIR CONTEXT ===
Your previous attempt FAILED the quality gate for these reasons:
${reasons.map((r, i) => `  ${i + 1}. ${r}`).join('\n')}

Below is your previous attempt verbatim. Produce a new COMPLETE HTML file that fixes the listed problems while still satisfying every requirement above. Output only the corrected file.
${repairFixes(reasons)}

--- PREVIOUS ATTEMPT BEGIN ---
${trimmed}
--- PREVIOUS ATTEMPT END ---`;
}

export function buildPrompt({ seed, date, themeHint, wantWebGL }) {
  return `You are generating ONE self-contained HTML file: a generative-art "screensaver" engine.
It will be rendered HEADLESSLY, frame by frame, into a long ambient video. There is no human watching it run live.

Output ONLY the raw HTML document. Start with <!DOCTYPE html>. No markdown, no code fences, no commentary.

=== HARD CONTRACT (the renderer depends on these EXACTLY; breaking any one makes the file useless) ===
1. Exactly one <canvas> element. Set canvas.width/height from the "width"/"height" URL params. Do NOT use window.innerWidth/innerHeight or devicePixelRatio.
2. Read these URL query params (with sensible defaults): seed (int), palette (optional), width (int, def 1920), height (int, def 1080), fps (int, def 24), duration (seconds, def 3600), speed (float, def 1), density (float, def 1), cycleSec (float, optional).
3. Seeded PRNG: implement Mulberry32 seeded from "seed". ALL randomness MUST come from it. Do NOT call Math.random() anywhere. Same seed => byte-identical video.
4. Do NOT use requestAnimationFrame, setInterval, or setTimeout to drive animation. The animation clock is controlled externally.
5. Expose on window:
   - READY: boolean, set to true only after initialization is complete.
   - TOTAL_FRAMES: integer === Math.round(duration * fps). It MUST be assigned as a property of window, with the exact line window.TOTAL_FRAMES = Math.round(duration * fps); executed during startup BEFORE window.READY is set. A plain 'let TOTAL_FRAMES;' or a bare variable does NOT create window.TOTAL_FRAMES; the 2026-11-01 run had three attempts rejected for exactly this (invalid TOTAL_FRAMES: undefined).
   - currentFrame: integer, starts at 0.
   - advanceFrame(): advances the simulation by exactly dt = 1/fps seconds, draws exactly one frame to the canvas, and increments currentFrame by 1.
   - advanceFrames(n): calls advanceFrame() n times.
6. Time-based motion: all motion must be expressed per-second and multiplied by dt = 1/fps per frame, so playback looks identically paced at any fps.
7. Self-contained: pure JavaScript + Canvas2D (or WebGL). NO external resources, NO network/fetch, NO imports, NO fonts, NO images. JavaScript has no Math.fmod, so use the % operator for a remainder; a call to Math.fmod fails at runtime (2026-11-19 run: every attempt failed on it).
8. Visual rules: NO text/letters/numbers drawn on the canvas. Use default 'source-over' compositing for fills; at most one 'lighter' pass per shape, and see the NUMERIC BUDGET below (2026-11-09 and 2026-11-10 both skipped after every attempt blew out to white when this line asked for additive blending everywhere). Slow, hypnotic, smoothly looping/evolving motion suitable as an ambient background. Black background.

=== VISUAL RICHNESS (REQUIRED — this is what makes it watchable) ===
- VIVID, FULL AND GLAMOROUS is the top priority. Colors must read as punchy, saturated and luminous (HSL saturation roughly 70-100%), never pale, muddy, or pastel-washed. Fill the frame: compose edge to edge with rich, layered detail instead of a sparse set of isolated objects on black. Keep shapes bold and legible at a glance: lead with a few big clear structures, then layer richer secondary detail around them so the frame feels full and luxurious rather than empty. A viewer should still be able to tell what's on screen instantly.
- NUMERIC BUDGET, checked automatically and rejected if broken (2026-10-28: three real attempts failed here): (a) every fill and stroke colour uses HSL lightness between 35% and 70%, and saturation between 75% and 100%; (b) per-shape alpha for glow strokes is at most 0.25, and the bright core stroke alpha is at most 0.9; (c) at most about 12 overlapping shapes may share one small area, and draw up to about 150 shapes per frame in total, each one cheap to draw; (d) do not use globalCompositeOperation 'lighter' for more than one pass per shape; use the default 'source-over' for fills; (e) the background is pure black and the canvas is cleared every frame. Pale, washed-out colour (average saturation under 25%) and blown-out white (more than 12% of pixels near-white) both fail. Design for deep saturated colour on black, with white only on a few tiny highlights.
- The frame must look DENSE and LAYERED at any moment past the first few seconds, but density must not come at the cost of clarity — layer a few clearly-readable big shapes/structures, not hundreds of tiny indistinct ones.
- Use a coherent multi-color PALETTE derived from the seed (3–6 related hues spread at least 40-60 degrees apart in hue so they read as genuinely different colors, not shades of one hue), not a single hue. Richer palettes are welcome: jewel tones, and luminous gradients where a hue shifts smoothly across a shape or across the frame, with a warm accent set against a cool field, so the frame reads as jewel-bright rather than a flat rainbow. Modulate hue/saturation/brightness over time so colors gently shift across the cycle.
- Vary scale: include both small fine detail AND large-scale structure in the same frame so there's foreground and background. Avoid a single dominant blob.
- Bloom but don't blow out AND don't wash out dim: the brightest regions (where many strokes overlap, e.g. a shared center) may reach near-white only as tiny spots covering well under 5% of the frame, but most of the canvas should read as deep, SATURATED color against black — not white haze, and not pale/dim either. If the whole image goes solid white OR everything looks grey/washed-out, the run is wasted. If your engine ACCUMULATES light across frames (fades instead of clearing each frame), be extra careful: many overlapping semi-transparent strokes of DIFFERENT hues will sum toward white over time even if each one alone looks fine — keep per-stroke alpha low-to-moderate (~0.10-0.15).
- MANDATORY HARD RESET, no exceptions: this video runs for a FULL HOUR (86,400 frames), not a quick preview. If your engine accumulates light across frames (anything other than a full opaque clear every frame), it MUST fully clear or fade to solid black at least once every cycleSec seconds (or once every ~90 seconds if you don't use the cycleSec param) — a real full-opacity fillRect (alpha 1.0) or equivalent, not just a slow partial fade. A slow partial fade alone is NOT sufficient: even a "fine-looking" per-frame fade can still accumulate net brightness for thousands of consecutive frames and wash out to solid white well before the hour is up if there is no guaranteed full reset. This is a common, easy-to-miss bug: an engine that looks perfect in a 30-second mental preview can still slowly rise in brightness for the ENTIRE render with no reset and end up solid white by the middle of the hour. Structure your code so a reset is unconditionally guaranteed on a frame-count timer, not something that merely tends to happen.
- PREFERRED TECHNIQUE, avoid whiteout at the source: the safest and house-favorite approach is to fully clear the canvas to black every single frame and redraw the whole scene fresh, the same way the curated geometric and grid engines work — glow/bloom can still be faked within a single frame by drawing each shape twice (a bright thin core stroke plus a soft wide low-alpha stroke), which reads as luminous without ever accumulating anything across frames, so there is no whiteout risk at all. Only use frame-to-frame light accumulation (fading instead of clearing) if trails are essential to the concept, and if you do: never let any single element sit at nearly the same screen position for more than a couple of seconds — keep every point, particle, or stroke actively moving to a fresh position each frame instead of repeatedly stamping light onto the same pixels, on top of (not instead of) the mandatory hard reset above.
- LOCAL blowout within a single frame is a real, different failure mode from the cross-frame accumulation bug above -- it can happen even on a perfectly-clearing engine with no reset problem at all. If several additively-blended shapes (or a shape's own fill plus a stroke of the same or a similar bright color) overlap densely in the same small screen region, that region can clip to solid white in a SINGLE frame, while the rest of the canvas (with sparser coverage) still looks fine and keeps the frame-wide average brightness looking moderate. A real engine did exactly this: isometric cubes whose faces (and a stroke matching each face's own fill colour, doubling the contribution at their shared area) were dense enough to blow individual cube shapes out to solid white from the very first frame, while empty background between the sparse cubes kept the average brightness looking acceptable. Avoid stacking more than 2 overlapping additive layers of similar brightness at the same spot: don't stroke a shape with the same colour as its own fill under additive blending (pick a distinctly dimmer or complementary stroke colour, or skip the stroke), and keep the DENSITY of nearby overlapping shapes moderate rather than letting many of them cluster in the same small region.
- Loopability: the motion should feel like it could play forever without becoming monotonous.
- LIVELY PACE, not glacial: motion must be clearly visible within a few seconds of watching, not something a viewer has to stare at for 20-30+ seconds to notice. Concretely: any rotation should complete a full revolution in roughly 4-15 seconds (rad/s roughly 0.4-1.5), not 30-100+ seconds; any oscillating/pulsing parameter should complete a cycle in a similar few-second range. NEVER draw a motion-rate parameter from a range that includes ~0 or is very small (for example rand(-0.3, 0.3) rad/s) — that lets an individual element sit nearly still for the whole video, which reads as boring AND (on an accumulating engine) can cause localized whiteout. Always give motion parameters a guaranteed minimum magnitude with a random sign instead of a symmetric range around zero: pick a random sign, then add a random magnitude drawn from a range with a nonzero floor (something like 0.4 to 1.5). The goal is hypnotic and dynamic, not slow and static — err toward faster/livelier rather than slower/subtler.

=== UNIT-LEVEL DYNAMICS (HARD — measured and rejected if the pattern only moves as one rigid block) ===
The channel's owner defines "dynamic" precisely: the BASIC UNITS of the pattern (the tiles, cells, bands, rings, solids, segments, whatever the pattern is built from) must visibly move RELATIVE TO EACH OTHER every second — pulsing, swaying, orbiting, breathing, counter-rotating, morphing — not merely the whole arrangement spinning or scrolling as one rigid piece. An automated check fits one rigid rotation/translation of the whole frame between two frames a quarter second apart; if that single transform explains most of the change, the engine is rejected as lifeless. Concretely, add at least two of these, big enough to be obvious at a glance (10-35 percent of a unit's size, cycle periods of 3-8 seconds, every rate with a guaranteed minimum magnitude and random sign):
- Travelling waves across units keyed to position: phase equals wave-vector dot position minus omega times time, plus a little per-unit jitter, modulating each unit's scale about its own centre, its offset along a radial or tangential direction, or its own rotation. Because unit phases are spread evenly, total lit coverage stays constant at every instant, which keeps the brightness-trend rule below happy.
- Per-unit spin: each unit rotates about its own centroid at its own rate.
- Counter-rotation: concentric rings, tiers or layers rotating at clearly different rates and directions.
- Continuous morphing of the generating parameters (seed points drifting, curve parameters oscillating within a band, branch angles swaying with depth), recomputing geometry every frame when it is cheap enough for the performance budget below.
Whole-pattern rotation is welcome on top of this, never instead of it.

=== EVOLVE OVER THE HOUR (HARD — measured and rejected if the composition is frozen) ===
Movement is not the same thing as change, and this video runs for a FULL HOUR. An engine that builds one arrangement at startup and then only spins, scrolls, or orbits it forever passes every motion check while showing the viewer effectively the same picture from minute 2 to minute 60. That is the single most common way an otherwise good engine becomes boring, and it is now automatically detected: the validator measures your composition with a ROTATION-INVARIANT descriptor at several points across the timeline, so a rigidly-spinning fixed layout scores near zero and is REJECTED no matter how fast it spins.
What is required: the ARRANGEMENT ITSELF must keep developing — over tens of seconds and minutes, new structure should appear, existing structure should reorganise, and the frame a viewer sees at minute 30 should be recognisably a different composition from the one at minute 1 (same style and palette family, different arrangement).
The catch, and how to satisfy BOTH this and the brightness rules above: the easy way to make things change is to re-randomise the scene every cycle, but anything that changes how MUCH of the frame is covered/overlapping between cycles creates a real frame-average brightness swing, which the whiteout trend check will reject. So make the composition evolve in ways that hold total coverage roughly CONSTANT. Reliable techniques, any of which is enough:
1. Constant-count morphing. Fix the NUMBER and SIZE of elements once, then continuously move/reshape them — interpolate every element toward fresh target positions/parameters, reach them, pick new targets, repeat. Element count and size never change, so coverage cannot drift, but the layout is never the same twice.
2. Rank-select a fixed fraction. Compute some scalar field or score per candidate element every frame, then draw exactly the top N (or lowest N) of them. The number drawn is fixed by construction, so the underlying field can morph completely freely — including changing shape entirely — with zero coverage change. This is the most robust option when the underlying pattern is generated from a formula.
3. Cross-fade between two fixed configurations. Build configuration A and configuration B once at startup with the SAME element count and sizes, then continuously blend every element's position/shape from A toward B and back (or on to a fresh C). Every intermediate state has identical coverage.
4. Travel through a larger field. Generate a field substantially bigger than the visible frame and pan/drift the viewpoint slowly across it, so genuinely new material enters the frame continuously. Keep the field statistically uniform so the amount visible stays constant, and prefer panning over zooming (zooming changes how much is on screen).
5. Continuous element turnover at fixed population. Retire one element and introduce a new one somewhere else at the same time, keeping the live count pinned.
Do NOT attempt to satisfy this by re-rolling the whole scene on a timer, by fading the palette (hue changes brightness even at fixed saturation, which the trend check reads as drift), or by simply spinning faster.

=== PERFORMANCE BUDGET (HARD — the engine WILL be rejected if too slow) ===
- Each advanceFrame() call must complete in well under 100ms at 1920x1080 on software-rendered headless Chromium (no GPU). A 1-hour video is 86,400 frames; the renderer has only ~3 hours of CI budget.
- AVOID per-frame operations that scan every pixel: NO getImageData/putImageData, NO full-canvas CanvasFilter passes (ctx.filter='blur(...)' over the whole canvas), NO per-pixel for-loops, NO offscreen full-canvas compositing per frame.
- Prefer cheap vector drawing: a few hundred strokes/fills per frame, additive blending for the bloom feel, accumulating onto the canvas across frames (don't clear it every frame — use a subtle dark-alpha rect fade like 'rgba(0,0,0,0.02)' for trails).
- If you use particles, cap at a few thousand TOTAL and update/draw them in a single pass with simple math (sin/cos, vector add). NOT a flock with O(n^2) interactions per frame.
- WebGL is allowed if it's faster, but software rendering means most simple Canvas2D approaches will be faster than overengineered WebGL.

=== 3D / WEBGL ===
${wantWebGL ? `FOR TODAY SPECIFICALLY, YOU MUST BUILD A GENUINE LIT 3D WEBGL ENGINE, not a flat Canvas2D scene. Raw WebGL for genuine lit 3D geometry is fully supported by this renderer: real per-pixel lighting and a depth buffer read as a meaningfully different, more three-dimensional look than Canvas2D, which is required today for day-to-day variety. You must write raw WebGL yourself (creating your own shaders, program, buffers, and a small hand-written 4x4 matrix helper) since no external 3D library can be loaded -- no network access is allowed, so nothing like three.js is available.` : 'FOR TODAY SPECIFICALLY, use Canvas2D (not WebGL) -- see the creative direction below for what to build instead.'}
If you do use WebGL, three renderer-specific requirements are CRITICAL:
1. Create the context requesting preserveDrawingBuffer as true. Without this the headless capture pipeline reads back an already-cleared blank buffer and the whole video will be black.
2. Headless software WebGL in this environment has been observed to occasionally fire a spurious context-lost event within the first fraction of a second after the context is created, even for completely correct code -- roughly half the time, and never observed to recur later once past the first couple of frames. Handle this at startup, before setting window.READY to true: listen for the context-lost event and call preventDefault on it (required for the context to become restorable), listen for the context-restored event and re-create every GL resource from scratch when it fires, and wait a short delay (a few hundred milliseconds is enough) after creating the context before declaring READY, so a possible early loss has time to fire and be recovered rather than silently rendering on a dead context.
3. Clear both the color buffer and the depth buffer to opaque black at the start of every single frame, and enable depth testing for correct occlusion between shapes. This clear is a hardware buffer reset, not a compositing fade, so it is structurally immune to the whiteout/accumulation problem described above -- always prefer it over any fade-based approach for a 3D engine.
4. HARD RULE, ORDER OF DECLARATIONS (this has failed in real runs, most recently on 2026-10-27 with "ReferenceError: Cannot access 'mat4' before initialization"). JavaScript const and let names exist from the top of the script but hold no value until their declaration line runs. So every helper, including the 4x4 matrix helper, every shader source string, and every buffer, program and array variable, must be declared with its full definition ABOVE the first line that calls it. Required layout, top to bottom: (a) canvas and context setup; (b) all helper functions and constants, including mat4; (c) shader source strings; (d) functions that build GL resources (initGL, buildGeometry); (e) the render loop function; (f) window.advanceFrame and window.advanceFrames; (g) a single init call as the very last statement, which then sets window.READY. Never call a function from above a declaration it depends on. Before you output the file, check every name you use: find its declaration line and confirm that line comes before the first use.
5. SHADER AND PROGRAM CREATION MUST BE CHECKED (2026-10-28: a run failed on "parameter 1 is not of type WebGLShader"). Every gl.createShader(), gl.createProgram() and gl.createBuffer() result must be checked for null before it is used. If a result is null, throw new Error with a clear message instead of continuing. Never pass a variable to gl.shaderSource, gl.compileShader, gl.attachShader or gl.linkProgram unless it was just created by the matching create call in the same function. Check gl.getShaderParameter(shader, gl.COMPILE_STATUS) and gl.getProgramParameter(program, gl.LINK_STATUS) after compiling and linking, and throw with gl.getShaderInfoLog or gl.getProgramInfoLog if either fails.
One more thing worth knowing: a real per-pixel lighting model naturally makes the same scene look brighter or dimmer depending on which faces point toward the camera and light, and how much objects overlap and occlude each other. If you randomise things like orbit radius, object scale, or object count every time the scene resets, that alone can swing the average frame brightness enough to look like a fake trend to the automated brightness check, even though nothing is actually accumulating. Keep values that affect how much of the frame is covered (object scale, orbit radius, camera distance) fixed or only mildly varied instead; randomise rotation rates, orbit speed, phase offsets, and colors -- those add plenty of variety without swinging overall coverage. Keep total geometry modest (well under a thousand triangles) for the performance budget above.

=== CREATIVE DIRECTION FOR TODAY (${date}) ===
Seed: ${seed}. ${themeHint}
HOUSE STYLE: the default is a look built from crisp, luminous geometry — polygons, lattices, tessellations, rings, and radial or mirror symmetry — with glowing edges on black. Organic and fluid forms are ALSO welcome when the theme calls for them (flowing lines, soft luminous light fields, liquid-like or nebula-like shapes), provided they keep vivid colour, clear form, and the performance and whiteout rules above. Structure-plus-flow hybrids are the most glamorous. Above all: VIVID, FULL AND GLAMOROUS, always — saturated colors, bold legible shapes. This is a standing channel requirement, not optional flavor.
GLOW IS MANDATORY, NOT OPTIONAL FLOURISH: research into what makes ambient/screensaver pattern videos actually watched (the channels with the largest audiences in this exact genre) found soft bloom/glow is the single biggest visual difference between a flat "programmer art" render and a premium one — more than subject matter. Every bright shape/line in this engine MUST read as glowing, not flat-filled. The reliable, zero-risk way to do it in Canvas2D: draw every bright element TWICE in the same frame — once with a wide, low-alpha, blurred-looking stroke (either a real 'ctx.shadowBlur'/'ctx.shadowColor' glow, or several progressively-larger, progressively-more-transparent copies of the same stroke) UNDERNEATH, then a thin, near-full-opacity core stroke on top. Make the underlay generous: about 4 to 6 times the core width, with alpha up to 0.35, so the light spills visibly onto the black around each shape. This costs nothing across frames (no accumulation, so it cannot cause the whiteout failure mode described above) and reads as genuinely luminous instead of a flat vector line. Do this for every significant shape, not just a decorative highlight or two.
Make it genuinely distinct from a generic particle demo. Derive STRUCTURE, COLOR PALETTE, COUNTS, and MOTION RATES from the seeded PRNG so the seed produces real variety — two different seeds should look noticeably different, not just recolored.

PATTERN NAME (required): inside the <head>, add this exact tag with the name filled in: <meta name="pattern-name" content="NAME">. NAME is 2 to 4 Title Case words that name what the VISIBLE pattern is (its basic shapes and motion), for example "Spiked Hexagon Lattice" or "Rotating Lattice Rings". Do not use generic words like Geometric, Motion, Art, Abstract, Pattern, or Screensaver on their own, and do not name the photo or the theme.

Remember: output the complete HTML file only, beginning with <!DOCTYPE html>.`;
}

// Strip accidental markdown fences / leading prose; keep from <!DOCTYPE or <html.
function extractHtml(text) {
  let t = text.trim();
  const fence = t.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const lower = t.toLowerCase();
  const i = lower.indexOf('<!doctype');
  const j = i === -1 ? lower.indexOf('<html') : i;
  if (j > 0) t = t.slice(j);
  return t.trim();
}

// Retry transient errors (503 service unavailable, 500 internal, 429 rate
// limit, and network failures) with exponential backoff. 429s on the free
// tier are usually short bursts; 503 "high demand" recovers in seconds.
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Gemini 503 "high demand" outages last minutes, not seconds: the 2026-10-26
// run gave up after ~8s and fell back to a curated engine. Six attempts with
// waits of 2s, 6s, 18s, 54s, 120s (~3.5 min total) ride out a typical outage.
const backoffMs = (attempt) => Math.min(2000 * 3 ** (attempt - 1), 120000);

// Today's photograph, sent to Gemini as an inline image part so the model
// derives the engine's shapes from the picture itself (not only from its
// title/description text). Non-fatal: any failure returns null and the
// request goes out text-only, exactly as before this change.
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export async function fetchImagePart(imageUrl) {
  if (!imageUrl) return null;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let res;
    try { res = await fetch(imageUrl, { signal: ctl.signal }); } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^image\/(jpeg|png|webp)$/.test(mimeType)) throw new Error(`unsupported type "${mimeType}"`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > IMAGE_MAX_BYTES) throw new Error(`image is ${buf.length} bytes (limit ${IMAGE_MAX_BYTES})`);
    console.log(`[generate] attaching today's photo to the prompt (${mimeType}, ${buf.length} bytes)`);
    return { inlineData: { mimeType, data: buf.toString('base64') } };
  } catch (e) {
    console.warn(`[generate] photo not attached (${e.message}); prompt is text-only`);
    return null;
  }
}

async function callGemini({ apiKey, model, prompt, imagePart = null, maxAttempts = 6 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ role: 'user', parts: imagePart ? [imagePart, { text: prompt }] : [{ text: prompt }] }],
    generationConfig: {
      temperature: 1.0,
      topP: 0.95,
      // 2.5-series engine HTML can run 8-15K tokens; raise the budget so we
      // don't truncate. Free-tier per-request caps are well above this.
      maxOutputTokens: 32768,
      // Gemini 2.5 models burn output tokens on internal "thinking" by
      // default, which often consumed enough budget to truncate the HTML.
      // Disable thinking so the full budget goes to actual generation.
      // (Harmlessly ignored by models that don't support thinking.)
      thinkingConfig: { thinkingBudget: 0 },
    },
  };

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // Network failure — retry.
      lastErr = new Error(`Gemini fetch failed: ${e.message}`);
      if (attempt < maxAttempts) {
        const wait = backoffMs(attempt);
        console.warn(`[generate] attempt ${attempt} network error; retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      throw lastErr;
    }

    if (RETRY_STATUSES.has(res.status) && attempt < maxAttempts) {
      const wait = backoffMs(attempt);
      console.warn(`[generate] attempt ${attempt} got ${res.status}; retrying in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini API ${res.status} ${res.statusText}: ${errText.slice(0, 500)}`);
    }

    const data = await res.json();
    const cand = data.candidates && data.candidates[0];
    if (!cand) {
      throw new Error(`Gemini returned no candidates: ${JSON.stringify(data).slice(0, 500)}`);
    }
    if (cand.finishReason && cand.finishReason !== 'STOP') {
      console.warn(`[generate] Gemini finishReason=${cand.finishReason} (output may be incomplete)`);
    }
    const parts = (cand.content && cand.content.parts) || [];
    const text = parts.map((p) => p.text || '').join('');
    if (!text.trim()) {
      // Empty output (often finishReason=RECITATION, a content filter that
      // blocks a response). Sampling is random, so a fresh request can
      // succeed: retry instead of ending the whole call (2026-11-11: one
      // empty response after five 503s skipped the day).
      lastErr = new Error(`Gemini returned empty text (finishReason=${cand.finishReason || 'unknown'}).`);
      if (attempt < maxAttempts) {
        const wait = backoffMs(attempt);
        console.warn(`[generate] attempt ${attempt} returned empty text; retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      throw lastErr;
    }
    return text;
  }
  throw lastErr;
}

// Generate today's engine. Returns { path, model, themeHint } or throws.
export async function generateEngine(opts = {}) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set.');

  const model = opts.model || process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  const date = opts.date || todayUTC();
  const seed = opts.seed ?? date.replace(/-/g, '');
  const outDir = opts.outDir || path.join(repoRoot, 'engines', 'auto');
  // Theme is a pure function of imageInfo/seed (see imageThemeHint()
  // above) -- a repair call passing the same imageInfo (src/index.js's
  // chooseEngine() always does) naturally gets the identical creative
  // direction back, with no stateful cursor to accidentally advance twice
  // on a repair.
  const imagePart = await fetchImagePart(opts.imageInfo && opts.imageInfo.imageUrl);
  let theme = imageThemeHint(opts.imageInfo);
  // Recent published designs (state/engine-archive, see src/archive.js): the
  // model is told not to rebuild any of them, since a near-copy of an earlier
  // day's engine has shipped before (2026-09 orbiting-circle design).
  const recent = await recentDesignNames({ repoRoot, n: 12 });
  if (recent.length > 0) {
    theme = {
      ...theme,
      text: `${theme.text} Do NOT reuse the basic construction of any of these recently published designs, even with different colours: ${recent.join('; ')}. Choose a visibly different structure, composition and motion.`,
    };
  }
  if (imagePart) {
    theme = {
      ...theme,
      text: `${theme.text} The attached image is today's photograph. Derive this engine's basic shapes, layout and rhythm from what you actually see in it (its dominant forms, its light and dark regions, its symmetry and repetition), translated into abstract geometry drawn on canvas. The photograph itself must not be depicted literally.`,
    };
  }
  // Dimension is also normally a pure function of seed (wantWebGL3D), but
  // chooseEngine() (src/index.js) can override it to false on a repair
  // call specifically -- see the 2026-09-01 fix below for why.
  const wantWebGL = opts.wantWebGL !== undefined ? opts.wantWebGL : wantWebGL3D(seed);

  const prompt = opts.repair
    ? buildRepairPrompt({
      seed, date, themeHint: theme.text, wantWebGL, previousHtml: opts.repair.previousHtml, reasons: opts.repair.reasons,
    })
    : buildPrompt({ seed, date, themeHint: theme.text, wantWebGL });
  console.log(`[generate] model=${model} date=${date} theme="${theme.label}" dimension=${wantWebGL ? '3D' : '2D'}${opts.repair ? ' (repair)' : ''}`);

  const raw = await callGemini({ apiKey, model, prompt, imagePart });
  const html = extractHtml(raw);
  console.log(`[generate] response: ${raw.length} chars -> HTML ${html.length} chars`);

  await mkdir(outDir, { recursive: true });

  if (!/<canvas/i.test(html) || !/advanceFrame/.test(html)) {
    // Save the raw output so we can see what Gemini actually produced (most
    // common cause: MAX_TOKENS truncation before the script block closes).
    const debugPath = path.join(outDir, `${date}.raw.txt`);
    await writeFile(debugPath, raw, 'utf8');
    throw new Error(`Generated HTML is missing required <canvas> or advanceFrame — rejecting before write. Raw saved to ${debugPath}`);
  }

  const outPath = path.join(outDir, `${date}.html`);
  await writeFile(outPath, html, 'utf8');
  console.log(`[generate] wrote ${outPath} (${html.length} bytes)`);

  return {
    path: outPath, model, themeHint: theme.label, wantWebGL, date, seed: String(seed),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  generateEngine()
    .then((r) => console.log('[generate] ok:', JSON.stringify(r)))
    .catch((e) => { console.error('[generate] FAILED:', e.message); process.exit(1); });
}
