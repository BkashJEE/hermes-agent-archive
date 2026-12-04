#!/usr/bin/env node
/* Validate every data file: parseable JSON, unique ids, known sources, real dates. */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MODEL, RANKING_VERSION, validAssessment } from '../assets/js/ranking.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = async f => JSON.parse(await readFile(join(ROOT, 'data', f), 'utf8'));

const cfg = await read('index.json');
const okSources = new Set(cfg.sources.map(s => s.id).concat('community'));
const ids = new Set();
const pendingUses = [];            // checked after every shelf is read: a use may point across shelves
let titles = new Map();
const shelfTitles = new Map();     // section.file -> Map(lowercased title -> id), for overlay question uniqueness
const shelfOf = new Map();         // entry id -> section.file
const errors = [];
let total = 0;

for (const section of cfg.sections) {
  // A computed section (the dashboard) has no data file and nothing to validate.
  if (!section.file) { console.log(`  · ${section.id.padEnd(16)} computed, no data file`); continue; }
  titles = new Map();   // titles must be unique within a shelf, not across them
  const { items } = await read(section.file);
  for (const it of items) {
    total++;
    if (it.id) shelfOf.set(it.id, section.file);
    const where = `${section.file} → ${it.id || '(no id)'}`;
    if (!it.id)                       errors.push(`${where}: missing id`);
    else if (ids.has(it.id))          errors.push(`${where}: duplicate id`);
    else ids.add(it.id);
    if (!it.title)                    errors.push(`${where}: missing title`);
    else {
      // Two entries about the same subject with different ids read as a bug to a
      // visitor even though every id is unique. The importer once shelved both a
      // reference row and its documented section for 46 commands.
      const t = it.title.trim().toLowerCase();
      if (titles.has(t)) errors.push(`${where}: duplicate title "${it.title}" (also ${titles.get(t)})`);
      else titles.set(t, it.id);
    }
    if (!it.summary)                  errors.push(`${where}: missing summary`);
    if (!okSources.has(it.source))    errors.push(`${where}: unknown source "${it.source}"`);
    if (it.date && Number.isNaN(Date.parse(it.date))) errors.push(`${where}: bad date "${it.date}"`);
    if (it.url && !/^https?:\/\//.test(it.url))       errors.push(`${where}: bad url "${it.url}"`);

    /* The archive's promise is that every entry links to its source and credits whoever
       made it. Both halves are checkable here, where a contributor sees the failure
       before opening a pull request rather than after review.

       A GitHub entry stores `repo` instead of `url`; either is a source link. Official
       documentation is exempt from the credit rule on purpose — the source label already
       says where it came from, and attaching a person's name to it would be worse than
       leaving it off. `credit` carries a stated provenance for a figure the author
       supplied themselves. */
    if (!it.url && !it.repo)          errors.push(`${where}: no source link (needs url or repo)`);
    /* A credit is rendered with .trim(). An array here took the Dashboard down in
       production while every shelf page looked fine. */
    if (it.author !== undefined && typeof it.author !== 'string')
      errors.push(`${where}: author must be a string, got ${Array.isArray(it.author) ? 'an array' : typeof it.author}`);
    /* A story's `uses` are ids of entries it names. A dangling one renders as a dead chip. */
    if (it.uses !== undefined) {
      if (!Array.isArray(it.uses) || it.uses.some(u => typeof u !== 'string')) errors.push(`${where}: uses must be an array of ids`);
      else for (const u of it.uses) pendingUses.push([where, u]);
    }
    if (it.source !== 'docs' && !it.author && !it.credit)
      errors.push(`${where}: no author — name whoever made it, or use "credit" to state the provenance`);
  }
  shelfTitles.set(section.file, titles);
  console.log(`  ✓ ${section.file.padEnd(16)} ${items.length} items`);
}

for (const [where, u] of pendingUses) if (!ids.has(u)) errors.push(`${where}: uses "${u}", which is not an entry`);


/* Answer-first overlay (data/answer-first.json). Optional: no file, or no row for an id, is fine. */
try {
  const overlay = await read('answer-first.json');
  const str = (where, k, v) => { if (v !== undefined && typeof v !== 'string') errors.push(`answer-first.json → ${where}: ${k} must be a string`); };
  const refs = text => [...String(text || '').matchAll(/\]\(\/entry\/([^)\s]+)\)/g)].map(m => m[1]);
  const questions = new Map();   // shelf + lowercased question -> id
  for (const [id, o] of Object.entries(overlay)) {
    if (id.startsWith('_')) continue;           // documentation keys
    const where = id;
    if (!ids.has(id)) { errors.push(`answer-first.json → ${where}: not a known entry id`); continue; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) { errors.push(`answer-first.json → ${where}: must be an object`); continue; }
    for (const k of ['question', 'answer', 'description', 'snippet', 'canonicalId', 'detail']) str(where, k, o[k]);
    if (typeof o.question === 'string') {
      if (/hermes agent archive/i.test(o.question)) errors.push(`answer-first.json → ${where}: question must not include the site name (the builder appends it)`);
      const shelf = shelfOf.get(id), q = o.question.trim().toLowerCase();
      const clash = [...shelfTitles.get(shelf)].find(([t, other]) => t === q && other !== id);
      if (clash) errors.push(`answer-first.json → ${where}: question duplicates the title of ${clash[1]} on the same shelf`);
      const key = `${shelf}\u0000${q}`;
      if (questions.has(key)) errors.push(`answer-first.json → ${where}: question duplicates the one on ${questions.get(key)}`);
      else questions.set(key, id);
    }
    if (typeof o.description === 'string' && (o.description.length < 140 || o.description.length > 155))
      errors.push(`answer-first.json → ${where}: description is ${o.description.length} characters, must be 140-155`);
    if (typeof o.canonicalId === 'string' && !ids.has(o.canonicalId)) errors.push(`answer-first.json → ${where}: canonicalId "${o.canonicalId}" is not an entry`);
    if (typeof o.canonicalId === 'string' && o.canonicalId === id) errors.push(`answer-first.json → ${where}: canonicalId points at itself`);
    if (o.whenItFails !== undefined) {
      const f = o.whenItFails;
      if (!(typeof f === 'string' || (Array.isArray(f) && f.every(x => typeof x === 'string')))) errors.push(`answer-first.json → ${where}: whenItFails must be a string or an array of strings`);
    }
    if (o.faq !== undefined) {
      if (!Array.isArray(o.faq)) errors.push(`answer-first.json → ${where}: faq must be an array`);
      else o.faq.forEach((f, n) => {
        if (!f || typeof f.q !== 'string' || !f.q.trim() || typeof f.a !== 'string' || !f.a.trim()) errors.push(`answer-first.json → ${where}: faq[${n}] needs non-empty q and a`);
      });
    }
    const texts = [o.answer, o.detail, ...(Array.isArray(o.whenItFails) ? o.whenItFails : [o.whenItFails]), ...(Array.isArray(o.faq) ? o.faq.flatMap(f => [f?.q, f?.a]) : [])];
    for (const r of texts.flatMap(refs)) if (!ids.has(r)) errors.push(`answer-first.json → ${where}: links to /entry/${r}, which is not an entry`);
  }
} catch (error) {
  if (error.code !== 'ENOENT') errors.push(`answer-first.json: ${error.message}`);
}

await read('live.json');
try {
  const rankings = await read('rankings.json');
  if (rankings.version !== RANKING_VERSION || rankings.model !== MODEL || !rankings.results || typeof rankings.results !== 'object')
    errors.push('rankings.json: unsupported or malformed classification file');
  else for (const [id, result] of Object.entries(rankings.results))
    if (!validAssessment(result)) errors.push(`rankings.json → ${id}: invalid classification`);
} catch (error) {
  if (error.code !== 'ENOENT') errors.push(`rankings.json: ${error.message}`);
}
console.log(`\n${total} items across ${cfg.sections.length} sections.`);
if (errors.length) { console.error(`\n${errors.length} problem(s):`); for (const e of errors) console.error('  · ' + e); process.exit(1); }
console.log('All data files valid.');
