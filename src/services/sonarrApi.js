'use strict';
/**
 * Sonarr upstream client (Sonarr v4, REST API v3). READ ONLY: GET requests to a fixed allow-list of paths, nothing else can be sent.
 *
 * ENV (operator only, never taken from a tool call):
 *   SONARR_URL                   base URL, e.g. http://127.0.0.1:8989 (SONARR_BASE_URL is accepted too, 1.x name)
 *   SONARR_API_KEY               the app's API key (memory only; sent only as the X-Api-Key header; never returned, logged or put into an error text)
 *   SONARR_HIDDEN_TAGS           comma separated tag labels: series with such a tag are hidden
 *   SONARR_HIDDEN_QUALITY_PROFILES  comma separated quality profile names: series with such a profile are hidden
 *   SONARR_HIDDEN_ROOT_FOLDERS   comma separated root folder paths: series stored under such a folder are hidden
 *
 * ISOLATION (verified live, Deep Research round): Sonarr has ONE all-powerful API key (no read-only role, no per-user access). The same key can add / delete series, run commands (searches,
 * refresh, rename, backups) and read every setting. So (1) this client can ONLY send GET to the allow-list below - the key's write power is unreachable, (2) the operator hide-lists remove series by tag /
 * quality profile / root folder from every list, count, aggregate, calendar, queue, history, blocklist and health text, and a hidden id answers 404 exactly like a missing one.
 * NEVER requested: /command (searches / refresh / rename / backup run), /series/lookup + /release + /indexer/test (these reach the internet), /config/host (carries the API key + password hash), /log + /backup (files),
 * /filesystem (browses the host), /system/* except status, indexer / download client / notification SETTINGS (passwords, URLs with tokens). Redirects are never followed; answers are size-capped; timeouts everywhere.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 16 * 1024 * 1024;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const notFound = () => fail('Not found', 'not_found', 404);

const v = {
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,9}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  text(val, k, max = 100, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  bool(val, k) { if (val === true || val === 'true') return true; if (val === false || val === 'false') return false; throw bad(`${k} must be true or false`); },
  oneOf(val, k, list) { if (!list.includes(val)) throw bad(`${k} must be one of ${list.join(', ')}`); return val; },
  date(val, k) { if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val) || Number.isNaN(Date.parse(val + 'T00:00:00Z'))) throw bad(`${k} must be a date YYYY-MM-DD`); return val; },
};
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const cap = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const lc = (s) => String(s === undefined || s === null ? '' : s).toLowerCase();
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const under = (p, root) => { const a = normPath(p).toLowerCase(); const b = normPath(root).toLowerCase(); return b !== '' && (a === b || a.startsWith(b + '/')); };

/** user names inside paths are removed; URLs are cut to scheme://host/[redacted]; token-looking key=value pairs and Bearer values are blanked. */
const redactPath = (p) => (p === undefined || p === null ? p : String(p).replace(/(^|[\\/])(home|Users)([\\/])[^\\/]+/g, '$1$2$3[user]'));
const scrub = (s) => {
  let t = String(s === undefined || s === null ? '' : s);
  t = t.replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s"'<>\\]+/gi, (m) => { try { const u = new URL(m); return `${u.protocol}//${u.host}/[redacted]`; } catch (_e) { return '[url]'; } });
  t = t.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]');
  t = t.replace(/\b([\w-]*(?:token|key|secret|passw(?:or)?d|auth|credential|signature|sig)[\w-]*)\s*[=:]\s*[^\s&"',;]+/gi, '$1=[redacted]');
  return redactPath(cap(t, 300));
};

function createClient(env = process.env) {
  const cfg = () => ({
    base: String(env.SONARR_URL || env.SONARR_BASE_URL || '').replace(/\/+$/, ''), key: env.SONARR_API_KEY || '',
    hiddenTags: new Set(String(env.SONARR_HIDDEN_TAGS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
    hiddenProfiles: new Set(String(env.SONARR_HIDDEN_QUALITY_PROFILES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
    hiddenRoots: String(env.SONARR_HIDDEN_ROOT_FOLDERS || '').split(',').map((s) => s.trim()).filter(Boolean),
  });

  // the only paths this client can ever request
  const ALLOWED = [
    /^\/api\/v3\/system\/status$/, /^\/api\/v3\/health$/, /^\/api\/v3\/series$/, /^\/api\/v3\/series\/\d{1,9}$/, /^\/api\/v3\/episode$/, /^\/api\/v3\/episode\/\d{1,9}$/,
    /^\/api\/v3\/episodefile$/, /^\/api\/v3\/calendar$/, /^\/api\/v3\/wanted\/(missing|cutoff)$/, /^\/api\/v3\/queue$/, /^\/api\/v3\/history$/, /^\/api\/v3\/blocklist$/,
    /^\/api\/v3\/qualityprofile$/, /^\/api\/v3\/tag$/, /^\/api\/v3\/rootfolder$/, /^\/api\/v3\/indexer$/, /^\/api\/v3\/downloadclient$/, /^\/api\/v3\/customformat$/,
  ];
  async function get(p, query) {
    const c = cfg();
    if (!c.base) throw fail('SONARR_URL is not configured', 'config_error', 500);
    if (!c.key) throw fail('SONARR_API_KEY is not configured', 'config_error', 500);
    if (!ALLOWED.some((re) => re.test(p))) throw fail('internal: path not allowed', 'internal_error', 500);
    const baseUrl = new URL(c.base);
    const q = new URLSearchParams();
    for (const [k, val] of Object.entries(query || {})) if (val !== undefined && val !== null) q.set(k, String(val));
    const parsed = new URL(c.base + p + (q.toString() ? `?${q}` : ''));
    if (parsed.pathname !== baseUrl.pathname.replace(/\/+$/, '') + p || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try { res = await fetch(parsed.toString(), { method: 'GET', redirect: 'manual', signal: ctl.signal, headers: { Accept: 'application/json', 'X-Api-Key': c.key } }); } catch (e) { clearTimeout(timer); throw fail(e.name === 'AbortError' ? 'Sonarr did not answer in time' : 'Sonarr is not reachable', 'sonarr_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`Sonarr answered a redirect (${res.status})`, 'sonarr_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`Sonarr answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      const text = Buffer.concat(chunks).toString('utf8');
      if (res.status === 401 || res.status === 403) throw fail('Sonarr refused the API key', 'upstream_auth_error', 502);
      if (res.status === 404) throw notFound();
      if (res.status === 400) throw bad('Sonarr refused the parameters');
      if (res.status !== 200) throw fail(`Sonarr answered HTTP ${res.status}`, 'sonarr_error', 502);
      try { return text ? JSON.parse(text) : null; } catch (_e) { throw fail('Sonarr answered a non-JSON body', 'sonarr_error', 502); }
    } catch (e) { if (e.code) throw e; throw fail('Sonarr answer could not be read', 'sonarr_error', 502); } finally { clearTimeout(timer); }
  }

  /** Everything that decides what is visible, read fresh for each tool call: tags, quality profiles, series. */
  async function world() {
    const c = cfg();
    const [tags, profiles, all] = await Promise.all([get('/api/v3/tag'), get('/api/v3/qualityprofile'), get('/api/v3/series')]);
    const tagLabel = new Map(arr(tags).map((t) => [t.id, t.label]));
    const hiddenTagIds = new Set(arr(tags).filter((t) => c.hiddenTags.has(lc(t.label))).map((t) => t.id));
    const profName = new Map(arr(profiles).map((p) => [p.id, p.name]));
    const hiddenProfIds = new Set(arr(profiles).filter((p) => c.hiddenProfiles.has(lc(p.name))).map((p) => p.id));
    const isHidden = (s) => arr(s.tags).some((t) => hiddenTagIds.has(t)) || hiddenProfIds.has(s.qualityProfileId) || c.hiddenRoots.some((r) => under(s.path, r) || under(s.rootFolderPath, r));
    const series = arr(all).filter((s) => !isHidden(s));
    const byId = new Map(series.map((s) => [s.id, s]));
    const hiddenTexts = [...c.hiddenTags, ...[...c.hiddenProfiles], ...c.hiddenRoots.map((r) => normPath(r).toLowerCase()), ...arr(all).filter(isHidden).flatMap((s) => [s.title, s.path, s.titleSlug].filter(Boolean).map(lc))].filter((s) => s.length >= 3);
    return {
      cfg: c, series, byId, hiddenCount: arr(all).length - series.length,
      tagLabel: (id) => tagLabel.get(id), visibleTags: arr(tags).filter((t) => !hiddenTagIds.has(t.id)), profName: (id) => profName.get(id),
      visibleProfiles: arr(profiles).filter((p) => !hiddenProfIds.has(p.id)), hiddenProfIds, hiddenTagIds,
      visibleRoot: (p) => !c.hiddenRoots.some((r) => under(p, r)),
      /** health / error texts that mention a hidden series / tag / profile / folder are replaced as a whole */
      safeText: (s) => { const t = lc(s); return hiddenTexts.some((h) => t.includes(h)) ? '[message hidden]' : scrub(s); },
    };
  }
  const seriesOf = async (id) => { const w = await world(); const s = w.byId.get(id); if (!s) throw notFound(); return { w, s }; };

  return {
    cfg, world, seriesOf, get,
    status: () => get('/api/v3/system/status'),
    health: () => get('/api/v3/health'),
    episodes: (seriesId) => get('/api/v3/episode', { seriesId }),
    episode: (id) => get(`/api/v3/episode/${id}`),
    episodeFiles: (seriesId) => get('/api/v3/episodefile', { seriesId }),
    calendar: (start, end, unmonitored) => get('/api/v3/calendar', { start, end, unmonitored: unmonitored ? 'true' : 'false' }),
    /** every record of a paged route (wanted / queue / history / blocklist), newest first, at most `maxPages` pages of 250 */
    async paged(path, query = {}, maxPages = 12) {
      const rows = []; let total = 0;
      for (let page = 1; page <= maxPages; page += 1) {
        const r = await get(path, { ...query, page, pageSize: 250 });
        const recs = arr(r && r.records); total = (r && r.totalRecords) || 0; rows.push(...recs);
        if (rows.length >= total || !recs.length) break;
      }
      return { rows, total, truncated: rows.length < total };
    },
    indexers: () => get('/api/v3/indexer'), downloadClients: () => get('/api/v3/downloadclient'), customFormats: () => get('/api/v3/customformat'), rootFolders: () => get('/api/v3/rootfolder'),
  };
}

module.exports = { createClient, v, fail, bad, notFound, arr, cap, lc, scrub, redactPath, under, normPath };
