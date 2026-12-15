import type { ContentType } from "@stremio-addon/sdk";
import { and, count, eq } from "drizzle-orm";
import type { ContentDetail } from "../source/meta.js";
import { handleError } from "../utils/error.js";
import { db } from "./drizzle.js";
import { buildExcludedSet, dbLogger, dedupeByKey } from "./query/helpers.js";
import { content, EContentInsert, type EContent } from "./schema/content.js";
import { EKVInsert, kv } from "./schema/kv.js";
import {
  ProviderContentInsert,
  providerContent,
  type EProviderContent,
} from "./schema/provider_content.js";
import { stream, StreamInsert } from "./schema/stream.js";
import { subtitle, SubtitleInsert } from "./schema/subtitle.js";

const KV_BATCH_SIZE = 500;

// CONTENT
export async function upsertContent(
  id: string,
  contentData: ContentDetail,
  ttlMs: number,
) {
  if (!db) return;
  const row: EContentInsert = {
    id,
    title: contentData.title,
    altTitle: contentData.altTitle || null,
    overview: contentData.overview ?? null,
    year: Number.isFinite(contentData.year)
      ? contentData.year
      : new Date().getFullYear(),
    type: contentData.type,
    imdbId: contentData.imdbId?.toString() || null,
    tmdbId: contentData.tmdbId?.toString() || null,
    tvdbId: contentData.tvdbId?.toString() || null,
    poster: contentData.thumbnail ?? null,
    background: contentData.background ?? contentData.thumbnail ?? null,
    logo: contentData.logo || null,
    genres: null,
    ttl: Math.floor(ttlMs / 1000),
  };

  try {
    await db
      .insert(content)
      .values(row)
      .onConflictDoUpdate({
        target: content.id,
        set: {
          title: row.title,
          altTitle: row.altTitle,
          overview: row.overview,
          year: row.year,
          type: row.type,
          imdbId: row.imdbId,
          tmdbId: row.tmdbId,
          tvdbId: row.tvdbId,
          poster: row.poster,
          background: row.background,
          logo: row.logo,
          genres: row.genres,
          ttl: row.ttl,
        },
      });
    dbLogger.debug(`Upserted content ${contentData.title}`);
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert content ${contentData.title}`);
  }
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
 * from a prefixed provider_content.id such as "kisskh:12345".
 */
export async function getProviderContentsById(providerContentId: string) {
  if (!db || !providerContentId) return;
  const pc = await getProviderContentById(providerContentId);
  if (!pc?.contentId) return;
  return db.query.content.findFirst({
    where: {
      id: pc.contentId,
    },
    with: {
      providerContent: true,
    },
  });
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

  return db.query.content.findFirst({
    where: {
      type,
      OR: orFilters,
    },
    with: {
      providerContent: true,
    },
  });
}

// PROVIDER_CONTENT
export async function upsertProviderContent(
  providerContentData: ProviderContentInsert,
) {
  if (!db) return;
  const row: ProviderContentInsert = {
    ...providerContentData,
    year: Number.isFinite(providerContentData.year)
      ? providerContentData.year
      : new Date().getFullYear(),
  };

  try {
    await db
      .insert(providerContent)
      .values(row)
      .onConflictDoUpdate({
        target: providerContent.id,
        set: {
          provider: row.provider,
          contentId: row.contentId,
          externalId: row.externalId,
          title: row.title,
          year: row.year,
          type: row.type,
          image: row.image,
          ttl: row.ttl,
        },
      });
    dbLogger.debug(`Upserted provider_content ${row.id} ${row.title}`);
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert provider_content ${row.title}`);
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
  return db
    .select({ count: count(providerContent.id) })
    .from(providerContent);
}

// STREAMS
export async function upsertStream(rows: StreamInsert[]) {
  if (!db || rows.length === 0) return;
  const deduped = dedupeByKey(rows, (r) => r.url || r.id);
  try {
    await db
      .insert(stream)
      .values(deduped)
      .onConflictDoUpdate({
        target: stream.url,
        set: buildExcludedSet({
          providerContentId: stream.providerContentId,
          provider: stream.provider,
          externalId: stream.externalId,
          season: stream.season,
          episode: stream.episode,
          playlist: stream.playlist,
          hash: stream.hash,
          resolution: stream.resolution,
          size: stream.size,
          duration: stream.duration,
          ttl: stream.ttl,
        }),
      });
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
    .select()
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
  return db.select({ count: count(stream.id) }).from(stream);
}

export async function deleteStream(id: string) {
  if (!db || !id) return;
  try {
    await db.delete(stream).where(eq(stream.id, id));
  } catch (e) {
    handleError(e, dbLogger, `Failed to delete stream ${id}`);
  }
}

// SUBTITLES
export async function upsertSubtitles(subtitleRows: SubtitleInsert[]) {
  if (!db || subtitleRows.length === 0) return;
  const deduped = dedupeByKey(
    subtitleRows,
    (s) => `${s.providerContentId}:${s.season ?? ""}:${s.episode ?? ""}:${s.lang}`,
  );
  const rows = deduped.map((s) => ({
    id: s.id,
    providerContentId: s.providerContentId,
    url: s.url,
    lang: s.lang,
    season: s.season ?? "1",
    episode: s.episode ?? "1",
    subtitle: s.subtitle ?? null,
    ttl: s.ttl ?? null,
  }));

  try {
    await db
      .insert(subtitle)
      .values(rows)
      .onConflictDoUpdate({
        target: [
          subtitle.providerContentId,
          subtitle.season,
          subtitle.episode,
          subtitle.lang,
        ],
        set: buildExcludedSet({
          url: subtitle.url,
          subtitle: subtitle.subtitle,
          ttl: subtitle.ttl,
        }),
      });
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
    .select()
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

export async function getCountSubtitles() {
  if (!db) return;
  return db.select({ count: count(subtitle.id) }).from(subtitle);
}

export async function deleteSubtitle(id: string) {
  if (!db || !id) return;
  try {
    await db.delete(subtitle).where(eq(subtitle.id, id));
  } catch (e) {
    handleError(e, dbLogger, `Failed to delete subtitle ${id}`);
  }
}

// KV
export async function setKvs(kvs: EKVInsert[]) {
  if (!db || kvs.length === 0) return;
  const deduped = dedupeByKey(kvs, (item) => item.key);
  try {
    for (let i = 0; i < deduped.length; i += KV_BATCH_SIZE) {
      const batch = deduped.slice(i, i + KV_BATCH_SIZE);
      await db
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
  } catch (e) {
    handleError(e, dbLogger, `Failed to upsert kvs`);
  }
}
