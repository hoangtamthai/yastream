import type { ContentType } from "@stremio-addon/sdk";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { ContentDetail } from "../source/meta.js";
import { handleError } from "../utils/error.js";
import { db, primaryDb } from "./drizzle.js";
import {
  buildCoalesceExcludedSet,
  buildExcludedSet,
  chunkArray,
  dbLogger,
  dedupeByKey,
} from "./query/helpers.js";
import { content, EContentInsert, type EContent } from "./schema/content.js";
import { EKVInsert, kv } from "./schema/kv.js";
import {
  ProviderContentInsert,
  providerContent,
  type EProviderContent,
} from "./schema/provider_content.js";
import { stream, StreamInsert } from "./schema/stream.js";
import { subtitle, SubtitleInsert } from "./schema/subtitle.js";

const BATCH_SIZE = 500;
type PrimaryDb = NonNullable<typeof primaryDb>;
type DbExecutor = Pick<PrimaryDb, "insert" | "delete" | "select" | "update">;

function normalizeYear(year: number | undefined | null): number {
  return typeof year === "number" &&
    Number.isInteger(year) &&
    year >= 1900 &&
    year <= 2100
    ? year
    : new Date().getUTCFullYear();
}

function buildContentRow(
  id: string,
  contentData: ContentDetail,
  ttlMs: number,
): EContentInsert {
  return {
    id,
    title: contentData.title,
    altTitle: contentData.altTitle || null,
    overview: contentData.overview || null,
    year: normalizeYear(contentData.year),
    type: contentData.type,
    imdbId: contentData.imdbId?.toString() || null,
    tmdbId: contentData.tmdbId?.toString() || null,
    tvdbId: contentData.tvdbId?.toString() || null,
    poster: contentData.thumbnail || null,
    background: contentData.background || null,
    logo: contentData.logo || null,
    genres: null,
    ttl: Math.floor(ttlMs),
  };
}

// CONTENT
export async function upsertContent(
  id: string,
  contentData: ContentDetail,
  ttlMs: number,
) {
  if (!primaryDb) return;
  const row = buildContentRow(id, contentData, ttlMs);

  try {
    await primaryDb
      .insert(content)
      .values(row)
      .onConflictDoUpdate({
        target: content.id,
        set: {
          ...buildExcludedSet({
            title: content.title,
            year: content.year,
            type: content.type,
            ttl: content.ttl,
          }),
          ...buildCoalesceExcludedSet({
            altTitle: content.altTitle,
            overview: content.overview,
            imdbId: content.imdbId,
            tmdbId: content.tmdbId,
            tvdbId: content.tvdbId,
            poster: content.poster,
            background: content.background,
            logo: content.logo,
            genres: content.genres,
          }),
        },
      });
    dbLogger.debug(`Upserted content ${contentData.title}`);
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert content ${contentData.title}`);
  }
}

export async function upsertContentByTmdb(
  contentData: ContentDetail,
  ttlMs: number,
): Promise<string | null> {
  const [saved] = await upsertContentsByTmdb([contentData], ttlMs);
  return saved?.id ?? null;
}

export async function upsertContentsByTmdb(
  details: ContentDetail[],
  ttlMs: number,
) {
  const saved: { id: string; tmdbId: string | null; type: ContentType }[] = [];
  if (!primaryDb || !details.length) return saved;
  const rows = details.flatMap((detail) => {
    const tmdbId = detail.tmdbId ?? Number(detail.id);
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return [];
    return [buildContentRow(uuidv7(), { ...detail, tmdbId }, ttlMs)];
  });
  const distinct = dedupeByKey(rows, (row) => `${row.type}:${row.tmdbId}`);
  const upsertBatch = (batch: EContentInsert[]) =>
    primaryDb!
      .insert(content)
      .values(batch)
      .onConflictDoUpdate({
        target: [content.tmdbId, content.type],
        set: {
          ...buildExcludedSet({
            title: content.title,
            year: content.year,
            ttl: content.ttl,
          }),
          ...buildCoalesceExcludedSet({
            altTitle: content.altTitle,
            overview: content.overview,
            imdbId: content.imdbId,
            tvdbId: content.tvdbId,
            poster: content.poster,
            background: content.background,
            logo: content.logo,
            genres: content.genres,
          }),
        },
      })
      .returning({
        id: content.id,
        tmdbId: content.tmdbId,
        type: content.type,
      });

  for (const batch of chunkArray(distinct, BATCH_SIZE)) {
    try {
      saved.push(...(await upsertBatch(batch)));
    } catch (error) {
      const code =
        (error as { code?: string; cause?: { code?: string } })?.code ??
        (error as { cause?: { code?: string } })?.cause?.code;
      if (batch.length <= 1 || code !== "23505") throw error;
      for (const row of batch) {
        try {
          saved.push(...(await upsertBatch([row])));
        } catch (rowError) {
          handleError(
            rowError,
            dbLogger,
            `Failed to upsert content ${row.title}`,
          );
        }
      }
    }
  }
  return saved;
}

export function isFresh(row: { updatedAt: Date; ttl: number | null }) {
  return row.ttl === null || row.updatedAt.getTime() + row.ttl > Date.now();
}

export async function getCatalogMappings(ids: string[]) {
  if (!db || !ids.length) return [];
  return db
    .select({
      provider: {
        id: providerContent.id,
        title: providerContent.title,
        year: providerContent.year,
        type: providerContent.type,
        ttl: providerContent.ttl,
        updatedAt: providerContent.updatedAt,
      },
      parent: {
        id: content.id,
        type: content.type,
        tmdbId: content.tmdbId,
        imdbId: content.imdbId,
        tvdbId: content.tvdbId,
        title: content.title,
        altTitle: content.altTitle,
        year: content.year,
        poster: content.poster,
        ttl: content.ttl,
        updatedAt: content.updatedAt,
      },
    })
    .from(providerContent)
    .leftJoin(content, eq(content.id, providerContent.contentId))
    .where(inArray(providerContent.id, ids));
}

export async function getContentByTmdb(
  tmdbId: string,
  type: ContentType,
): Promise<EContent | undefined> {
  if (!db || !tmdbId) return;
  return db.query.content.findFirst({
    where: {
      tmdbId,
      type,
    },
  });
}

/**
 * Look up a parent content record (and all sibling provider_content rows)
 * from a prefixed provider_content.id such as "kisskh:12345" in a single query.
 */
export async function getProviderContentsById(providerContentId: string) {
  if (!db || !providerContentId) return;
  const pc = await db.query.providerContent.findFirst({
    where: {
      id: providerContentId,
    },
    columns: {
      id: true,
      contentId: true,
      provider: true,
      externalId: true,
      title: true,
      year: true,
      type: true,
      ttl: true,
      updatedAt: true,
    },
    with: {
      content: {
        columns: {
          id: true,
          title: true,
          altTitle: true,
          type: true,
          ttl: true,
          updatedAt: true,
          year: true,
          imdbId: true,
          tmdbId: true,
          tvdbId: true,
        },
        with: {
          providerContent: {
            columns: {
              provider: true,
              externalId: true,
              title: true,
            },
          },
        },
      },
    },
  });
  if (!pc || !isFresh(pc)) return;
  return pc.content && !isFresh(pc.content) ? { ...pc, content: null } : pc;
}

export async function getContentJoinProviderById(
  type: ContentType,
  imdbId?: string,
  tmdbId?: number,
  tvdbId?: number,
) {
  if (!db) return;
  const orFilters: Record<string, string>[] = [];
  if (imdbId) orFilters.push({ imdbId });
  if (tmdbId !== undefined && Number.isFinite(tmdbId)) {
    orFilters.push({ tmdbId: tmdbId.toString() });
  }
  if (tvdbId !== undefined && Number.isFinite(tvdbId)) {
    orFilters.push({ tvdbId: tvdbId.toString() });
  }
  if (orFilters.length === 0) return;

  const match = await db.query.content.findFirst({
    where: {
      type,
      OR: orFilters,
    },
    columns: {
      id: true,
      title: true,
      altTitle: true,
      ttl: true,
      updatedAt: true,
      year: true,
      imdbId: true,
      tmdbId: true,
      tvdbId: true,
    },
    with: {
      providerContent: {
        columns: {
          provider: true,
          externalId: true,
          title: true,
        },
      },
    },
  });
  return match && isFresh(match) ? match : undefined;
}

// PROVIDER_CONTENT
export async function upsertProviderContent(
  providerContentData: ProviderContentInsert,
) {
  await upsertProviderContents([providerContentData]);
}

export async function upsertProviderContents(rows: ProviderContentInsert[]) {
  if (!primaryDb || rows.length === 0) return;
  const deduped = dedupeByKey(rows, (r) => r.id).map((row) => ({
    ...row,
    year: normalizeYear(row.year),
  }));

  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(providerContent)
        .values(batch)
        .onConflictDoUpdate({
          target: providerContent.id,
          set: {
            ...buildExcludedSet({
              provider: providerContent.provider,
              externalId: providerContent.externalId,
              title: providerContent.title,
              year: providerContent.year,
              type: providerContent.type,
              ttl: providerContent.ttl,
            }),
            ...buildCoalesceExcludedSet({
              contentId: providerContent.contentId,
              image: providerContent.image,
            }),
          },
        });
    }
    dbLogger.debug(`Upserted ${deduped.length} provider_content row(s)`);
  } catch (e) {
    handleError(
      e,
      dbLogger,
      `Failed to upsert provider_content ${deduped[0]?.title}`,
    );
    throw e;
  }
}

export async function getProviderContentById(
  id: string,
): Promise<EProviderContent | undefined> {
  if (!db || !id) return;
  const [row] = await db
    .select()
    .from(providerContent)
    .where(eq(providerContent.id, id))
    .limit(1);
  return row;
}

export async function getCountProviderContent() {
  if (!db) return;
  return db.select({ count: count() }).from(providerContent);
}

// STREAMS
export async function upsertStream(rows: StreamInsert[]) {
  if (!primaryDb || rows.length === 0) return;
  const validRows = rows.filter((r) => Boolean(r.url));
  if (validRows.length === 0) return;
  const deduped = dedupeByKey(validRows, (r) => r.url);

  try {
    for (const batch of chunkArray(deduped, BATCH_SIZE)) {
      await primaryDb
        .insert(stream)
        .values(batch)
        .onConflictDoUpdate({
          target: stream.url,
          set: {
            ...buildExcludedSet({
              providerContentId: stream.providerContentId,
              provider: stream.provider,
              externalId: stream.externalId,
              season: stream.season,
              episode: stream.episode,
              ttl: stream.ttl,
            }),
            ...buildCoalesceExcludedSet({
              playlist: stream.playlist,
              hash: stream.hash,
              resolution: stream.resolution,
              size: stream.size,
              duration: stream.duration,
            }),
          },
        });
    }
    const row = deduped[0];
    dbLogger.debug(
      `Upserted streams ${row?.providerContentId}:${row?.season}:${row?.episode}`,
    );
  } catch (e) {
    const row = deduped[0];
    handleError(
      e,
      dbLogger,
      `Failed to upsert streams ${row?.providerContentId}:${row?.season}:${row?.episode}`,
    );
    throw e;
  }
}

export async function updateStreamMetadata(
  id: string,
  fields: Partial<
    Pick<StreamInsert, "resolution" | "size" | "duration" | "ttl">
  >,
) {
  if (!primaryDb || !id) return;
  try {
    await primaryDb.update(stream).set(fields).where(eq(stream.id, id));
  } catch (e) {
    handleError(e, dbLogger, `Failed to update stream metadata ${id}`);
  }
}

export async function getStream(id: string) {
  if (!db || !id) return;
  const [row] = await db
    .select()
    .from(stream)
    .where(eq(stream.id, id))
    .limit(1);
  return row;
}

export async function getStreamsJoinProvider(
  id: string,
  season: number,
  episode: number,
) {
  if (!db || !id) return [];
  return db
    .select({
      stream: {
        id: stream.id,
        url: stream.url,
        ttl: stream.ttl,
        updatedAt: stream.updatedAt,
        size: stream.size,
        duration: stream.duration,
        resolution: stream.resolution,
      },
      provider_content: {
        provider: providerContent.provider,
        title: providerContent.title,
        year: providerContent.year,
      },
    })
    .from(stream)
    .innerJoin(
      providerContent,
      eq(stream.providerContentId, providerContent.id),
    )
    .where(
      and(
        eq(stream.providerContentId, id),
        eq(stream.season, season.toString()),
        eq(stream.episode, episode.toString()),
      ),
    );
}

export async function getCountStream() {
  if (!db) return;
  return db.select({ count: count() }).from(stream);
}

export async function deleteStream(id: string) {
  await deleteStreams([id]);
}

export async function deleteStreams(ids: string[]) {
  if (!primaryDb || ids.length === 0) return;
  try {
    for (const batch of chunkArray(ids, BATCH_SIZE)) {
      await primaryDb.delete(stream).where(inArray(stream.id, batch));
    }
  } catch (e) {
    handleError(e, dbLogger, `Failed to delete streams`);
  }
}

// SUBTITLES
export async function upsertSubtitles(
  subtitleRows: SubtitleInsert[],
  txDb: DbExecutor | undefined = primaryDb ?? undefined,
) {
  if (!txDb || subtitleRows.length === 0) return;
  const normalized = subtitleRows.map((s) => ({
    id: s.id,
    providerContentId: s.providerContentId,
    url: s.url,
    lang: s.lang,
    season: s.season ?? "1",
    episode: s.episode ?? "1",
    subtitle: s.subtitle ?? null,
    ttl: s.ttl ?? null,
  }));
  const dedupedByComposite = dedupeByKey(
    normalized,
    (s) => `${s.providerContentId}:${s.season}:${s.episode}:${s.lang}`,
  );
  const rows = dedupeByKey(dedupedByComposite, (s) => s.url);

  try {
    for (const batch of chunkArray(rows, BATCH_SIZE)) {
      await txDb
        .insert(subtitle)
        .values(batch)
        .onConflictDoUpdate({
          target: [
            subtitle.providerContentId,
            subtitle.season,
            subtitle.episode,
            subtitle.lang,
          ],
          set: {
            ...buildExcludedSet({
              url: subtitle.url,
              ttl: subtitle.ttl,
            }),
            ...buildCoalesceExcludedSet({
              subtitle: subtitle.subtitle,
            }),
          },
        });
    }
    const row = rows[0];
    dbLogger.debug(
      `Upserted subtitles ${row?.providerContentId}:${row?.season}:${row?.episode}`,
    );
  } catch (e) {
    const row = rows[0];
    handleError(
      e,
      dbLogger,
      `Failed to upsert subtitles ${row?.providerContentId}:${row?.season}:${row?.episode}`,
    );
    throw e;
  }
}

export async function getSubtitle(id: string) {
  if (!db || !id) return;
  const [row] = await db
    .select()
    .from(subtitle)
    .where(eq(subtitle.id, id))
    .limit(1);
  return row;
}

export async function getSubtitlesJoinProvider(
  id: string,
  season: number,
  episode: number,
) {
  if (!db || !id) return [];
  return db
    .select({
      subtitle: {
        id: subtitle.id,
        url: subtitle.url,
        lang: subtitle.lang,
        ttl: subtitle.ttl,
        updatedAt: subtitle.updatedAt,
      },
      hasSubtitle: sql<boolean>`${subtitle.subtitle} IS NOT NULL AND ${subtitle.subtitle} <> ''`,
      provider_content: {
        provider: providerContent.provider,
      },
    })
    .from(subtitle)
    .innerJoin(
      providerContent,
      eq(subtitle.providerContentId, providerContent.id),
    )
    .where(
      and(
        eq(subtitle.providerContentId, id),
        eq(subtitle.season, season.toString()),
        eq(subtitle.episode, episode.toString()),
      ),
    );
}

export async function getSubtitlesForSync(
  providerContentId: string,
  season: number,
  episode: number,
) {
  if (!primaryDb || !providerContentId) return [];
  return primaryDb
    .select({
      id: subtitle.id,
      lang: subtitle.lang,
      url: subtitle.url,
      subtitle: subtitle.subtitle,
    })
    .from(subtitle)
    .where(
      and(
        eq(subtitle.providerContentId, providerContentId),
        eq(subtitle.season, season.toString()),
        eq(subtitle.episode, episode.toString()),
      ),
    );
}

export async function getCountSubtitles() {
  if (!db) return;
  return db.select({ count: count() }).from(subtitle);
}

export async function deleteSubtitle(id: string) {
  await deleteSubtitles([id]);
}

export async function deleteSubtitles(
  ids: string[],
  txDb: DbExecutor | undefined = primaryDb ?? undefined,
) {
  if (!txDb || ids.length === 0) return;
  try {
    for (const batch of chunkArray(ids, BATCH_SIZE)) {
      await txDb.delete(subtitle).where(inArray(subtitle.id, batch));
    }
  } catch (e) {
    handleError(e, dbLogger, `Failed to delete subtitles`);
    throw e;
  }
}

// KV
export async function setKvs(kvs: EKVInsert[]) {
  if (!primaryDb || kvs.length === 0) return;
  const deduped = dedupeByKey(kvs, (item) => item.key);
  try {
    await primaryDb.transaction(async (tx) => {
      for (const batch of chunkArray(deduped, BATCH_SIZE)) {
        await tx
          .insert(kv)
          .values(batch)
          .onConflictDoUpdate({
            target: kv.key,
            set: buildExcludedSet({
              value: kv.value,
              size: kv.size,
              expiresAt: kv.expiresAt,
            }),
          });
      }
    });
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert kvs`);
  }
}
