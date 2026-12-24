'use strict';
/**
 * Sonarr AI Connect - Servio sidecar for Sonarr v4 (TV series PVR), over its REST API v3.
 *
 * 2.0.0 is a rewrite (Deep Research round 500, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could use Sonarr's ONE all-powerful API key: add / delete series, run searches and commands),
 * listened on 0.0.0.0 and sent the key's full power through the free package. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/sonarrApi.js - GET only, fixed path allow-list, final URL re-checked, timeouts, size caps, scrubbing, the API key in memory only, operator hide-lists (tag / quality profile / root folder);
 *   - core = 21 READ tools (src/tools.js). Everything that writes or reaches the internet (add / edit / delete series, search + refresh + rename commands, indexer tests, metadata lookup): Pro. No tool takes a URL.
 * Run: SONARR_URL=... SONARR_API_KEY=... [SONARR_HIDDEN_TAGS=a,b] [SONARR_HIDDEN_QUALITY_PROFILES=x] [SONARR_HIDDEN_ROOT_FOLDERS=/media/private] SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-3133})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/sonarrApi');
const { tools } = require('./tools');

const PORT = 3133;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'sonarr-ai-connect',
    name: 'Sonarr AI Connect',
    version: require('../package.json').version,
    description: 'Sonarr TV library (series, episodes, files, calendar, wanted, queue, history, profiles, tags) as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Sonarr AI Connect' });
}

module.exports = { createApp };
