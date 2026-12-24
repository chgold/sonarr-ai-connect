# Sonarr AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a self-hosted [Sonarr](https://sonarr.tv) (v4) TV library through its REST API v3.
Free core = **21 read-only tools** (`sonarr.*`): server info, library summary, series (list, search, one), episodes, episode files, calendar, missing and cutoff-unmet episodes, queue, history, blocklist, quality profiles, tags, root folders, health, indexers and download clients (names only), custom formats.
Adding / editing / deleting series, searches, refresh / rename commands, indexer tests and online lookups belong to the Pro package (user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Upstream: **Sonarr has ONE all-powerful API key** (no read-only role). The sidecar sends GET only, to a fixed allow-list of 18 route shapes, final URL re-checked, redirects refused, answers size-capped, timeouts. No tool takes a URL. The key stays in memory (header `X-Api-Key` only).
- Never requested: `/command`, `/series/lookup`, `/release`, `/update` and indexer tests (they reach the internet), `/config/*` (the host config carries the API key), `/log`, `/backup`, `/filesystem`, `/manualimport`, notification / indexer / download client settings.
- **Hide-lists (operator):** `SONARR_HIDDEN_TAGS` (tag labels), `SONARR_HIDDEN_QUALITY_PROFILES` (profile names), `SONARR_HIDDEN_ROOT_FOLDERS` (folder paths). Series matching any of them vanish from every list, count, aggregate (computed by the sidecar - Sonarr's own totals include hidden series), calendar, wanted, queue, history, blocklist and health message; by id they answer 404 like a missing series. Filters on hidden values answer like unknown values.
- Scrubbed: URLs are cut to `scheme://host/[redacted]`, token / key / password pairs blanked, user names in `/home/<user>` paths replaced.

## Run
```
SONARR_URL=http://127.0.0.1:8989 SONARR_API_KEY=... [SONARR_HIDDEN_TAGS=private] [SONARR_HIDDEN_QUALITY_PROFILES=...] [SONARR_HIDDEN_ROOT_FOLDERS=/media/private] SERVIO_PUBLIC_URL=https://your-host/sidecars/sonarr-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3133`. `npm test` runs the unit tests against a fake Sonarr.
