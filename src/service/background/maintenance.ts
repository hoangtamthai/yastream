import type { ContentType } from "@stremio-addon/sdk";
import { buildCatalogHandler } from "../../lib/addon.js";
import { buildManifest } from "../../lib/manifest.js";
import { tmdb } from "../../source/tmdb.js";
import { TTL_MS } from "../../utils/cache.js";
import { ENV } from "../../utils/env.js";
import { enrichment } from "./queue.js";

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
  return () => {
    stopped = true;
    timers.forEach((timer) => clearTimeout(timer));
  };
}
