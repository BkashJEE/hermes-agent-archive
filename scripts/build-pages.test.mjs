import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { entryPage, shelfPage, visible, loadOverlay } from './build-pages.mjs';

const ROOT = new URL('../', import.meta.url);
const read = p => readFile(new URL(p, ROOT), 'utf8');
const json = async p => JSON.parse(await read(p));

const section = { id: 'skills', label: 'Skills', title: 'SKILLS WORTH INSTALLING', blurb: 'Packaged capabilities.' };

test('every current entry has a page, and no page outlives its entry', async () => {
  /* The pages are generated, so they can fall behind the data silently — a shelf gains an
     entry nobody can find, or an id is renamed and the old page keeps answering as if it
     were current. Both are invisible without this check. */
  const index = await json('data/index.json');
  const live = await json('data/live.json').catch(() => ({ github: [] }));
  const byRepo = new Map((live.github || []).map(g => [g.repo.toLowerCase(), g]));
  const ids = new Set();
  for (const s of index.sections) {
    if (!s.file) continue;
    // Only what a shelf would render: a repository under the floor has no page either.
    for (const item of (await json(`data/${s.file}`)).items) if (await visible(item, byRepo)) ids.add(item.id);
  }
  const pages = new Set((await readdir(new URL('entry/', ROOT))).map(f => f.replace(/\.html$/, '')));

  const missing = [...ids].filter(id => !pages.has(id));
  const orphans = [...pages].filter(id => !ids.has(id));
  assert.deepEqual(missing, [], 'entries with no page — run npm run pages');
  assert.deepEqual(orphans, [], 'pages whose entry is gone — run npm run pages');
});

test('the sitemap lists exactly what exists', async () => {
  const sitemap = await read('sitemap.xml');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  const pages = (await readdir(new URL('entry/', ROOT))).length
              + (await readdir(new URL('shelf/', ROOT))).length;
  const changelog = await read('whats-new.html').then(() => 1).catch(() => 0);
  const support = await read('support.html').then(() => 1).catch(() => 0);
  assert.equal(locs.length, pages + 1 + changelog + support, 'one url per page, plus the root, the changelog and the support page');
  assert.ok(locs.every(u => u.startsWith('https://hermes-agent-archive.vercel.app/')), 'absolute, canonical host');
  assert.equal(new Set(locs).size, locs.length, 'no duplicate urls');
  // A <lastmod> here would be a date nobody measured: `date` is when the described thing
  // was published, not when this page changed.
  assert.ok(!/<lastmod>/.test(sitemap));
});

test('a page escapes everything it prints', async () => {
  const nasty = {
    id: 'x', title: 'Title <script>alert(1)</script>', summary: 'A & B "quoted"',
    detail: 'Line <b>one</b>\n\nLine two', snippet: '<img src=x onerror=alert(1)>',
    tags: ['<svg>'], url: 'https://example.com/?a=1&b=2', author: "O'Brien <hi>"
  };
  const html = entryPage(nasty, section, 'Reddit');
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x onerror'));
  assert.ok(html.includes('&lt;script&gt;'), 'the title is escaped, not dropped');
  assert.ok(html.includes('O&#39;Brien'), 'the credit survives escaping');
  assert.match(html, /https:\/\/example\.com\/\?a=1&amp;b=2/, 'the source link is escaped but intact');
});

test('a page carries its canonical url, its source and a way back', async () => {
  const item = { id: 'demo-entry', title: 'Demo', summary: 'A demo entry.', detail: 'Detail.', tags: ['t'], url: 'https://example.com/post', author: 'Someone' };
  const html = entryPage(item, section, 'Reddit');
  assert.match(html, /<link rel="canonical" href="https:\/\/hermes-agent-archive\.vercel\.app\/entry\/demo-entry">/);
  assert.match(html, /href="https:\/\/example\.com\/post"/, 'links to the original');
  assert.match(html, /href="\/#skills\?item=demo-entry"/, 'links back into the app at the card');
  assert.match(html, /By Someone/, 'credits the author');
  // Internal references must be host-relative, or a preview deployment loads production.
  assert.ok(!/(href|src)="https:\/\/hermes-agent-archive\.vercel\.app\/assets/.test(html));
});

test('no metric is baked into a static page', async () => {
  /* A star count written into a file is a number that was true once and is then asserted
     forever. The live figure belongs on the card, where it is fetched. */
  for (const name of (await readdir(new URL('entry/', ROOT))).slice(0, 80)) {
    const html = await read(`entry/${name}`);
    assert.ok(!/\b\d[\d,]{2,}\s*(stars?|upvotes?|points?|impressions?)\b/i.test(html),
      `${name} prints a metric`);
  }
});

test('a shelf page lists its entries and links to each one', async () => {
  const items = [{ id: 'a', title: 'First', summary: 'One.' }, { id: 'b', title: 'Second', summary: 'Two.' }];
  const html = shelfPage(section, items);
  assert.match(html, /href="\/entry\/a"/);
  assert.match(html, /href="\/entry\/b"/);
  assert.match(html, /2 entries/);
});

test('a repository the shelf hides under the floor gets no page', async () => {
  const byRepo = new Map([['tiny/plugin', { stars: 3000 }], ['big/known', { stars: 90000 }]]);
  assert.equal(await visible({ id: 'x', repo: 'tiny/plugin', url: 'https://github.com/tiny/plugin' }, byRepo), false);
  assert.equal(await visible({ id: 'y', repo: 'big/known', url: 'https://github.com/big/known' }, byRepo), false, 'stars alone are not enough without documented support');
  assert.equal(await visible({ id: 'z', title: 'A story', url: 'https://reddit.com/r/x/1' }, byRepo), true, 'non-GitHub entries are unaffected');
  assert.equal(await visible({ id: 'w', repo: 'tiny/plugin', credit: 'author analytics' }, byRepo), true, 'a credited figure is exempt, as on the shelf');
});

test('the changelog page and the feed exist and agree with the sitemap', async () => {
  /* A follower learns what changed from /whats-new or by subscribing to /feed.xml. Both
     are generated with the pages, from arrival dates, so they must be present and well
     formed whenever arrival dates are. */
  const added = await json('data/added.json').catch(() => null);
  if (!added) return;                                     // no arrival history yet
  const feed = await read('feed.xml');
  const items = [...feed.matchAll(/<item>/g)].length;
  assert.ok(items > 0 && items <= 60, `feed holds ${items} items`);
  assert.match(feed, /<pubDate>[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4}/, 'RFC 822 dates');
  assert.ok(!/<lastBuildDate>/.test(feed), 'no build date: it is not a measured fact about the content');
  const page = await read('whats-new.html');
  assert.match(page, /<h1>What arrived recently<\/h1>/);
  assert.match(page, /href="\/feed\.xml"/, 'the page offers the feed');
  const sitemap = await read('sitemap.xml');
  assert.match(sitemap, /<loc>https:\/\/hermes-agent-archive\.vercel\.app\/whats-new<\/loc>/);
});

test('an entry without a date says so instead of leaving a gap, and carries structured data that claims no more', () => {
  const section = { id: 'use-cases', label: 'Use Cases' };
  const undated = { id: 'x1', title: 'Undated story', summary: 'A summary.', detail: 'Detail.', source: 'x', url: 'https://x.com/a/status/1', author: 'someone' };
  const html = entryPage(undated, section, 'X / Twitter');
  assert.match(html, /Date unknown/);
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
  assert.equal(ld['@type'], 'Article');
  assert.equal(ld.datePublished, undefined, 'no date in the data means no datePublished');
  assert.equal(ld.author.name, 'someone');
  assert.equal(ld.citation, 'https://x.com/a/status/1');
  const dated = entryPage({ ...undated, id: 'x2', date: '2026-10-11' }, section, 'X / Twitter');
  assert.match(dated, /October 11, 2026/);
  assert.match(dated, /"datePublished":"2026-10-11"/);
});

test('the support page has no payment button until a real link is configured', async () => {
  const { supportPage } = await import('./build-pages.mjs');
  const bare = supportPage([{ label: '$1', note: 'one entry, checked', url: '' }]);
  assert.doesNotMatch(bare, /class="tier"/, 'no tip button without a link');
  assert.match(bare, /There is no sponsored placement/);
  assert.match(bare, /Star the repository/);
  const counted = supportPage([], null, { entries: 1256, shelves: 10, people: 466 });
  assert.match(counted, /1,256/);
  const linked = supportPage([{ label: '$5 one-time', url: 'https://example.com/coffee', note: 'pays for one entry checked' }], 'mailto:a@b.c?subject=x');
  assert.match(linked, /href="https:\/\/example.com\/coffee"/);
  assert.match(linked, /pays for one entry checked/);
  assert.match(linked, /href="mailto:a@b.c\?subject=x"/);
  assert.doesNotMatch(bare, /Sponsor slot/);
});

test('no page invites a tip until a tier has a real link', async () => {
  const { setTipsLive, liveTiers } = await import('./build-pages.mjs');
  const section = { id: 'use-cases', label: 'Use Cases' };
  const item = { id: 'x3', title: 'T', summary: 'S', detail: 'D', source: 'x', url: 'https://x.com/a/status/3' };
  assert.equal(liveTiers([{ label: '$1', url: '' }, { label: '$1', url: 'https://pay.example/1' }]).length, 1);
  setTipsLive(false);
  assert.doesNotMatch(entryPage(item, section, 'X'), /coffee|support-btn/);
  setTipsLive(true);
  const html = entryPage(item, section, 'X');
  assert.match(html, /support-btn/);
  assert.match(html, /Buy the curator a coffee/);
  setTipsLive(false);
});

test('every static page applies the stored colour scheme before first paint, like the app', async () => {
  const html = entryPage({ id: 'x9', title: 'T', summary: 'S', source: 'x', url: 'https://x.com/a/status/9' }, { id: 'use-cases', label: 'Use Cases' }, 'X');
  const app = await read('index.html');
  const snippet = /<script>\/\* Colour scheme before first paint[\s\S]*?<\/script>/;
  assert.match(html, snippet);
  assert.equal(html.match(snippet)[0], app.match(snippet)[0], 'the app and the pages must agree');
  assert.ok(html.indexOf('hermes-scheme') < html.indexOf('<link rel="stylesheet"'), 'runs before the stylesheet, not after');
});

/* ---- answer-first overlay ---------------------------------------------------------- */

const SITE_URL = 'https://hermes-agent-archive.vercel.app';
const cmd = { id: 'cli-demo', title: 'demo', summary: 'Short summary.', detail: 'Stored detail paragraph.', snippet: 'hermes demo', tags: ['cli'], source: 'docs', url: 'https://example.com/docs' };
const DESC = 'D'.repeat(140);

test('an entry without an overlay keeps today\'s layout: title H1, snippet after detail, self-canonical', () => {
  for (const html of [entryPage(cmd, section, 'Docs'), entryPage(cmd, section, 'Docs', new Map(), undefined), entryPage(cmd, section, 'Docs', new Map(), {})]) {
    assert.match(html, /<h1>demo<\/h1>/);
    assert.ok(html.indexOf('Stored detail paragraph.') < html.indexOf('<pre><code>hermes demo'), 'snippet follows detail');
    assert.match(html, /<link rel="canonical" href="https:\/\/hermes-agent-archive\.vercel\.app\/entry\/cli-demo">/);
    assert.match(html, /<meta name="description" content="Short summary\.">/);
    assert.match(html, /<title>demo · Hermes Agent Archive<\/title>/);
    assert.ok(!/class="lede answer"/.test(html));
  }
});

test('an entry with an overlay opens with question, answer and command, then detail', () => {
  const o = { question: 'How do I demo?', answer: 'Run `hermes demo`. It works.', snippet: 'hermes demo --now', description: DESC,
    detail: 'Replacement detail. See [docs](https://example.com/a?x=1&y=2).' };
  const html = entryPage(cmd, section, 'Docs', new Map(), o);
  assert.match(html, /<h1>How do I demo\?<\/h1>/);
  assert.match(html, /<title>How do I demo\? · Hermes Agent Archive<\/title>/);
  assert.match(html, new RegExp(`<meta name="description" content="${DESC}">`));
  assert.match(html, new RegExp(`<meta property="og:description" content="${DESC}">`));
  const at = s => html.indexOf(s);
  assert.ok(at('<h1>') < at('class="lede answer"') && at('class="lede answer"') < at('<pre><code>hermes demo --now')
    && at('<pre><code>hermes demo --now') < at('class="meta"') && at('class="meta"') < at('Replacement detail.'), 'order: H1, answer, command, credit/date, detail');
  assert.match(html, /Run <code>hermes demo<\/code>\./, 'inline code renders');
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">docs<\/a>/, 'links are escaped but live');
  assert.ok(!html.includes('Stored detail paragraph.'), 'the stale stored detail is replaced');
  assert.match(html, /<link rel="canonical" href="https:\/\/hermes-agent-archive\.vercel\.app\/entry\/cli-demo">/);
});

test('an answer is shown even when the summary echoes the detail', () => {
  const echo = { ...cmd, summary: 'Stored detail paragraph that is long enough to be echoed by detail text', detail: 'Stored detail paragraph that is long enough to be echoed by detail text.' };
  const html = entryPage(echo, section, 'Docs', new Map(), { question: 'Q?', answer: 'The answer.' });
  assert.match(html, /<p class="lede answer">The answer\.<\/p>/);
});

test('canonicalId moves canonical, og:url and JSON-LD url, and nothing else', () => {
  const html = entryPage(cmd, section, 'Docs', new Map(), { question: 'Alias', answer: 'See the guide.', canonicalId: 'cli-real' });
  const real = `${SITE_URL}/entry/cli-real`;
  assert.match(html, new RegExp(`<link rel="canonical" href="${real}">`));
  assert.match(html, new RegExp(`<meta property="og:url" content="${real}">`));
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
  assert.equal(ld.url, real);
  assert.equal(ld.headline, 'Alias');
  assert.ok(!html.includes(`${SITE_URL}/entry/cli-demo"`), 'no self-canonical left behind');
});

test('whenItFails and faq render only when authored, and faq adds FAQPage JSON-LD beside Article', () => {
  const plain = entryPage(cmd, section, 'Docs', new Map(), { question: 'Q?', answer: 'A.' });
  assert.ok(!/doesn't work|FAQPage|<h3>/.test(plain));
  const html = entryPage(cmd, section, 'Docs', new Map(), { question: 'Q?', answer: 'A.', whenItFails: ['Check one.', 'Check `two`.'],
    faq: [{ q: 'Is it `x`?', a: 'Yes, see [docs](https://example.com).' }] });
  assert.match(html, /<h2>When this doesn't work<\/h2>\s*<ul><li>Check one\.<\/li><li>Check <code>two<\/code>\.<\/li><\/ul>/);
  assert.match(html, /<h3>Is it <code>x<\/code>\?<\/h3>\s*<p>Yes, see <a href="https:\/\/example\.com">docs<\/a>\.<\/p>/);
  const lds = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(lds.map(l => l['@type']), ['Article', 'FAQPage']);
  assert.equal(lds[1].mainEntity[0].acceptedAnswer.text, 'Yes, see docs.');
  assert.equal(lds[1].mainEntity[0].name, 'Is it x?');
  const mixed = entryPage(cmd, section, 'Docs', new Map(), { question: 'Q?', answer: 'A.', detail: 'Lead-in:\n- one\n- two\nTrailing.' });
  assert.match(mixed, /<p>Lead-in:<\/p>\n<ul><li>one<\/li><li>two<\/li><\/ul>\n<p>Trailing\.<\/p>/);
});

test('overlay text cannot inject markup', () => {
  const html = entryPage(cmd, section, 'Docs', new Map(), { question: '<b>Q</b>', answer: '<script>x</script> [bad](javascript:alert(1))' });
  assert.ok(!html.includes('<script>x</script>') && !html.includes('<b>Q</b>'));
  assert.ok(!/href="javascript:/.test(html));
});

test('the shipped overlay: six answer-first pages and the gateway alias, as built', async () => {
  const overlay = await loadOverlay();
  const six = ['cli-hermes-mcp', 'review-commands-start-hermes-as-an-mcp-server', 'cli-hermes-logs', 'cli-hermes-gateway', 'cli-hermes-doctor', 'cli-restart'];
  for (const id of six) {
    const o = overlay[id];
    assert.ok(o, `${id} has an overlay`);
    assert.ok(o.description.length >= 140 && o.description.length <= 155, `${id} description is ${o.description.length}`);
    assert.ok(!/hermes agent archive/i.test(o.question));
    const html = await read(`entry/${id}.html`);
    assert.ok(html.includes(`<h1>${o.question.replace(/'/g, '&#39;')}</h1>`), `${id} H1 is the question`);
    assert.ok(html.indexOf('class="lede answer"') < html.indexOf('<pre><code>') && html.indexOf('<pre><code>') < html.indexOf('class="meta"'), `${id}: answer, command, then detail`);
    assert.match(html, new RegExp(`<link rel="canonical" href="${SITE_URL}/entry/${id}">`));
    assert.match(html, new RegExp(`<meta name="description" content="${o.description.replace(/&/g, '&amp;')}">`));
  }
  assert.ok(!(await read('entry/cli-hermes-mcp.html')).includes('hermes mcp serve</code></pre>'), 'no stale copyable serve command');
  assert.ok(!(await read('entry/review-commands-start-hermes-as-an-mcp-server.html')).includes('<pre><code>hermes mcp serve'));
  const alias = await read('entry/cli-gateway.html');
  assert.match(alias, new RegExp(`<link rel="canonical" href="${SITE_URL}/entry/cli-hermes-gateway">`));
  assert.match(alias, new RegExp(`<meta property="og:url" content="${SITE_URL}/entry/cli-hermes-gateway">`));
  assert.match(alias, /href="\/entry\/cli-hermes-gateway"/, 'visible link to the full guide');
  assert.ok((await read('sitemap.xml')).includes(`${SITE_URL}/entry/cli-gateway</loc>`), 'alias stays in the sitemap');
});
