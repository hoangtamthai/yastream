import type {
  AddonCatalogHandlerArgs,
  Cache,
  MetaPreview,
} from "@stremio-addon/sdk";
import { defaultConfig, UserConfig } from "../../lib/manifest.js";
import type { BaseProvider } from "../../source/provider.js";
import { cache, cacheEvent, TTL_MS } from "../../utils/cache.js";
import { hashSHA256 } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { currentOperation } from "../../utils/operation.js";
import { enrichment } from "../background/queue.js";
import {
  callProvider,
  RequestTiming,
  sharedResource,
} from "./provider-results.js";

type Page = { metas: MetaPreview[]; refreshAt: number; fallback: boolean };
const FRESH_MS = 60 * 60_000;
const FALLBACK_MS = 60_000;

function reply(page: Page) {
  const remaining = Math.floor((page.refreshAt - Date.now()) / 1000);
  return {
    metas: page.metas,
    cacheMaxAge:
      remaining <= 0 ? 0 : Math.min(remaining, page.fallback ? 30 : 3600),
  };
}

export async function catalogPage(
  provider: BaseProvider,
  args: AddonCatalogHandlerArgs,
  config: UserConfig,
  timing: RequestTiming,
): Promise<{ metas: MetaPreview[] } & Cache> {
  const skip = Math.max(0, Number(args.extra.skip) || 0);
  const search = args.extra.search?.trim() || "";
  const { nsfw, poster, meta } = config;
  const posterUrl = poster === "custom" ? config.posterUrl : "";
  const key = `catalog:${hashSHA256(JSON.stringify([args.type, args.id, skip, search, nsfw, poster, posterUrl, meta]))}`;
  // Background refreshes only need public request fields and the poster option.
  const options = { ...defaultConfig, nsfw, poster, posterUrl, meta };
  const query = { ...args, extra: { ...args.extra, skip, search } };

  async function load(
    previous?: Page,
  ): Promise<{ metas: MetaPreview[] } & Cache> {
    let enrich: (() => Promise<MetaPreview[]>) | undefined;
    const defer =
      ENV.CATALOG_LAZY_ENRICHMENT && !previous && poster !== "custom"
        ? (work: () => Promise<MetaPreview[]>) => {
            enrich = work;
          }
        : undefined;
    const { value: metas, operation: sourceOperation } = await callProvider(
      "catalog",
      provider.name,
      () =>
        search
          ? provider.searchCatalog(query, options, defer)
          : provider.getCatalog(query, options, defer),
      (list) => list.length > 0,
    );
    if (
      !metas?.length ||
      sourceOperation.failure ||
      sourceOperation.incomplete
    ) {
      // A bad refresh cannot extend the old hard TTL or replace a usable page.
      if (previous && cache.get(key) === previous) return reply(previous);
      return { metas: metas ?? [] };
    }
    const page: Page = {
      metas,
      fallback: Boolean(enrich),
      refreshAt: Date.now() + (enrich ? FALLBACK_MS : FRESH_MS),
    };
    if (previous) {
      const current = cache.get<Page>(key);
      if (current && current !== previous) return reply(current);
    }
    cache.set(key, page, TTL_MS.provider);
    const prepare = enrich;
    if (prepare) {
      enrichment.enqueue("catalog", key, async () => {
        if (cache.get(key) !== page) return;
        const prepared = await prepare();
        const operation = currentOperation();
        if (
          !prepared.length ||
          operation?.failure ||
          operation?.incomplete ||
          cache.get(key) !== page
        )
          return;
        // Publish one new page. Never mutate a response a caller already received.
        cache.set(
          key,
          {
            metas: prepared,
            refreshAt: Date.now() + FRESH_MS,
            fallback: false,
          },
          TTL_MS.provider,
        );
      });
    }
    return reply(page);
  }

  const hit = cache.get<Page>(key);
  if (hit) {
    timing.state = "hit";
    if (hit.refreshAt <= Date.now()) {
      timing.state = "stale";
      cacheEvent(key, "stale");
      enrichment.enqueue("refresh", key, () =>
        sharedResource(key, new RequestTiming(), () => load(hit)),
      );
    }
    return reply(hit);
  }
  return sharedResource(key, timing, async () => {
    const saved = cache.get<Page>(key);
    return saved ? reply(saved) : load();
  });
}
