'use strict';
/**
 * Sonarr AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Adding / editing / deleting series, searches, commands (refresh, rename, backup), indexer and download-client changes
 * belong to the Pro package (separate; user confirmation there; v1's sonarr.addSeries / deleteSeries / runCommand moved there). Built against Sonarr 4.0.20 (API v3) - Deep Research round; every route was called live (curl-verify file).
 * ISOLATION: Sonarr has ONE all-powerful API key and no roles. The operator lists SONARR_HIDDEN_TAGS / SONARR_HIDDEN_QUALITY_PROFILES / SONARR_HIDDEN_ROOT_FOLDERS hide series completely: lists, counts, aggregates,
 * calendar, wanted, queue, history, blocklist and health texts; by id a hidden series answers 404 like a missing one. Search and filters work only on visible fields (title / network, and filter values that are visible).
 * NOT offered (internet or secrets): lookup (metadata providers), release search / indexer test, commands, configuration, indexer / client / notification settings, logs, backups, file system browsing.
 */
const { v, bad, arr, cap, lc, scrub, redactPath, notFound } = require('./services/sonarrApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const S = {
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def, max = 100) => ({ type: 'integer', description: `rows per page (default ${def}, max ${max})` }),
  seriesId: { type: 'integer', description: 'series id as listSeries returns it (Sonarr internal id, not the TVDB id)' },
};
const quality = (q) => (q && q.quality && q.quality.name) || undefined;
const langs = (l) => arr(l).map((x) => x && x.name).filter(Boolean);
const day = (d) => (typeof d === 'string' ? d.slice(0, 10) : undefined);

function tools(api) {
  const T = [];
  const add = (def, handler) => T.push({
    ...def,
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(def.input_schema.properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const req = (p, k) => { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; };
  const paging = (p, def = 25) => ({ page: intIn(p, 'page', 1, 1, 100000), size: intIn(p, 'page_size', def, 1, 100) });
  const slice = (rows, { page, size }) => rows.slice((page - 1) * size, page * size);
  const shape = (rows, pg, key, extra = {}) => ({ page: pg.page, page_size: pg.size, total: rows.length, count: slice(rows, pg).length, ...extra, [key]: slice(rows, pg) });
  const opt = (p, k, max = 100) => (p[k] !== undefined && p[k] !== null && p[k] !== '' ? v.text(p[k], k, max) : null);

  const stats = (s) => s.statistics || {};
  const summary = (w) => (s) => {
    const st = stats(s);
    return {
      id: s.id, title: s.title, year: s.year || undefined, status: s.status, monitored: !!s.monitored, network: s.network || undefined, series_type: s.seriesType,
      quality_profile: w.profName(s.qualityProfileId), tags: arr(s.tags).map((t) => w.tagLabel(t)).filter(Boolean),
      seasons: st.seasonCount, episodes_aired: st.episodeCount, episodes_with_file: st.episodeFileCount, episodes_total: st.totalEpisodeCount, size_on_disk: st.sizeOnDisk,
      percent_complete: typeof st.percentOfEpisodes === 'number' ? Math.round(st.percentOfEpisodes * 10) / 10 : undefined,
      previous_airing: day(s.previousAiring), next_airing: day(s.nextAiring), tvdb_id: s.tvdbId || undefined, imdb_id: s.imdbId || undefined,
    };
  };
  const episodeRow = (e) => ({ id: e.id, series_id: e.seriesId, season: e.seasonNumber, episode: e.episodeNumber, title: e.title, air_date: e.airDate, has_file: !!e.hasFile, monitored: !!e.monitored, runtime: e.runtime || undefined, finale: e.finaleType || undefined });
  const fileRow = (f) => ({
    id: f.id, season: f.seasonNumber, file: redactPath(f.relativePath), size: f.size, quality: quality(f.quality), release_group: f.releaseGroup || undefined, languages: langs(f.languages), scene_name: f.sceneName || undefined, date_added: f.dateAdded,
    video: f.mediaInfo ? { codec: f.mediaInfo.videoCodec || f.mediaInfo.videoFormat, resolution: f.mediaInfo.resolution || (f.mediaInfo.width ? `${f.mediaInfo.width}x${f.mediaInfo.height}` : undefined), audio: f.mediaInfo.audioCodec || f.mediaInfo.audioFormat, audio_channels: f.mediaInfo.audioChannels, run_time: f.mediaInfo.runTime, subtitles: f.mediaInfo.subtitles } : undefined,
  });

  const wanted = (route) => async (p) => {
    const pg = paging(p); const w = await api.world(); const r = await api.paged(`/api/v3/wanted/${route}`, { monitored: 'true' });
    const rows = r.rows.filter((e) => w.byId.has(e.seriesId)).sort((a, b) => String(b.airDateUtc).localeCompare(String(a.airDateUtc)));
    return shape(rows.map((e) => ({ ...episodeRow(e), series_title: w.byId.get(e.seriesId).title, air_date_utc: e.airDateUtc })), pg, 'episodes', { truncated: r.truncated || undefined });
  };
  const EVENTS = ['grabbed', 'seriesFolderImported', 'downloadFolderImported', 'downloadFailed', 'episodeFileDeleted', 'episodeFileRenamed', 'downloadIgnored'];

  add({
    name: 'sonarr.getServerInfo',
    description: "Check that Sonarr answers and report its name, version, branch, runtime and operating system, plus how many series the operator hide-list leaves visible. (Paths, API key, authentication and update settings are not returned.)",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const [st, w] = await Promise.all([api.status(), api.world()]);
    return { reachable: true, app: st.appName, instance_name: st.instanceName, version: st.version, branch: st.branch, runtime: `${st.runtimeName || ''} ${st.runtimeVersion || ''}`.trim(), os: st.osName, start_time: st.startTime, database: st.databaseType, series_visible: w.series.length };
  });

  add({
    name: 'sonarr.getStatusSummary',
    description: "Library summary computed from the visible series: series count (monitored, continuing, ended), episodes aired and on disk, missing aired monitored episodes, size on disk, and counts per quality profile and per tag.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const w = await api.world(); let eps = 0; let files = 0; let size = 0; let missing = 0; const prof = {}; const tag = {};
    for (const s of w.series) {
      const st = stats(s); eps += st.episodeCount || 0; files += st.episodeFileCount || 0; size += st.sizeOnDisk || 0; if (s.monitored) missing += Math.max(0, (st.episodeCount || 0) - (st.episodeFileCount || 0));
      const pn = w.profName(s.qualityProfileId) || '(none)'; prof[pn] = (prof[pn] || 0) + 1;
      for (const t of arr(s.tags)) { const l = w.tagLabel(t); if (l) tag[l] = (tag[l] || 0) + 1; }
    }
    return {
      series: w.series.length, monitored: w.series.filter((s) => s.monitored).length, continuing: w.series.filter((s) => s.status === 'continuing').length, ended: w.series.filter((s) => s.status === 'ended').length,
      episodes_aired: eps, episodes_with_file: files, missing_estimate: missing, size_on_disk: size,
      by_quality_profile: Object.entries(prof).map(([name, series]) => ({ name, series })).sort((a, b) => a.name.localeCompare(b.name)), by_tag: Object.entries(tag).map(([label, series]) => ({ label, series })).sort((a, b) => a.label.localeCompare(b.label)),
    };
  });

  add({
    name: 'sonarr.listSeries',
    description: "List the series the operator allows, in pages, by title: status, monitored, quality profile, tags, episode counts, size and next airing. Optional filters: monitored, status (continuing / ended), tag label, quality profile name, root folder path.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "monitored": {
          "type": "boolean",
          "description": "only monitored (true) or only unmonitored (false) series"
        },
        "status": {
          "type": "string",
          "enum": [
            "continuing",
            "ended",
            "upcoming",
            "deleted"
          ],
          "description": "series status"
        },
        "tag": {
          "type": "string",
          "description": "only series with this tag label"
        },
        "quality_profile": {
          "type": "string",
          "description": "only series with this quality profile name"
        },
        "root_folder": {
          "type": "string",
          "description": "only series stored under this root folder path"
        },
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, async (p) => {
      const pg = paging(p); const w = await api.world(); let rows = w.series;
      if (p.monitored !== undefined && p.monitored !== null && p.monitored !== '') { const m = v.bool(p.monitored, 'monitored'); rows = rows.filter((s) => !!s.monitored === m); }
      if (p.status) { const st = v.oneOf(p.status, 'status', ['continuing', 'ended', 'upcoming', 'deleted']); rows = rows.filter((s) => s.status === st); }
      const tg = opt(p, 'tag', 100); if (tg !== null) { const hit = w.visibleTags.find((t) => lc(t.label) === lc(tg)); rows = hit ? rows.filter((s) => arr(s.tags).includes(hit.id)) : []; }
      const qp = opt(p, 'quality_profile', 100); if (qp !== null) { const hit = w.visibleProfiles.find((x) => lc(x.name) === lc(qp)); rows = hit ? rows.filter((s) => s.qualityProfileId === hit.id) : []; }
      const rf = opt(p, 'root_folder', 300); if (rf !== null) { const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); rows = w.visibleRoot(rf) ? rows.filter((s) => norm(s.path).startsWith(norm(rf) + '/')) : []; }
      rows = [...rows].sort((a, b) => String(a.sortTitle || a.title).localeCompare(String(b.sortTitle || b.title)));
      return shape(rows.map(summary(w)), pg, 'series');
    });

  add({
    name: 'sonarr.searchSeries',
    description: "Find series in the library whose title or network contains the text (case-insensitive, plain text), in pages. This searches the library only - it never asks an online metadata provider.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "text to look for (1-100 characters)"
        },
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [
        "query"
      ],
      "additionalProperties": false
    },
  }, async (p) => {
      const q = lc(v.text(req(p, 'query'), 'query', 100)); const pg = paging(p); const w = await api.world();
      return shape(w.series.filter((s) => [s.title, s.sortTitle, s.network].some((f) => lc(f).includes(q))).map(summary(w)), pg, 'series');
    });

  add({
    name: 'sonarr.getSeries',
    description: "One series by id: overview, status, network, runtime, genres, ratings, quality profile, tags, folder, per-season episode statistics, first / last / next airing. A hidden or unknown id answers not found.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "series_id": {
          "type": "integer",
          "description": "series id as listSeries returns it (Sonarr internal id, not the TVDB id)"
        }
      },
      "required": [
        "series_id"
      ],
      "additionalProperties": false
    },
  }, async (p) => {
      const id = v.int(req(p, 'series_id'), 'series_id', 1, 999999999); const { w, s } = await api.seriesOf(id);
      return {
        series: {
          ...summary(w)(s), overview: cap(s.overview || '', 2000) || undefined, original_language: s.originalLanguage && s.originalLanguage.name, genres: arr(s.genres), certification: s.certification || undefined, runtime_minutes: s.runtime || undefined, first_aired: day(s.firstAired), last_aired: day(s.lastAired),
          ratings: s.ratings ? { value: s.ratings.value, votes: s.ratings.votes } : undefined, folder: redactPath(s.path), season_folder: !!s.seasonFolder, added: s.added,
          season_list: arr(s.seasons).map((x) => ({ season: x.seasonNumber, monitored: !!x.monitored, episodes_with_file: x.statistics && x.statistics.episodeFileCount, episodes_aired: x.statistics && x.statistics.episodeCount, episodes_total: x.statistics && x.statistics.totalEpisodeCount, size_on_disk: x.statistics && x.statistics.sizeOnDisk, next_airing: x.statistics && day(x.statistics.nextAiring) })),
        },
      };
    });

  add({
    name: 'sonarr.listEpisodes',
    description: "The episodes of one series (optionally one season), in pages: season, episode, title, air date, monitored and whether a file exists.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "series_id": {
          "type": "integer",
          "description": "series id as listSeries returns it (Sonarr internal id, not the TVDB id)"
        },
        "season": {
          "type": "integer",
          "description": "only this season number (0 = specials)"
        },
        "only_missing": {
          "type": "boolean",
          "description": "only episodes without a file"
        },
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 50, max 100)"
        }
      },
      "required": [
        "series_id"
      ],
      "additionalProperties": false
    },
  }, async (p) => {
      const id = v.int(req(p, 'series_id'), 'series_id', 1, 999999999); const pg = paging(p, 50);
      const sn = p.season !== undefined && p.season !== null && p.season !== '' ? v.int(p.season, 'season', 0, 1000) : null;
      const om = p.only_missing !== undefined && p.only_missing !== null && p.only_missing !== '' ? v.bool(p.only_missing, 'only_missing') : false;
      await api.seriesOf(id);
      let rows = arr(await api.episodes(id));
      if (sn !== null) rows = rows.filter((e) => e.seasonNumber === sn);
      if (om) rows = rows.filter((e) => !e.hasFile);
      rows = [...rows].sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
      return shape(rows.map(episodeRow), pg, 'episodes', { series_id: id });
    });

  add({
    name: 'sonarr.getEpisode',
    description: "One episode by id with its overview, air date and, when a file exists, the file (name, size, quality, release group, languages). A hidden or unknown id answers not found.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "episode_id": {
          "type": "integer",
          "description": "episode id as listEpisodes returns it"
        }
      },
      "required": [
        "episode_id"
      ],
      "additionalProperties": false
    },
  }, async (p) => {
    const id = v.int(req(p, 'episode_id'), 'episode_id', 1, 999999999); const w = await api.world();
    const e = await api.episode(id); if (!w.byId.has(e.seriesId)) throw notFound();
    return { episode: { ...episodeRow(e), series_title: w.byId.get(e.seriesId).title, overview: cap(e.overview || '', 2000) || undefined, air_date_utc: e.airDateUtc, file: e.episodeFile ? fileRow(e.episodeFile) : undefined } };
  });

  add({
    name: 'sonarr.listEpisodeFiles',
    description: "The media files of one series: file name relative to the series folder, size, quality, release group, languages and basic video / audio details.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "series_id": {
          "type": "integer",
          "description": "series id as listSeries returns it (Sonarr internal id, not the TVDB id)"
        },
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 50, max 100)"
        }
      },
      "required": [
        "series_id"
      ],
      "additionalProperties": false
    },
  }, async (p) => {
    const id = v.int(req(p, 'series_id'), 'series_id', 1, 999999999); const pg = paging(p, 50); await api.seriesOf(id);
    const rows = arr(await api.episodeFiles(id)).sort((a, b) => a.seasonNumber - b.seasonNumber || String(a.relativePath).localeCompare(String(b.relativePath)));
    return shape(rows.map(fileRow), pg, 'files', { series_id: id, total_size: rows.reduce((n, f) => n + (f.size || 0), 0) });
  });

  add({
    name: 'sonarr.getCalendar',
    description: "Episodes airing between two dates (default today to 14 days ahead, at most 90 days), oldest first, from the visible series only.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "start": {
          "type": "string",
          "description": "first day, YYYY-MM-DD (default today)"
        },
        "end": {
          "type": "string",
          "description": "last day, YYYY-MM-DD (default start + 14 days; at most 90 days after start)"
        },
        "include_unmonitored": {
          "type": "boolean",
          "description": "also unmonitored episodes (default false)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, async (p) => {
      const start = p.start ? v.date(p.start, 'start') : new Date().toISOString().slice(0, 10);
      const end = p.end ? v.date(p.end, 'end') : new Date(Date.parse(start + 'T00:00:00Z') + 14 * 864e5).toISOString().slice(0, 10);
      const span = (Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 864e5; if (span < 0 || span > 90) throw bad('end must be on or after start and at most 90 days later');
      const inc = p.include_unmonitored !== undefined && p.include_unmonitored !== null && p.include_unmonitored !== '' ? v.bool(p.include_unmonitored, 'include_unmonitored') : false;
      const w = await api.world(); const rows = arr(await api.calendar(start, end, inc)).filter((e) => w.byId.has(e.seriesId)).sort((a, b) => String(a.airDateUtc).localeCompare(String(b.airDateUtc)));
      return { start, end, count: rows.length, episodes: rows.slice(0, 200).map((e) => ({ ...episodeRow(e), series_title: w.byId.get(e.seriesId).title, air_date_utc: e.airDateUtc })) };
    });

  add({
    name: 'sonarr.listMissingEpisodes',
    description: "Monitored episodes that have aired and have no file, newest first, in pages. Counted from the visible series only.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, wanted('missing'));

  add({
    name: 'sonarr.listCutoffUnmetEpisodes',
    description: "Episodes that have a file below the quality cutoff of their profile (upgrade wanted), newest first, in pages. Counted from the visible series only.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, wanted('cutoff'));

  add({
    name: 'sonarr.getQueue',
    description: "The current download queue of the visible series: title, status, progress, size left, time left, protocol and any warning (scrubbed). Output paths and download client addresses are not returned.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, async (p) => {
    const pg = paging(p); const w = await api.world(); const r = await api.paged('/api/v3/queue', { includeSeries: 'false', includeEpisode: 'false' });
    const rows = r.rows.filter((q) => w.byId.has(q.seriesId)).map((q) => ({
      id: q.id, series_id: q.seriesId, series_title: w.byId.get(q.seriesId).title, episode_id: q.episodeId, season: q.seasonNumber, title: scrub(q.title), status: q.status, tracked_state: q.trackedDownloadState, tracked_status: q.trackedDownloadStatus, protocol: q.protocol,
      quality: quality(q.quality), size: q.size, size_left: q.sizeleft, time_left: q.timeleft, estimated_completion: q.estimatedCompletionTime, indexer: q.indexer, download_client: q.downloadClient,
      messages: arr(q.statusMessages).flatMap((m) => arr(m.messages).map((x) => w.safeText(x))).slice(0, 5), error: q.errorMessage ? w.safeText(q.errorMessage) : undefined,
    }));
    return shape(rows, pg, 'queue');
  });

  add({
    name: 'sonarr.getHistory',
    description: "Activity history of the visible series, newest first, in pages: event (grabbed, imported, failed, deleted ...), release name, quality, date. Optional filters: series id, event type. Download client ids, indexer URLs and file paths are not returned.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "series_id": {
          "type": "integer",
          "description": "series id as listSeries returns it (Sonarr internal id, not the TVDB id)"
        },
        "event_type": {
          "type": "string",
          "enum": [
            "grabbed",
            "seriesFolderImported",
            "downloadFolderImported",
            "downloadFailed",
            "episodeFileDeleted",
            "episodeFileRenamed",
            "downloadIgnored"
          ],
          "description": "only this event type"
        },
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, async (p) => {
      const pg = paging(p); let sid = null;
      if (p.series_id !== undefined && p.series_id !== null && p.series_id !== '') sid = v.int(p.series_id, 'series_id', 1, 999999999);
      const ev = p.event_type ? v.oneOf(p.event_type, 'event_type', EVENTS) : null;
      const w = await api.world(); if (sid !== null && !w.byId.has(sid)) return shape([], pg, 'history');
      const r = await api.paged('/api/v3/history', sid ? { seriesIds: sid } : {});
      const rows = r.rows.filter((h) => w.byId.has(h.seriesId) && (!ev || h.eventType === ev)).map((h) => ({ id: h.id, event: h.eventType, date: h.date, series_id: h.seriesId, series_title: w.byId.get(h.seriesId).title, episode_id: h.episodeId, release: scrub(h.sourceTitle), quality: quality(h.quality), languages: langs(h.languages) }));
      return shape(rows, pg, 'history', { truncated: r.truncated || undefined });
    });

  add({
    name: 'sonarr.listBlocklist',
    description: "Releases Sonarr will not grab again (blocklist) for the visible series, newest first, in pages: release name, reason message (scrubbed), quality, indexer name, protocol, date.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {
        "page": {
          "type": "integer",
          "description": "page number, 1-based (default 1)"
        },
        "page_size": {
          "type": "integer",
          "description": "rows per page (default 25, max 100)"
        }
      },
      "required": [],
      "additionalProperties": false
    },
  }, async (p) => {
    const pg = paging(p); const w = await api.world(); const r = await api.paged('/api/v3/blocklist');
    const rows = r.rows.filter((b) => w.byId.has(b.seriesId)).map((b) => ({ id: b.id, series_id: b.seriesId, series_title: w.byId.get(b.seriesId).title, release: scrub(b.sourceTitle), quality: quality(b.quality), indexer: b.indexer || undefined, protocol: b.protocol, message: b.message ? w.safeText(b.message) : undefined, date: b.date, size: b.size }));
    return shape(rows, pg, 'blocklist');
  });

  add({
    name: 'sonarr.listQualityProfiles',
    description: "The quality profiles the operator allows: name, whether upgrades are allowed, the cutoff quality and the qualities that are accepted, plus how many visible series use each.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const w = await api.world(); const flat = (items) => arr(items).flatMap((i) => (i.items && i.items.length ? flat(i.items) : [{ id: i.quality && i.quality.id, name: i.quality && i.quality.name, allowed: !!i.allowed }]));
    const uses = {}; for (const s of w.series) uses[s.qualityProfileId] = (uses[s.qualityProfileId] || 0) + 1;
    return { count: w.visibleProfiles.length, profiles: w.visibleProfiles.map((x) => { const f = flat(x.items); const cut = f.find((q) => q.id === x.cutoff); return { id: x.id, name: x.name, upgrade_allowed: !!x.upgradeAllowed, cutoff: (cut && cut.name) || (arr(x.items).find((g) => g.id === x.cutoff) || {}).name, allowed_qualities: f.filter((q) => q.allowed).map((q) => q.name), series: uses[x.id] || 0 }; }) };
  });

  add({
    name: 'sonarr.listTags',
    description: "The tags the operator allows with the number of visible series that carry each.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const w = await api.world(); const n = {}; for (const s of w.series) for (const t of arr(s.tags)) n[t] = (n[t] || 0) + 1;
    return { count: w.visibleTags.length, tags: w.visibleTags.map((t) => ({ id: t.id, label: t.label, series: n[t.id] || 0 })).sort((a, b) => a.label.localeCompare(b.label)) };
  });

  add({
    name: 'sonarr.listRootFolders',
    description: "The root folders where series are stored (folders on the operator hide-list are left out): path, whether it is accessible, free space and how many visible series live in it.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const w = await api.world(); const rf = arr(await api.rootFolders()).filter((r) => w.visibleRoot(r.path));
    const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return { count: rf.length, root_folders: rf.map((r) => ({ id: r.id, path: redactPath(r.path), accessible: !!r.accessible, free_space: r.freeSpace, series: w.series.filter((s) => norm(s.path).startsWith(norm(r.path) + '/')).length })) };
  });

  add({
    name: 'sonarr.getHealth',
    description: "Sonarr health checks (warnings and errors such as missing download client, indexer problems, disk space): source, level and a scrubbed message. A message that names a hidden series, tag or folder is replaced.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const w = await api.world(); const h = arr(await api.health());
    return { count: h.length, issues: h.map((x) => ({ source: x.source, level: x.type, message: w.safeText(x.message) })) };
  });

  add({
    name: 'sonarr.listIndexers',
    description: "The indexers Sonarr is set up with: name, kind, protocol, which of RSS / automatic search / interactive search are on, priority. Their addresses, API keys and other settings are never returned.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const r = arr(await api.indexers());
    return { count: r.length, indexers: r.map((i) => ({ id: i.id, name: i.name, implementation: i.implementation, protocol: i.protocol, rss: !!i.enableRss, automatic_search: !!i.enableAutomaticSearch, interactive_search: !!i.enableInteractiveSearch, priority: i.priority })) };
  });

  add({
    name: 'sonarr.listDownloadClients',
    description: "The download clients Sonarr is set up with: name, kind, protocol, enabled, priority. Hosts, ports, passwords and API keys are never returned.",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const r = arr(await api.downloadClients());
    return { count: r.length, download_clients: r.map((c) => ({ id: c.id, name: c.name, implementation: c.implementation, protocol: c.protocol, enabled: !!c.enable, priority: c.priority })) };
  });

  add({
    name: 'sonarr.listCustomFormats',
    description: "The custom formats defined in Sonarr (id and name only).",
    required_scope: 'read',
    input_schema: {
      "type": "object",
      "properties": {},
      "required": [],
      "additionalProperties": false
    },
  }, async () => {
    const r = arr(await api.customFormats());
    return { count: r.length, custom_formats: r.map((c) => ({ id: c.id, name: c.name })) };
  });

  return T;
}

module.exports = { tools };
