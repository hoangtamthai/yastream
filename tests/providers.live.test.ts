import { afterAll, describe, expect, it } from "vitest";
import stremio from "../src/api/router/stremio.js";
import {
  cloneDefaultConfig,
  encodeConfig,
  UserConfig,
} from "../src/lib/manifest.js";
import { stopCronJob } from "../src/service/job/job.js";
import { Provider } from "../src/source/provider.js";
import { tmdb } from "../src/source/tmdb.js";
import { tvdb } from "../src/source/tvdb.js";
import { ENV } from "../src/utils/env.js";

const LIVE_TIMEOUT = 45_000;

let ipSeq = 1;
async function stremioGet<T = any>(path: string, ip?: string) {
  const clientIp = ip ?? `10.88.0.${++ipSeq}`;
  const res = await stremio.request(path, {
    headers: { "x-forwarded-for": clientIp },
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

function makeConfig(overrides: Partial<UserConfig>): string {
  const cfg = cloneDefaultConfig();
  Object.assign(cfg, overrides);
  return encodeConfig(cfg);
}

function assertHttpUrl(value: unknown) {
  expect(typeof value).toBe("string");
  expect(String(value)).toMatch(/^https?:\/\//);
}

describe("Live E2E — All Providers", () => {
  afterAll(() => {
    stopCronJob();
  });

  it(
    "Metadata: TMDB & TVDB resolve known series",
    async () => {
      const tmdbDetail = await tmdb.findDetailImdb("tt10919420", "series");
      expect(tmdbDetail).not.toBeNull();
      expect(tmdbDetail?.tmdbId).toBe(93405);
      expect(tmdbDetail?.title).toMatch(/squid game/i);

      if (ENV.TVDB_API_KEY) {
        const tvdbDetail = await tvdb.getDetailTvdb("383275", "series");
        expect(tvdbDetail).not.toBeNull();
        expect(tvdbDetail?.tvdbId).toBe(383275);
      }
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: kisskh (catalog -> meta -> stream -> subtitles)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const firstId: string = cat.body.metas[0].id;
      expect(firstId).toMatch(/^kisskh:/);

      const meta = await stremioGet(
        `/${enc}/meta/series/${encodeURIComponent(firstId)}.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).not.toContain("Error getting meta");
      expect(meta.body.meta.videos?.length).toBeGreaterThan(0);

      const videoId: string = meta.body.meta.videos[0].id;
      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);

      const subs = await stremioGet(
        `/${enc}/subtitles/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(subs.status).toBe(200);
      expect(Array.isArray(subs.body.subtitles)).toBe(true);
      if (subs.body.subtitles.length > 0) {
        assertHttpUrl(subs.body.subtitles[0].url);
      }
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: onetouchtv (catalog -> search -> meta -> stream -> subtitles)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.ONETOUCHTV],
        stream: [Provider.ONETOUCHTV],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/onetouchtv.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const search = await stremioGet(
        `/${enc}/catalog/series/onetouchtv.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas.length).toBeGreaterThan(0);

      const firstId: string = cat.body.metas[0].id;
      expect(firstId).toMatch(/^onetouchtv:/);

      const meta = await stremioGet(
        `/${enc}/meta/series/${encodeURIComponent(firstId)}.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).not.toContain("Error getting meta");
      expect(meta.body.meta.videos?.length).toBeGreaterThan(0);

      const videoId: string = meta.body.meta.videos[0].id;
      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);

      const subs = await stremioGet(
        `/${enc}/subtitles/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(subs.status).toBe(200);
      expect(Array.isArray(subs.body.subtitles)).toBe(true);
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: asiantv (catalog -> search -> meta -> stream)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.ASIANTV],
        stream: [Provider.ASIANTV],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/asiantv.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const search = await stremioGet(
        `/${enc}/catalog/series/asiantv.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas.length).toBeGreaterThan(0);

      const firstId: string = cat.body.metas[0].id;
      expect(firstId).toMatch(/^asiantv:/);

      const meta = await stremioGet(
        `/${enc}/meta/series/${encodeURIComponent(firstId)}.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).not.toContain("Error getting meta");
      expect(meta.body.meta.videos?.length).toBeGreaterThan(0);

      const videoId: string = meta.body.meta.videos[0].id;
      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: kissbae (catalog -> search -> meta -> stream -> subtitles)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.KISSBAE],
        stream: [Provider.KISSBAE],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/kissbae.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const search = await stremioGet(
        `/${enc}/catalog/series/kissbae.series.Search/search=Alchemy.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas.length).toBeGreaterThan(0);

      const firstId: string = cat.body.metas[0].id;
      expect(firstId).toMatch(/^kissbae:/);

      const meta = await stremioGet(
        `/${enc}/meta/series/${encodeURIComponent(firstId)}.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).not.toContain("Error getting meta");
      expect(meta.body.meta.videos?.length).toBeGreaterThan(0);

      const videoId: string = meta.body.meta.videos[0].id;
      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);

      const subs = await stremioGet(
        `/${enc}/subtitles/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(subs.status).toBe(200);
      expect(Array.isArray(subs.body.subtitles)).toBe(true);
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: anikoto (catalog -> search -> meta -> stream -> subtitles)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.ANIKOTO],
        stream: [Provider.ANIKOTO],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/anikoto.series.Latest.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const search = await stremioGet(
        `/${enc}/catalog/series/anikoto.series.Search/search=Naruto.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas.length).toBeGreaterThan(0);

      const firstId: string = search.body.metas[0].id;
      expect(firstId).toMatch(/^anikoto:/);

      const meta = await stremioGet(
        `/${enc}/meta/series/${encodeURIComponent(firstId)}.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).not.toContain("Error getting meta");
      expect(meta.body.meta.videos?.length).toBeGreaterThan(0);

      const videoId: string = meta.body.meta.videos[0].id;
      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(
        stream.body.streams[0].url ?? stream.body.streams[0].externalUrl,
      );

      const subs = await stremioGet(
        `/${enc}/subtitles/series/${encodeURIComponent(videoId)}.json`,
      );
      expect(subs.status).toBe(200);
      expect(Array.isArray(subs.body.subtitles)).toBe(true);
      if (subs.body.subtitles.length > 0) {
        const subUrl = new URL(subs.body.subtitles[0].url);
        const proxyRes = await stremio.request(
          `${subUrl.pathname}${subUrl.search}`,
          undefined,
          { remoteIp: `10.88.0.${++ipSeq}` },
        );
        expect(proxyRes.status).toBe(200);
        expect(await proxyRes.text()).toContain("WEBVTT");
      }
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: idrama (catalog -> meta -> stream)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.IDRAMA],
        stream: [Provider.IDRAMA],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/idrama.series.iDrama.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const firstId: string = cat.body.metas[0].id;
      expect(firstId).toMatch(/^idrama:/);

      const stream = await stremioGet(
        `/${enc}/stream/series/${encodeURIComponent(`${firstId}:1:1`)}.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: kkphim (IMDb -> TMDB -> stream)",
    async () => {
      const enc = makeConfig({
        catalog: [],
        stream: [Provider.KKPHIM],
        info: false,
      });

      const stream = await stremioGet(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.length).toBeGreaterThan(0);
      assertHttpUrl(stream.body.streams[0].url);
    },
    LIVE_TIMEOUT,
  );

  it(
    "Provider: mkvdrama (catalog -> search)",
    async () => {
      const enc = makeConfig({
        catalog: [Provider.MKVDRAMA],
        catalogs: ["mkvdrama.series.Korean", "mkvdrama.series.Search"],
        stream: [Provider.MKVDRAMA],
        meta: true,
        info: false,
      });

      const cat = await stremioGet(
        `/${enc}/catalog/series/mkvdrama.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);

      const search = await stremioGet(
        `/${enc}/catalog/series/mkvdrama.series.Search/search=Love.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas.length).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT,
  );
});
