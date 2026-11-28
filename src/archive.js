// Archive of every Gemini-generated engine that was actually published, so
// the pipeline can remember designs that are NOT in engines/manual/.
//
// Why: a 2026-09 engine that repeated today's design (same orbiting-circle
// layout, different colours) cannot be caught by the novelty gate, which only
// compares against files in engines/manual/ and ignores colour. Keeping every
// published engine here lets the gate compare against all of them, and lets
// the next Gemini prompt be told which recent designs to avoid.
//
// Files live in state/engine-archive/<date>.html and are committed by the
// daily workflow's "git add state/" step. Fingerprint vectors go into
// state/engine-fingerprints.json under the key "archive/<date>", which the
// novelty gate already reads.

import path from 'node:path';
import { readFile, writeFile, copyFile, mkdir, readdir } from 'node:fs/promises';

export const ARCHIVE_SUBDIR = path.join('state', 'engine-archive');

export function archiveDir(repoRoot) {
  return path.join(repoRoot, ARCHIVE_SUBDIR);
}

function fingerprintPath(repoRoot) {
  return path.join(repoRoot, 'state', 'engine-fingerprints.json');
}

// Copy a published engine into the archive. `vector` is the fingerprint the
// novelty gate already computed for it (optional: if the gate could not run,
// the file is still archived for the prompt's "avoid these designs" list).
export async function archiveEngine({ repoRoot, enginePath, date, vector = null }) {
  const dir = archiveDir(repoRoot);
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${date}.html`);
  await copyFile(enginePath, dest);
  if (vector) {
    const fpPath = fingerprintPath(repoRoot);
    try {
      const cache = JSON.parse(await readFile(fpPath, 'utf8'));
      cache.vectors = cache.vectors || {};
      cache.vectors[`archive/${date}`] = vector;
      await writeFile(fpPath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    } catch (e) {
      console.warn(`[archive] could not add fingerprint for ${date}: ${e.message}`);
    }
  }
  return dest;
}

// Pattern names (Gemini's <meta name="pattern-name">) of the most recent
// archived engines, newest first, excluding `excludeDate` (today's file, if it
// is already there on a repair run). Never throws: returns [] on any problem.
export async function recentDesignNames({ repoRoot, n = 12, excludeDate = null } = {}) {
  try {
    const files = (await readdir(archiveDir(repoRoot)))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.html$/.test(f))
      .filter((f) => !excludeDate || f !== `${excludeDate}.html`)
      .sort()
      .reverse()
      .slice(0, n);
    const names = [];
    for (const f of files) {
      const html = await readFile(path.join(archiveDir(repoRoot), f), 'utf8');
      const m = html.match(/<meta\s+name="pattern-name"\s+content="([^"]{1,80})"/i);
      if (m) names.push(m[1]);
    }
    return names;
  } catch {
    return [];
  }
}
