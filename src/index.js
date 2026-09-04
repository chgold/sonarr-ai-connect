const express = require('express');
const fetch = require('node-fetch');

/**
 * Sonarr sidecar over the REST API v3. Auth: X-Api-Key header. Adding a series
 * needs title + tvdbId + qualityProfileId + rootFolderPath + monitored (plus
 * addOptions.monitor for which episodes). languageProfileId was removed in
 * Sonarr v4 (obsolete stub) so it is not sent. Commands are async: SeriesSearch
 * takes seriesId, EpisodeSearch takes episodeIds[]. GET /series/{id} uses
 * Sonarr's internal id, not tvdbId.
 *
 * Env:
 *   SONARR_BASE_URL  e.g. https://sonarr.example.com  (default port 8989)
 *   SONARR_API_KEY
 */
function baseUrl() {
  const u = process.env.SONARR_BASE_URL;
  if (!u) throw new Error('SONARR_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function apiKey() {
  const k = process.env.SONARR_API_KEY;
  if (!k) throw new Error('SONARR_API_KEY not set');
  return k;
}

async function sn(path, opts = {}) {
  const res = await fetch(`${baseUrl()}/api/v3${path}`, {
    method: opts.method || 'GET',
    headers: { 'X-Api-Key': apiKey(), 'Content-Type': 'application/json', Accept: 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return { ok: true };
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_e) { json = { raw: text }; }
  if (!res.ok) {
    const msg = Array.isArray(json) ? json.map((e) => e.errorMessage || e.propertyName).join('; ') : (json?.message || text?.slice(0, 200));
    const err = new Error(msg || `Sonarr ${res.status}`);
    err.statusCode = res.status;
    err.code = 'sonarr_error';
    throw err;
  }
  return json ?? { ok: true };
}

function qs(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

const tools = [
  // ── Series (5) ──
  {
    name: 'sonarr.listSeries',
    description: 'List all series in the library (optionally filter by tvdbId).',
    input_schema: { type: 'object', properties: { tvdbId: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/series${qs({ tvdbId: p.tvdbId })}`),
  },
  {
    name: 'sonarr.getSeries',
    description: "Get one library series by Sonarr's internal id (not tvdbId).",
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/series/${p.id}`),
  },
  {
    name: 'sonarr.lookupSeries',
    description: 'Search TheTVDB for series not yet in the library (by term or tvdb:<id>). Use the result to add a series.',
    input_schema: { type: 'object', required: ['term'], properties: { term: { type: 'string', description: 'text, or "tvdb:81189"' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/series/lookup${qs({ term: p.term })}`),
  },
  {
    name: 'sonarr.addSeries',
    description: 'Add a series. tvdbId, qualityProfileId and rootFolderPath are all required. addOptions.monitor chooses which episodes to monitor.',
    input_schema: { type: 'object', required: ['title', 'tvdbId', 'qualityProfileId', 'rootFolderPath'], properties: { title: { type: 'string' }, tvdbId: { type: 'integer' }, qualityProfileId: { type: 'integer' }, rootFolderPath: { type: 'string' }, monitored: { type: 'boolean' }, seasonFolder: { type: 'boolean' }, seriesType: { type: 'string', description: 'standard|daily|anime' }, monitor: { type: 'string', description: 'all|future|missing|existing|first|latest|none' }, searchForMissingEpisodes: { type: 'boolean' } } },
    required_scope: 'write',
    handler: async (p) => sn('/series', { method: 'POST', body: { title: p.title, tvdbId: p.tvdbId, qualityProfileId: p.qualityProfileId, rootFolderPath: p.rootFolderPath, monitored: p.monitored !== false, seasonFolder: p.seasonFolder !== false, seriesType: p.seriesType || 'standard', seasons: [], addOptions: { monitor: p.monitor || 'all', searchForMissingEpisodes: !!p.searchForMissingEpisodes } } }),
  },
  {
    name: 'sonarr.deleteSeries',
    description: 'Delete a series by internal id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' }, deleteFiles: { type: 'boolean' }, addImportListExclusion: { type: 'boolean' } } },
    required_scope: 'write',
    handler: async (p) => sn(`/series/${p.id}${qs({ deleteFiles: p.deleteFiles || false, addImportListExclusion: p.addImportListExclusion || false })}`, { method: 'DELETE' }),
  },

  // ── Episodes (2) ──
  {
    name: 'sonarr.listEpisodes',
    description: 'List episodes of a series (optionally one season).',
    input_schema: { type: 'object', required: ['seriesId'], properties: { seriesId: { type: 'integer' }, seasonNumber: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/episode${qs({ seriesId: p.seriesId, seasonNumber: p.seasonNumber })}`),
  },
  {
    name: 'sonarr.getEpisode',
    description: 'Get one episode by id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/episode/${p.id}`),
  },

  // ── Config (2) ──
  {
    name: 'sonarr.listQualityProfiles',
    description: 'List quality profiles (id + name). Needed for addSeries.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => sn('/qualityprofile'),
  },
  {
    name: 'sonarr.listRootFolders',
    description: 'List root folders (path + free space). Use a path as rootFolderPath in addSeries.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => sn('/rootfolder'),
  },

  // ── Commands (2) ──
  {
    name: 'sonarr.runCommand',
    description: 'Trigger a command (async). SeriesSearch needs seriesId; EpisodeSearch needs episodeIds[]; RefreshSeries/MissingEpisodeSearch/RescanSeries too. Poll getCommand.',
    input_schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'SeriesSearch|EpisodeSearch|RefreshSeries|MissingEpisodeSearch|RescanSeries' }, seriesId: { type: 'integer' }, episodeIds: { type: 'array' } } },
    required_scope: 'write',
    handler: async (p) => { const body = { name: p.name }; if (p.seriesId) body.seriesId = p.seriesId; if (p.episodeIds) body.episodeIds = p.episodeIds; return sn('/command', { method: 'POST', body }); },
  },
  {
    name: 'sonarr.getCommand',
    description: 'Get the status of a command (queued|started|completed|failed).',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/command/${p.id}`),
  },

  // ── Monitoring (4) ──
  {
    name: 'sonarr.getQueue',
    description: 'Get the download queue (paged).',
    input_schema: { type: 'object', properties: { page: { type: 'integer' }, pageSize: { type: 'integer' }, includeSeries: { type: 'boolean' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/queue${qs({ page: p.page || 1, pageSize: p.pageSize || 20, includeSeries: p.includeSeries || false })}`),
  },
  {
    name: 'sonarr.getCalendar',
    description: 'Get upcoming episode air dates in a date range.',
    input_schema: { type: 'object', properties: { start: { type: 'string', description: 'YYYY-MM-DD' }, end: { type: 'string', description: 'YYYY-MM-DD' }, includeSeries: { type: 'boolean' } } },
    required_scope: 'read',
    handler: async (p) => sn(`/calendar${qs({ start: p.start, end: p.end, includeSeries: p.includeSeries || false })}`),
  },
  {
    name: 'sonarr.getSystemStatus',
    description: 'Get system status (version, OS, paths).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => sn('/system/status'),
  },
  {
    name: 'sonarr.getDiskSpace',
    description: 'Get disk space per mounted path (bytes).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => sn('/diskspace'),
  },
];

function loadPro() {
  try {
    const Pro = require('sonarr-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ sn, qs }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'sonarr-ai-connect', name: 'Sonarr AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3133);
  createApp().listen(port, '0.0.0.0', () => console.log(`Sonarr AI Connect on ${port}`));
}

module.exports = { createApp, sn, tools };
