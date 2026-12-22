# Performance and source coverage

Yastream waits for **all selected providers that support the requested ID**. It starts them concurrently and returns their results in provider order, including late arrivals. A job notice or rate-limit message is not a playable link. There is no timer triggered by finding a source.

## Request handling

- Concurrent requests with the same resource, content ID, episode and relevant options share one operation per server process. Provider eligibility is checked first. Stream keys include a digest of credentials, proxy settings and IP scope. Provider results keep the original ID namespace, so a TMDB number and the same TVDB number cannot collide.
- A complete stream or subtitle list can be cached for up to 30 minutes. The earliest source expiry, recognized signed URL expiry and remaining database validity can shorten that window. Each hit reports the time left. A missing provider, failed lookup or job notice prevents caching the whole list. Successful providers remain reusable. A successful search with a verified empty result can be held for 30 seconds.
- Yastream rechecks signed links after the last provider finishes. It recognizes Unix timestamps in `expires`, `Expires`, `expire` and `exp`, including links inside MediaFlow and subtitle URLs. Opaque signatures rely on the provider's cache lifetime.
- Streams containing credentials or IP-bound settings and catalogs with custom poster templates use `private, no-store`. Incomplete stream and subtitle responses use `no-store`.
- Expired direct links need a valid public HLS playlist or a bounded video byte-range response. Failed checks fall back to provider resolution. Hoster and TorBox links use their own resolution paths.
- Optional stream information can arrive on a later request. Yastream reuses matching playlists, includes available information immediately and limits the cache lifetime of a response awaiting more details to 15 seconds. The subprocess queue has two workers and 24 waiting places. Protected KissKH subtitle bodies load when a track is selected.

## Catalogs and TMDB

With built-in artwork and native metadata enabled, an uncached page can return provider cards immediately. A bounded queue prepares new artwork and mappings, then replaces the page in one step. With native metadata disabled, the first response waits for the required IMDb IDs. A custom poster template keeps its URL and redirect validation on the request path.

For 20 distinct KissKH series split across two lists, the offline fixtures check the following counts. They assume successful first-pass matches, empty caches and no manual overrides. The counts exclude client image downloads.

| Cold page | List calls before reply | TMDB searches before reply | ID calls before reply | Work deferred |
| --- | ---: | ---: | ---: | --- |
| Native metadata, built-in artwork | 2 | 0 | 0 | 20 searches and up to 20 poster checks |
| IMDb metadata, built-in artwork | 2 | 20 | 20 | Up to 20 poster checks |
| Fresh rendered page | 0 | 0 | 0 | None |

These are request counts from controlled fixtures. They do not predict production latency. The previous cold path could wait for 62 calls, including a full TMDB detail request per title.

Search previews preserve localized and original titles. Known IDs skip title search. Only missing IMDb mappings need [external IDs](https://developer.themoviedb.org/reference/tv-series-external-ids). [Find](https://developer.themoviedb.org/reference/find-by-id) resolves IMDb and TVDB series IDs. TVDB movies and unmatched series use the TVDB fallback when configured. Detail pages can [append](https://developer.themoviedb.org/docs/append-to-response) art and IDs. Image sizes come from [configuration](https://developer.themoviedb.org/reference/configuration-details) with per-asset defaults.

Prepared pages refresh after one hour. A stale hit starts one refresh and immediately returns the saved page. An unsuccessful refresh leaves the previous page usable until its four-hour expiration. Initial artwork has a client lifetime of at most 30 seconds and becomes eligible for another refresh after a minute.

With PostgreSQL enabled, Yastream batches mapping lookups and writes by page. It saves a mapping only when the parent ID is confirmed. A failed cache read falls back to provider resolution. No schema migration is required.

## Configuration

Set these options in the server environment and restart the process after a change.

| Variable | Default | Effect |
| --- | --- | --- |
| `CATALOG_LAZY_ENRICHMENT` | `true` | Set to `false` to wait for enriched catalog cards. |
| `WARM_CACHE` | `true` | Stagger up to four public first pages at startup and every 61 minutes. Also refresh TMDB image configuration. Searches and custom templates are excluded. |
| `TMDB_CONCURRENCY` | `5` | Maximum simultaneous TMDB HTTP attempts per process. Foreground work has priority. HTTP 429 pauses new attempts according to Retry-After. |
| `TMDB_SYNC_CHANGES` | `false` | With PostgreSQL enabled, check movie and TV changes daily. Mark matching local records stale and refresh on demand. Leave off for small caches. |
| `PROVIDER_TIMEOUT_MS` | `0` | Zero keeps existing per-request HTTP limits. A positive value imposes an independent time budget on each provider operation, including retries. Slow sources may be omitted when enabled. |
| `PROVIDER_CIRCUIT_BREAKER` | `false` | After five consecutive transient failures for one provider operation, pause new calls for 30 seconds. Allow a single recovery request. Cached successes stay available. |
| `PREFETCH_NEXT_EPISODE` | `false` | Allow one speculative AsianTV metadata request for a known next episode. No mirror fetch, playback URL, subtitle body, probe, download or recursive prefetch. Other providers do not expose an equivalent safe lookup. |

Background writes use two workers and up to 100 waiting tasks. They run parent writes before dependent writes. Queues are in memory. An overload or forced shutdown can drop optional cache updates. Normal shutdown allows up to five seconds to drain background work before closing PostgreSQL. The durable MKVDrama job flow remains separate.

## Verify changes

The pull request workflow runs `bun run typecheck` and `bun run test:e2e:offline`. The latter uses mocked providers and persistence. It includes a late provider, shared misses, private response isolation, request counts, stale page refresh, failed DB writes, bounded validation, playlist reuse, rate limits and subtitle selection.

For monitoring, enable `PROMETHEUS_ENABLED`, set `METRICS_TOKEN` and scrape `/metrics` with that bearer token. Metric names use the sanitized display name as their prefix. Compare p50 and p95 for `resource_duration_seconds` by resource and cache state. For streams, compare `first_stream_seconds` with `stream_wait_seconds` and track `stream_provider_count` and `stream_responses_total` together. The wait histogram measures the delay after the first URL on the same request.

Watch `provider_duration_seconds`, `upstream_requests_total`, `cache_events_total` and `background_tasks_total` for retries, queue drops and provider health. Prefetch records `requested` and `used` events under the `prefetch` cache family. Leave optional limits off if provider coverage falls and disable prefetch if the extra requests are rarely reused.
