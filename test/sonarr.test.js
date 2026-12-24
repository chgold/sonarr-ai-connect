'use strict';
// node --test test/   - unit tests against a fake Sonarr (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/sonarr.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, scrub, redactPath } = require('../src/services/sonarrApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const KEY = 'api-key-SECRET-123'; const TOK = 'URL-TOKEN-SECRET-9';
const Q = { quality: { id: 7, name: 'Bluray-1080p' }, revision: {} };
const SER = (id, title, tags, prof, path, extra = {}) => ({ id, title, sortTitle: title.toLowerCase(), status: 'continuing', monitored: true, network: 'Net', tags, qualityProfileId: prof, path, seasonFolder: true, statistics: { seasonCount: 1, episodeCount: 4, episodeFileCount: 3, totalEpisodeCount: 4, sizeOnDisk: 100, percentOfEpisodes: 75 }, seasons: [], ...extra });
const SERIES = [SER(1, 'Alpha', [1], 4, '/media/tv/Alpha'), SER(2, 'Beta Show', [], 4, '/media/tv/Beta'), SER(3, 'Secret One', [9], 4, '/media/tv/Secret'), SER(4, 'Hidden Profile', [1], 8, '/media/tv/HP'), SER(5, 'Hidden Root', [], 4, '/media/private/HR'), SER(6, 'Home Guy', [], 4, '/home/bob/tv/Guy')];
const EP = (id, sid, n, file) => ({ id, seriesId: sid, seasonNumber: 1, episodeNumber: n, title: `E${n}`, airDate: '2026-01-01', airDateUtc: '2026-01-01T00:00:00Z', hasFile: file, monitored: true, ...(file ? { episodeFile: { id: id, relativePath: `S01/E${n}.mkv`, size: 5, quality: Q, languages: [], mediaInfo: { videoCodec: 'h264' } } } : {}) });
const EPS = [EP(1, 1, 1, true), EP(2, 1, 2, false), EP(3, 3, 1, false), EP(4, 4, 1, false), EP(5, 5, 1, false)];
function upstream() {
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers['x-api-key'] });
    const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const u = new URL(req.url, 'http://x');
    if (req.headers['x-api-key'] !== KEY) return send(401, { message: 'Unauthorized' });
    const page = (rows) => send(200, { page: 1, pageSize: 250, totalRecords: rows.length, records: rows });
    switch (u.pathname) {
      case '/api/v3/system/status': return send(200, { appName: 'Sonarr', instanceName: 'S', version: '4.0.0', branch: 'main', runtimeName: '.NET', runtimeVersion: '6', osName: 'ubuntu', startTime: 't', databaseType: 'sqLite', startupPath: '/home/bob/app', appData: '/home/bob/data' });
      case '/api/v3/tag': return send(200, [{ id: 1, label: 'public' }, { id: 9, label: 'hr-private' }]);
      case '/api/v3/qualityprofile': return send(200, [{ id: 4, name: 'HD', cutoff: 7, items: [{ quality: { id: 7, name: 'Bluray-1080p' }, allowed: true }] }, { id: 8, name: 'Restricted', cutoff: 7, items: [] }]);
      case '/api/v3/series': return send(200, SERIES);
      case '/api/v3/episode': return send(200, EPS.filter((e) => e.seriesId === Number(u.searchParams.get('seriesId'))));
      case '/api/v3/health': return send(200, [{ source: 'IndexerCheck', type: 'warning', message: `Indexer https://i.example/api?apikey=${TOK} failed` }, { source: 'SeriesCheck', type: 'error', message: 'Series removed from TheTVDB: Secret One' }, { source: 'Disk', type: 'warning', message: 'Missing /media/private/HR' }]);
      case '/api/v3/wanted/missing': return page(EPS.filter((e) => !e.hasFile));
      case '/api/v3/history': return page([{ id: 1, seriesId: 1, episodeId: 1, eventType: 'grabbed', sourceTitle: 'Alpha.S01E01', quality: Q, languages: [], date: 'd', downloadId: 'DL1', data: { downloadUrl: `http://x/?apikey=${TOK}` } }, { id: 2, seriesId: 3, episodeId: 3, eventType: 'grabbed', sourceTitle: 'Secret.S01E01', quality: Q, languages: [], date: 'd' }]);
      case '/api/v3/queue': return page([{ id: 1, seriesId: 1, episodeId: 1, title: `Alpha.S01E01 via http://c/?token=${TOK}`, outputPath: '/home/bob/dl', status: 'downloading', quality: Q, statusMessages: [{ messages: ['Series Secret One import failed'] }], errorMessage: `bad http://h/x?apikey=${TOK}` }, { id: 2, seriesId: 3, title: 'Secret', status: 'x', quality: Q }]);
      case '/api/v3/indexer': return send(200, [{ id: 1, name: 'Idx', implementation: 'Newznab', protocol: 'usenet', enableRss: true, fields: [{ name: 'apiKey', value: TOK }] }]);
      case '/api/v3/rootfolder': return send(200, [{ id: 1, path: '/media/tv', accessible: true, freeSpace: 1 }, { id: 2, path: '/media/private', accessible: true, freeSpace: 1 }]);
      default: { const m = /^\/api\/v3\/episode\/(\d+)$/.exec(u.pathname); if (m) { const e = EPS.find((x) => x.id === Number(m[1])); return e ? send(200, e) : send(404, { message: 'NotFound' }); } return send(404, { message: 'nope' }); }
    }
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const HIDE = { SONARR_HIDDEN_TAGS: 'HR-Private', SONARR_HIDDEN_QUALITY_PROFILES: 'restricted', SONARR_HIDDEN_ROOT_FOLDERS: '/media/private' };
async function setup(extra = {}) {
  const up = await upstream();
  const app = createApp({ upstreamEnv: { SONARR_URL: up.url, SONARR_API_KEY: KEY, ...HIDE, ...extra }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `sonarr.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: 21 read-only tools, no write / lookup / command tool', () => {
  const t = tools({});
  assert.strictEqual(t.length, 21);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); assert.ok(/^sonarr\.(get|list|search)[A-Z]/.test(x.name)); }
  assert.ok(!t.some((x) => /lookup|release|command|run|add|delete|update|grab/i.test(x.name)));
});

test('no token -> 401; reader token works', async () => {
  const x = await setup();
  try {
    assert.strictEqual((await call(x.s.base, 'sonarr.listSeries', null, {})).status, 401);
    assert.strictEqual(data(await run(x, 'listSeries', {})).total, 3);
  } finally { x.close(); }
});

test('only GET to the allow-list; the key goes only in the X-Api-Key header; no forbidden route is ever requested', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const n of ['getServerInfo', 'getStatusSummary', 'listSeries', 'listMissingEpisodes', 'getQueue', 'getHistory', 'getHealth', 'listIndexers', 'listRootFolders', 'listQualityProfiles', 'listTags']) await run(x, n, {});
    await run(x, 'getSeries', { series_id: 1 }); await run(x, 'listEpisodes', { series_id: 1 }); await run(x, 'getEpisode', { episode_id: 1 });
    assert.ok(seen.length > 20);
    for (const s of seen) { assert.strictEqual(s.method, 'GET'); assert.ok(!s.url.includes(KEY)); assert.ok(/^\/api\/v3\/(system\/status|health|series|episode|episodefile|calendar|wanted|queue|history|blocklist|qualityprofile|tag|rootfolder|indexer|downloadclient|customformat)/.test(s.url), s.url); assert.ok(!/lookup|release|command|filesystem|config|backup|log/.test(s.url), s.url); }
  } finally { x.close(); }
});

test('hidden series (tag / quality profile / root folder) vanish from lists, counts, wanted, queue, history, health; by id 404 like a missing one', async () => {
  const x = await setup();
  try {
    assert.deepStrictEqual(data(await run(x, 'listSeries', {})).series.map((s) => s.id), [1, 2, 6]);
    assert.strictEqual(data(await run(x, 'getServerInfo', {})).series_visible, 3);
    assert.strictEqual(data(await run(x, 'getStatusSummary', {})).series, 3);
    assert.strictEqual(data(await run(x, 'listMissingEpisodes', {})).total, 1);
    assert.strictEqual(data(await run(x, 'getQueue', {})).total, 1);
    assert.strictEqual(data(await run(x, 'getHistory', {})).total, 1);
    const q = await run(x, 'getQueue', {}); assert.ok(!/Secret One/.test(q.text) && !q.text.includes('/home/bob') && !q.text.includes('outputPath'));
    const h = await run(x, 'getHealth', {}); assert.ok(!/Secret One|private|HR/.test(h.text.replace(/\[message hidden\]/g, '')), h.text); assert.ok(h.text.includes('[message hidden]'));
    assert.deepStrictEqual(data(await run(x, 'listTags', {})).tags.map((t) => t.label), ['public']);
    assert.strictEqual(data(await run(x, 'listTags', {})).tags[0].series, 1);
    assert.deepStrictEqual(data(await run(x, 'listQualityProfiles', {})).profiles.map((p) => p.name), ['HD']);
    assert.deepStrictEqual(data(await run(x, 'listRootFolders', {})).root_folders.map((r) => r.path), ['/media/tv']);
    for (const id of [3, 4, 5, 99]) for (const [n, b] of [['getSeries', { series_id: id }], ['listEpisodes', { series_id: id }], ['listEpisodeFiles', { series_id: id }]]) assert.strictEqual((await run(x, n, b)).status, 404, `${n} ${id}`);
    for (const id of [3, 4, 5, 99]) assert.strictEqual((await run(x, 'getEpisode', { episode_id: id })).status, 404);
    for (const w of ['secret', 'hidden', 'private', 'hr-private', 'restricted']) assert.strictEqual(data(await run(x, 'searchSeries', { query: w })).total, 0, w);
    for (const f of [{ tag: 'hr-private' }, { quality_profile: 'Restricted' }, { root_folder: '/media/private' }]) assert.strictEqual(data(await run(x, 'listSeries', f)).total, 0);
    seen.length = 0; await run(x, 'listEpisodes', { series_id: 3 }); assert.ok(!seen.some((s) => /\/episode\?/.test(s.url)), 'no episode request for a hidden series');
  } finally { x.close(); }
});

test('URLs, tokens and user names in upstream texts are scrubbed; secret-bearing settings never leave', async () => {
  const x = await setup();
  try {
    let all = '';
    for (const [n, b] of [['getHealth', {}], ['getQueue', {}], ['getHistory', {}], ['listIndexers', {}], ['getSeries', { series_id: 6 }], ['getServerInfo', {}]]) all += (await run(x, n, b)).text;
    for (const bad of [TOK, KEY, 'apikey=', '/home/bob']) assert.ok(!all.includes(bad), bad);
    assert.ok(all.includes('/home/[user]'));
  } finally { x.close(); }
});

test('validation: odd ids, dates and unknown parameters are refused before any upstream call', async () => {
  const x = await setup();
  try {
    seen.length = 0;
    for (const [n, b] of [['getSeries', { series_id: '1/../2' }], ['getSeries', {}], ['getSeries', { series_id: 1, evil: 1 }], ['getCalendar', { start: 'today' }], ['getCalendar', { start: '2026-01-01', end: '2026-12-31' }], ['listSeries', { page_size: 101 }], ['getHistory', { event_type: 'x' }], ['listEpisodes', { series_id: 1, season: 'a' }]]) assert.strictEqual((await run(x, n, b)).status, 422, n);
    assert.strictEqual(seen.length, 0);
  } finally { x.close(); }
});

test('upstream errors are generic (no upstream text, no secret)', async () => {
  const x = await setup({ SONARR_API_KEY: 'wrong' });
  try { const r = await run(x, 'listSeries', {}); assert.strictEqual(r.status, 502); assert.ok(!r.text.includes('wrong')); } finally { x.close(); }
});

test('helpers', () => {
  assert.throws(() => v.int('x', 'k', 1, 5));
  assert.ok(!scrub('Get "https://h.example/p?token=abc": boom').includes('abc'));
  assert.ok(!scrub('Authorization: Bearer abcdef123456').includes('abcdef123456'));
  assert.strictEqual(redactPath('/home/alice/tv/x'), '/home/[user]/tv/x');
  assert.strictEqual(redactPath('C:\\Users\\bob\\tv'), 'C:\\Users\\[user]\\tv');
});
