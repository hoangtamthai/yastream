import type { ContentType, MetaDetail, MetaPreview } from "@stremio-addon/sdk";
import {
  getCatalogMappings,
  isFresh,
  upsertContentsByTmdb,
  upsertProviderContents,
} from "../../db/queries.js";
import { getMetaId, Prefix, UserConfig } from "../../lib/manifest.js";
import type { ContentDetail } from "../../source/meta.js";
import { getPosterUrl, verifiedPoster } from "../../source/poster/poster.js";
import type { DeferCatalog, Provider } from "../../source/provider.js";
import { tmdb } from "../../source/tmdb.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { mapWithConcurrency } from "../../utils/concurrency.js";
import { hashSHA256 } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { handleError } from "../../utils/error.js";
import { extractTitle, normalize, safeParseYear } from "../../utils/format.js";
import { Logger } from "../../utils/logger.js";
import {
  currentOperation,
  markIncomplete,
  Operation,
  recordFailure,
  withOperation,
} from "../../utils/operation.js";
import { writes } from "../background/queue.js";

export interface CatalogInput {
  provider: Provider;
  externalId: string;
  prefix: Prefix;
  title: string;
  type: ContentType;
  sitePoster: string;
  year?: number;
  searchTitle?: string;
  country?: string | undefined;
  tmdbIdOverride?: string | undefined;
  saveToDb: boolean;
  isNsfw?: boolean;
  nsfwThumbnail?: string;
  includeBackground?: boolean;
  fallback?: boolean;
}

type Options = Pick<UserConfig, "nsfw" | "meta" | "poster" | "posterUrl">;
type Match = {
  title: string;
  year: number;
  detail: ContentDetail;
  persisted: boolean;
};
const logger = new Logger("CATALOG");
const countries: Record<string, string> = {
  Korean: "KR",
  Korea: "KR",
  "South Korea": "KR",
  Japanese: "JP",
  Japan: "JP",
  Chinese: "CN",
  China: "CN",
  Thai: "TH",
  Thailand: "TH",
  Taiwan: "TW",
  Taiwanese: "TW",
  "Hong Kong": "HK",
  Hongkong: "HK",
  Filipino: "PH",
  Philippine: "PH",
  Philippines: "PH",
  US: "US",
};

const nativeId = (input: CatalogInput) => `${input.prefix}:${input.externalId}`;
const mappingKey = (id: string, type: ContentType) => `mapping:${type}:${id}`;
const identity = (item: CatalogInput) => mappingKey(nativeId(item), item.type);

export function providerMapping(
  id: string,
  type: ContentType,
  title?: string,
  year?: number,
) {
  const match = cache.get<Match>(mappingKey(id, type));
  if (
    !match ||
    (title && normalize(title) !== match.title) ||
    (year && match.year && match.year !== year)
  )
    return null;
  return match.detail;
}

function remember(
  item: CatalogInput,
  detail: ContentDetail,
  ttl = TTL_MS.provider,
  persisted = false,
) {
  cache.set(
    identity(item),
    { title: normalize(item.title), year: item.year || 0, detail, persisted },
    ttl,
  );
}

async function localMatches(items: CatalogInput[]) {
  const results = new Map<string, ContentDetail>();
  const missing = new Map<string, CatalogInput>();
  for (const item of items) {
    const mapped = providerMapping(
      nativeId(item),
      item.type,
      item.title,
      item.year,
    );
    if (
      mapped &&
      (!item.tmdbIdOverride || String(mapped.tmdbId) === item.tmdbIdOverride)
    ) {
      results.set(identity(item), mapped);
    } else {
      missing.set(nativeId(item), item);
    }
  }
  if (ENV.DATABASE_ENABLED && missing.size) {
    try {
      const rows = await getCatalogMappings([...missing.keys()]);
      for (const { provider, parent } of rows) {
        const input = missing.get(provider.id);
        if (
          !input ||
          input.type !== provider.type ||
          !parent?.tmdbId ||
          parent.type !== input.type ||
          (input.tmdbIdOverride && input.tmdbIdOverride !== parent.tmdbId) ||
          !isFresh(provider) ||
          !isFresh(parent) ||
          normalize(provider.title) !== normalize(input.title) ||
          (input.year && input.year !== provider.year)
        )
          continue;
        const detail: ContentDetail = {
          id: parent.tmdbId,
          tmdbId: Number(parent.tmdbId),
          type: input.type,
          title: parent.title,
          year: parent.year,
          thumbnail: parent.poster || "",
          ...(parent.imdbId ? { imdbId: parent.imdbId } : {}),
          ...(parent.tvdbId ? { tvdbId: Number(parent.tvdbId) } : {}),
          ...(parent.altTitle ? { altTitle: parent.altTitle } : {}),
        };
        results.set(identity(input), detail);
        const remaining = [provider, parent].map((row) =>
          row.ttl === null
            ? TTL_MS.content
            : row.updatedAt.getTime() + row.ttl - Date.now(),
        );
        remember(input, detail, Math.min(...remaining, TTL_MS.content), true);
      }
    } catch (error) {
      handleError(error, logger, "Catalog mapping read failed");
    }
  }
  return results;
}

function savePage(items: CatalogInput[], results: Map<string, ContentDetail>) {
  if (!ENV.DATABASE_ENABLED) return;
  const rows = items.flatMap((input) => {
    if (!input.saveToDb) return [];
    const key = identity(input);
    const detail = results.get(key);
    // An unmatched card must not refresh the previous parent if a provider
    // has reused its ID for a different title.
    if (!detail?.tmdbId) return [];
    const saved = cache.get<Match>(key);
    if (saved?.persisted && saved.detail === detail) return [];
    return [{ input, key, detail, parent: `${input.type}:${detail.tmdbId}` }];
  });
  if (!rows.length) return;
  const key = hashSHA256(
    JSON.stringify(
      rows.map(({ key, parent, detail }) => [key, parent, detail.imdbId]),
    ),
  );
  writes.enqueue("write", `page:${key}`, async () => {
    const distinct = new Map(
      rows.map(({ parent, detail }) => [parent, detail]),
    );
    const saved = await upsertContentsByTmdb(
      [...distinct.values()],
      TTL_MS.content,
    );
    const ids = new Map(
      saved.map((row) => [`${row.type}:${row.tmdbId}`, row.id]),
    );
    const linked = rows.flatMap((row) => {
      const contentId = ids.get(row.parent);
      return contentId ? [{ ...row, contentId }] : [];
    });
    if (!linked.length) return;
    await upsertProviderContents(
      linked.map(({ input, contentId, detail }) => ({
        id: nativeId(input),
        title: input.title,
        type: input.type,
        provider: input.provider,
        externalId: input.externalId,
        image: input.sitePoster || null,
        ttl: TTL_MS.provider,
        contentId,
        year: safeParseYear(input.year || detail.year),
      })),
    );
    // Never mark an entry written if the cache was refreshed during this task.
    for (const { key, detail } of linked) {
      const match = cache.get<Match>(key);
      if (match?.detail === detail) match.persisted = true;
    }
  });
}

async function render(
  input: CatalogInput,
  detail: ContentDetail | undefined,
  options: Options,
  check: boolean,
) {
  const providerId = nativeId(input);
  const id = getMetaId(options, providerId, detail?.imdbId);
  const tmdbId = input.tmdbIdOverride ?? detail?.tmdbId?.toString();
  const metaId = detail?.imdbId ?? tmdbId;
  let poster = detail?.thumbnail || input.sitePoster;
  const masked = !options.nsfw && input.isNsfw && input.nsfwThumbnail;
  if (masked) poster = masked;
  else if (metaId) {
    const params = {
      prefix: detail?.imdbId ? Prefix.IMDB : Prefix.TMDB,
      id: metaId,
      imdbId: detail?.imdbId,
      tmdbId,
      type: input.type,
      fallbackUrl: poster,
    };
    poster = check
      ? await getPosterUrl(params, options)
      : verifiedPoster(params, options);
  }
  const meta: MetaDetail = { id, name: input.title, type: input.type, poster };
  if (input.includeBackground) meta.background = masked || input.sitePoster;
  if (input.type === "movie")
    meta.behaviorHints = { defaultVideoId: `${providerId}:1:1` };
  return meta;
}

export async function buildCatalogPage(
  inputs: CatalogInput[],
  options: Options,
  defer?: DeferCatalog,
): Promise<MetaPreview[]> {
  if (!inputs.length) return [];
  const unique = [
    ...new Map(inputs.map((item) => [identity(item), item])).values(),
  ];
  const matches = await localMatches(unique);
  const searches = new Map<
    string,
    Promise<{ found: ContentDetail | null; failed: boolean }>
  >();
  const fallbacks = new Map<
    string,
    ReturnType<typeof tmdb.searchPreviewFallback>
  >();
  const lookups = new Map<string, ReturnType<typeof tmdb.externalIds>>();
  const requiresImdb =
    !options.meta ||
    (options.poster === "custom" &&
      /\{(id|prefix|imdbId)\}/.test(options.posterUrl));
  async function resolve() {
    await mapWithConcurrency(unique, 5, async (input) => {
      const key = identity(input);
      const knownId = Number(input.tmdbIdOverride);
      let match = matches.get(key);
      if (!match && Number.isSafeInteger(knownId) && knownId > 0) {
        match = tmdb.cachedPreview(knownId, input.type) ?? {
          id: String(knownId),
          title: input.title,
          type: input.type,
          tmdbId: knownId,
          year: input.year || extractTitle(input.title).year || 0,
          ...tmdb.cachedIds(knownId, input.type),
        };
      }
      if (!match) {
        const country =
          input.country &&
          (countries[input.country] ??
            countries[
              input.country[0]!.toUpperCase() + input.country.slice(1)
            ] ??
            (/^[A-Z]{2}$/.test(input.country) ? input.country : undefined));
        const title = input.searchTitle || input.title;
        const query = JSON.stringify([
          input.type,
          normalize(title),
          input.year,
          country,
        ]);
        const search =
          searches.get(query) ??
          (async () => {
            const op: Operation = {
              background: currentOperation()?.background ?? false,
            };
            const found = await withOperation(op, () =>
              tmdb.searchPreview(title, input.type, input.year, country),
            );
            if (op.failure) recordFailure(op.failure);
            if (op.incomplete) markIncomplete();
            return { found, failed: Boolean(op.failure || op.incomplete) };
          })();
        searches.set(query, search);
        const { found, failed } = await search;
        match = found ?? undefined;
        if (!match && !failed && input.fallback) {
          const fallbackCountry = country ?? input.country;
          const fallbackYear = input.year || undefined;
          const fallbackQuery = JSON.stringify([
            input.type,
            input.title,
            fallbackYear,
            fallbackCountry,
          ]);
          const fallback =
            fallbacks.get(fallbackQuery) ??
            tmdb.searchPreviewFallback(
              input.title,
              input.type,
              fallbackCountry,
              fallbackYear,
            );
          fallbacks.set(fallbackQuery, fallback);
          match = (await fallback) ?? undefined;
        }
      }
      if (match?.tmdbId && requiresImdb && !match.imdbId) {
        const id = `${input.type}:${match.tmdbId}`;
        const lookup =
          lookups.get(id) ?? tmdb.externalIds(match.tmdbId, input.type);
        lookups.set(id, lookup);
        const ids = await lookup;
        if (!ids) markIncomplete();
        else if (ids.imdbId || ids.tvdbId) match = { ...match, ...ids };
      }
      if (match) {
        if (match !== matches.get(key)) remember(input, match);
        matches.set(key, match);
      }
    });
    savePage(unique, matches);
  }
  async function verified() {
    const previews = new Map<string, MetaPreview>();
    await mapWithConcurrency(unique, 5, async (input) => {
      const key = identity(input);
      previews.set(key, await render(input, matches.get(key), options, true));
    });
    return inputs.map((item) => previews.get(identity(item))!);
  }
  if (!defer || options.poster === "custom") {
    await resolve();
    return verified();
  }
  // With external metadata, IDs are part of the public contract and must
  // be stable on the first response. Only the artwork can be deferred.
  if (!options.meta) await resolve();
  defer(async () => {
    if (options.meta) await resolve();
    return verified();
  });
  return Promise.all(
    inputs.map((item) =>
      render(item, matches.get(identity(item)), options, false),
    ),
  );
}
