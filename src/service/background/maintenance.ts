import type { ContentType } from "@stremio-addon/sdk";
import { expireChangedContent } from "../../db/queries.js";
import { buildCatalogHandler } from "../../lib/addon.js";
import { buildManifest } from "../../lib/manifest.js";
import type { ContentDetail } from "../../source/meta.js";
import { tmdb } from "../../source/tmdb.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { ENV } from "../../utils/env.js";
import { enrichment, speculative } from "./queue.js";

async function syncChanges() {
  const expired = new Set<string>();
  try {
    for (const type of ["movie", "series"] as const) {
      let pages = 1;
      for (let page = 1; page <= pages; page++) {
        const response = await tmdb.changes(type, page);
        if (!Array.isArray(response.results) || !response.results.length) break;
        pages = Math.min(500, response.total_pages);
        const affected = await expireChangedContent(
          type,
          response.results.map((entry) => String(entry.id)),
        );
        for (const row of affected) {
          if (!row.tmdbId) continue;
          tmdb.invalidate(Number(row.tmdbId), type);
          expired.add(`${type}:${row.tmdbId}`);
        }
      }
    }
  } finally {
    if (expired.size) {
      cache.invalidate((key, value) => {
        const detail = key.startsWith("mapping:")
          ? (value as { detail: ContentDetail }).detail
          : key.startsWith("content:")
            ? (value as ContentDetail)
            : undefined;
        return Boolean(
          detail?.tmdbId && expired.has(`${detail.type}:${detail.tmdbId}`),
        );
      });
    }
  }
}

export function startMaintenance() {
  const timers: ReturnType<typeof setTimeout>[] = [];
  let stopped = false;
  function schedule(start: number, period: number, run: () => void) {
    const index = timers.length;
    const scheduleNext = (delay: number) => {
      const timer = setTimeout(() => {
        if (stopped) return;
        run();
        scheduleNext(period);
      }, delay);
      timer.unref?.();
      timers[index] = timer;
    };
    scheduleNext(start);
  }
  if (ENV.WARM_CACHE) {
    schedule(0, TTL_MS.content, () => {
      enrichment.enqueue("refresh", "configuration", () =>
        tmdb.warmConfiguration(),
      );
    });
    const catalogs = buildManifest()
      .catalogs.filter(
        (catalog) => !catalog.id.toLowerCase().includes("search"),
      )
      .slice(0, 4);
    catalogs.forEach((catalog, index) => {
      schedule(index * 5_000, 61 * 60_000, () => {
        enrichment.enqueue("refresh", `warm:${catalog.id}`, () =>
          buildCatalogHandler({
            type: catalog.type as ContentType,
            id: catalog.id,
            extra: {},
            config: {},
          }),
        );
      });
    });
  }
  if (ENV.TMDB_SYNC_CHANGES && ENV.DATABASE_ENABLED) {
    schedule(60_000, TTL_MS.content, () => {
      speculative.enqueue("changes", "tmdb", syncChanges);
    });
  }
  return () => {
    stopped = true;
    timers.forEach((timer) => clearTimeout(timer));
  };
}
