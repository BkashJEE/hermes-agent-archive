#!/usr/bin/env node
/**
 * Import the community user stories published by Nous Research.
 *
 *   https://hermes-agent.nousresearch.com/docs/user-stories
 *
 * Every tile on that page is a real post — X, Reddit, Hacker News, GitHub, YouTube,
 * blogs, podcasts, Discord — quoted and attributed by Nous, linking to the original.
 * This parses the server-rendered page and writes them into data/use-cases.json.
 *
 * Nothing is paraphrased or embellished: the headline, the quote, the author and the
 * link are taken as published. If the page's markup changes, this fails loudly rather
 * than importing half a shelf.
 *
 *   node scripts/import-hermes-stories.mjs
 */

import './env.mjs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const URL_SRC = 'https://hermes-agent.nousresearch.com/docs/user-stories';

/* The page's own source labels -> this archive's source ids. */
const SOURCE = {
  'X · Twitter': 'x', 'Hacker News': 'hn', 'Reddit': 'reddit', 'GitHub': 'github',
  'GitHub Gist': 'github', 'YouTube': 'youtube', 'Blog': 'blog', 'Podcast': 'podcast',
  'LinkedIn': 'linkedin', 'Product Hunt': 'producthunt', 'Discord': 'discord'
};

const decode = s => s
  .replace(/<!--\s*-->/g, '')
  .replace(/<[^>]+>/g, '')
  .replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/\s+/g, ' ')
  .trim();

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

const res = await fetch(URL_SRC, { headers: { 'user-agent': 'hermes-agent-archive/1.0' }, signal: AbortSignal.timeout(30000) });
if (!res.ok) throw new Error(`${URL_SRC} — ${res.status} ${res.statusText}`);
const html = await res.text();

/* One <a class="…tile…"> per story. The page uses CSS modules, so the generated class
   name changes between builds and its hash can sit before the stable name ("tile_x7f2"
   once, "_2t6skG_tile" now). Match the stable name wherever the hash is, and only as a
   whole word so size variants such as "tileMd" are not mistaken for it. */
const cls = name => `class="[^"]*(?<![A-Za-z0-9])${name}(?![A-Za-z0-9])[^"]*"`;
const field = (tile, name, inner) => tile.match(new RegExp(`${cls(name)}>${inner}`))?.[1];
const tiles = html.split(new RegExp(`<a (?=[^>]*${cls('tile')})`)).slice(1);
if (tiles.length < 50) throw new Error(`Parsed only ${tiles.length} tiles — the page markup changed; fix the parser rather than importing a partial shelf.`);

const seen = new Set();
const items = [];
let skipped = 0;

for (const tile of tiles) {
  const href     = tile.match(/href="([^"]+)"/)?.[1];
  const source   = field(tile, 'sourceBadge', '(?:<span[^>]*></span>)?([^<]+)<')?.trim();
  const category = field(tile, 'catTag', '([^<]+)<')?.trim();
  const headline = field(tile, 'headline', '([\\s\\S]*?)</h3>');
  const quote    = field(tile, 'quote', '([\\s\\S]*?)</p>');
  const byline   = field(tile, 'author', '([\\s\\S]*?)</span>');

  if (!href || !headline || !quote) { skipped++; continue; }

  const title = decode(headline);
  const text  = decode(quote).replace(/^[“"]\s*|\s*[”"]$/g, '');
  const who   = decode(byline || '');
  const [author, date] = who.split('·').map(s => s.trim());

  let id = `story-${slug(title)}`;
  if (seen.has(id)) id = `${id}-${seen.size}`;
  seen.add(id);

  items.push({
    id,
    title,
    summary: text.length > 180 ? text.slice(0, 177).trimEnd() + '…' : text,
    detail: `${text}\n\n— ${author || 'anonymous'}${date ? `, ${date}` : ''}, via ${source || 'the Hermes Agent user stories'}.`,
    tags: ['user-story', slug(decode(category || 'general'))],
    source: SOURCE[source] || 'community',
    // A quoted engagement claim is source text, never public API evidence.
    ...(/\b\d[\d,.]*(?:[kKmM])?[- ](?:upvotes?|stars?|views?|likes?|impressions?|points?)\b/i.test(`${title} ${text}`)
      ? { credit: 'Engagement claim quoted from Nous Research user stories; not verified via API.' } : {}),
    url: href,
    author: author || undefined,
    date: /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : undefined
  });
}

if (skipped || !items.length) throw new Error(`Source shape changed: ${skipped} unparseable tiles; archive untouched.`);

/* Additive by design: an entry that has since been taken off the source page stays
   in the archive rather than vanishing from it. Re-imports refresh in place. */
const target = join(ROOT, 'data/use-cases.json');
const prior = JSON.parse(await readFile(target, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '{"items":[]}';
  throw error;
}));
if (!Array.isArray(prior.items)) throw new Error('Existing archive has no items array; archive untouched.');
const existing = prior.items;
const previousImportedAt = prior.importedAt;
const byId = new Map(existing.map(i => [i.id, i]));
let added = 0, refreshed = 0;
for (const item of items) {
  if (byId.has(item.id)) { byId.set(item.id, { ...byId.get(item.id), ...item }); refreshed++; }
  else { byId.set(item.id, item); added++; }
}
const kept = existing.length - refreshed;

/* Keep the previous timestamp when nothing moved. Stamping every run made the file
   differ on each harvest even when the upstream page was unchanged, so the scheduled job
   opened a pull request titled "0 new entries" every time it ran — noise in the one
   notification that is supposed to mean something arrived. */
const merged = [...byId.values()];
const unchanged = JSON.stringify(merged) === JSON.stringify(existing);

const payload = {
  note: `Imported from ${URL_SRC} by scripts/import-hermes-stories.mjs. Every entry is a real post quoted and attributed on that page; the headline, quote, author and link are as published. Entries are merged, never replaced — nothing already archived is removed by a re-import.`,
  importedAt: unchanged && previousImportedAt ? previousImportedAt : new Date().toISOString(),
  items: merged
};

if (unchanged) console.log('\nNothing changed upstream; the file is left exactly as it was.');
else {
  await writeFile(`${target}.tmp`, JSON.stringify(payload, null, 2) + '\n');
  await rename(`${target}.tmp`, target);
}
console.log(`\n${added} new · ${refreshed} refreshed · ${kept} kept from earlier imports.`);

const byCat = items.reduce((m, i) => (m[i.tags[1]] = (m[i.tags[1]] || 0) + 1, m), {});
const bySrc = items.reduce((m, i) => (m[i.source] = (m[i.source] || 0) + 1, m), {});
console.log(`\nImported ${items.length} stories${skipped ? `, skipped ${skipped} unparseable` : ''}.\n`);
console.log('by category:'); for (const [k, v] of Object.entries(byCat).sort((a,b)=>b[1]-a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
console.log('\nby source:');  for (const [k, v] of Object.entries(bySrc).sort((a,b)=>b[1]-a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
