import axios from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../src/db/queries.js";
import { cloneDefaultConfig, Prefix } from "../src/lib/manifest.js";
import { writes } from "../src/service/background/queue.js";
import {
  buildCatalogPage,
  CatalogInput,
} from "../src/service/provider/catalog.js";
import ProviderService from "../src/service/provider/provider-service.js";
import StreamService from "../src/service/resource/stream-service.js";
import { validateLink } from "../src/service/resource/validate-link.js";
import { Provider } from "../src/source/provider.js";
import { tmdb } from "../src/source/tmdb.js";
import { cache } from "../src/utils/cache.js";
import { ENV } from "../src/utils/env.js";
import { Operation, withOperation } from "../src/utils/operation.js";

vi.mock("../src/utils/axios.js", () => ({
  axiosHead: vi.fn(async () => false),
  axiosGet: vi.fn(async () => null),
}));

const card: CatalogInput = {
  title: "Series",
  type: "series",
  year: 2021,
  externalId: "100",
  provider: Provider.KISSKH,
  prefix: Prefix.KISSKH,
  sitePoster: "https://image.example/poster.jpg",
  saveToDb: true,
};
const detail = {
  id: "111",
  type: "series" as const,
  title: "Series",
  year: 2021,
  tmdbId: 111,
  imdbId: "tt123",
};
const options = { ...cloneDefaultConfig(), info: false };
const dbEnabled = ENV.DATABASE_ENABLED;

function entry(url: string, ttl = 50, age = 1000) {
  return {
    stream: {
      id: "saved",
      url,
      updatedAt: new Date(Date.now() - age),
      ttl,
      size: null,
      duration: null,
      resolution: null,
    },
    provider_content: { provider: "kisskh", title: "Series", year: 2021 },
  };
}

beforeEach(() => {
  cache.clearAll();
  // Only enable provider behavior after the disabled DB module has loaded.
  ENV.DATABASE_ENABLED = true;
});
afterEach(async () => {
  await writes.whenIdle();
  ENV.DATABASE_ENABLED = dbEnabled;
  vi.restoreAllMocks();
});

describe("catalog mapping and persistence", () => {
  it("uses a single page lookup and reuses a fresh mapping including the IMDb ID", async () => {
    const fields = {
      title: "Series",
      year: 2021,
      ttl: 3_600_000,
      updatedAt: new Date(),
      type: "series" as const,
    };
    const lookup = vi.spyOn(db, "getCatalogMappings").mockResolvedValue([
      {
        provider: { ...fields, id: "kisskh:100" },
        parent: {
          ...fields,
          id: "parent",
          tmdbId: "111",
          imdbId: "tt123",
          tvdbId: null,
          poster: null,
          altTitle: null,
        },
      },
    ]);
    const search = vi.spyOn(tmdb, "searchPreview");
    const external = vi.spyOn(tmdb, "externalIds");
    const write = vi.spyOn(db, "upsertProviderContents");
    const item = { ...card, saveToDb: false };
    const results = await buildCatalogPage([item, item], {
      ...options,
      meta: false,
    });
    expect(results.map((m) => m.id)).toEqual(["tt123", "tt123"]);
    expect(lookup).toHaveBeenCalledWith(["kisskh:100"]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects stale mappings, batches parents, then uses returned database IDs for children", async () => {
    const fields = {
      title: "Series",
      year: 2021,
      ttl: 1000,
      updatedAt: new Date(0),
      type: "series" as const,
    };
    const lookup = vi.spyOn(db, "getCatalogMappings").mockResolvedValue([
      {
        provider: { ...fields, id: "kisskh:100" },
        parent: {
          ...fields,
          id: "old",
          tmdbId: "200",
          imdbId: "tt111",
          tvdbId: null,
          poster: null,
          altTitle: null,
        },
      },
    ]);
    const search = vi.spyOn(tmdb, "searchPreview").mockResolvedValue(detail);
    const parents = vi
      .spyOn(db, "upsertContentsByTmdb")
      .mockResolvedValue([{ id: "parent", tmdbId: "111", type: "series" }]);
    const children = vi.spyOn(db, "upsertProviderContents").mockResolvedValue();
    const results = await buildCatalogPage(
      [card, card, { ...card, externalId: "101" }],
      options,
    );
    expect(results.map((m) => m.id)).toEqual([
      "kisskh:100",
      "kisskh:100",
      "kisskh:101",
    ]);
    await writes.whenIdle();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(parents).toHaveBeenCalledTimes(1);
    expect(parents.mock.calls[0]![0]).toHaveLength(1);
    expect(children).toHaveBeenCalledTimes(1);
    expect(children.mock.calls[0]![0].map((row) => row.contentId)).toEqual([
      "parent",
      "parent",
    ]);
  });

  it("does not refresh old provider mappings for unmatched titles or missing parent IDs", async () => {
    vi.spyOn(db, "getCatalogMappings").mockResolvedValue([]);
    vi.spyOn(tmdb, "searchPreview")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(detail);
    const parents = vi.spyOn(db, "upsertContentsByTmdb").mockResolvedValue([]);
    const children = vi.spyOn(db, "upsertProviderContents").mockResolvedValue();
    const items = [card, { ...card, externalId: "101", title: "Other" }];
    const page = await buildCatalogPage(items, options);
    expect(page.map((row) => row.id)).toEqual(["kisskh:100", "kisskh:101"]);
    await writes.whenIdle();
    expect(parents).toHaveBeenCalledTimes(1);
    expect(parents.mock.calls[0]![0]).toHaveLength(1);
    expect(children).not.toHaveBeenCalled();
  });

  it("runs TMDB fallback only on clean catalog misses when fallback is enabled", async () => {
    vi.spyOn(db, "getCatalogMappings").mockResolvedValue([]);
    vi.spyOn(db, "upsertContentsByTmdb").mockResolvedValue([]);
    vi.spyOn(db, "upsertProviderContents").mockResolvedValue();
    const fallbackDetail = { ...detail, tmdbId: 2002, imdbId: "tt2002002" };
    const search = vi.spyOn(tmdb, "searchPreview").mockResolvedValue(null);
    const fallback = vi
      .spyOn(tmdb, "searchPreviewFallback")
      .mockResolvedValue(fallbackDetail);

    // Without fallback enabled: never invokes searchPreviewFallback
    await buildCatalogPage([{ ...card, saveToDb: false }], {
      ...options,
      meta: false,
    });
    expect(search).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();

    // With fallback enabled on a clean miss: falls back and resolves IMDb ID
    const page = await buildCatalogPage(
      [
        {
          ...card,
          externalId: "102",
          title: "Knot (Uncut Version)",
          country: "Thai",
          year: 0,
          saveToDb: false,
          fallback: true,
        },
      ],
      { ...options, meta: false },
    );
    expect(page[0]?.id).toBe("tt2002002");
    expect(fallback).toHaveBeenCalledWith(
      "Knot (Uncut Version)",
      "series",
      "TH",
      undefined,
    );

    // On transient searchPreview failure: does not hammer TMDB with fallback
    fallback.mockClear();
    search.mockImplementationOnce(async () => {
      const { markIncomplete } = await import("../src/utils/operation.js");
      markIncomplete();
      return null;
    });
    const op: Operation = {};
    await withOperation(op, () =>
      buildCatalogPage(
        [
          {
            ...card,
            externalId: "103",
            title: "Transient Miss",
            saveToDb: false,
            fallback: true,
          },
        ],
        { ...options, meta: false },
      ),
    );
    expect(op.incomplete).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("skips a child after parent failure and skips all persistence with the database disabled", async () => {
    const sync = vi
      .spyOn(ProviderService, "syncContentAndProvider")
      .mockRejectedValue(new Error("offline parent"));
    const child = vi.fn(async () => {});
    ProviderService.enqueueSync(
      detail,
      "100",
      Provider.KISSKH,
      "stream",
      child,
    );
    ProviderService.enqueueSync(
      detail,
      "100",
      Provider.KISSKH,
      "stream",
      child,
    );
    await writes.whenIdle();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(child).not.toHaveBeenCalled();
    ENV.DATABASE_ENABLED = false;
    ProviderService.enqueueSync(
      detail,
      "100",
      Provider.KISSKH,
      "stream",
      child,
    );
    const lookup = vi.spyOn(db, "getCatalogMappings");
    const page = await buildCatalogPage(
      [{ ...card, type: "movie", tmdbIdOverride: "111" }],
      options,
    );
    expect(page[0]).toMatchObject({
      id: "kisskh:100",
      behaviorHints: { defaultVideoId: "kisskh:100:1:1" },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledTimes(1);
  });
});

describe("saved link validation", () => {
  const url = "https://media.example/main.m3u8";
  const request = () =>
    StreamService.getDbStreams("kisskh:100", 1, 1, "KissKH", options);

  it("allows normal provider resolution when the optional DB cache is unavailable", async () => {
    vi.spyOn(db, "getStreamsJoinProvider").mockRejectedValue(
      new Error("offline database"),
    );
    expect(await request()).toEqual([]);
  });

  it("uses fresh URLs with their remaining lifetime and no network call", async () => {
    vi.spyOn(db, "getStreamsJoinProvider").mockResolvedValue([
      entry(url, 60_000),
    ]);
    const get = vi
      .spyOn(axios, "get")
      .mockRejectedValue(new Error("unexpected validation"));
    const operation: Operation = {};
    const result = await withOperation(operation, request);
    expect(result[0]?.url).toBe(url);
    expect(operation.expiresAt).toBeLessThanOrEqual(Date.now() + 59_000);
    expect(get).not.toHaveBeenCalled();
  });

  it("falls back on broken, ambiguous or expired signed URLs even with info off", async () => {
    vi.spyOn(db, "getStreamsJoinProvider").mockResolvedValue([
      entry(url),
      entry(url + "?expires=1000000000"),
    ]);
    const get = vi
      .spyOn(axios, "get")
      .mockResolvedValue({ data: Buffer.from("<html>sign in</html>") });
    const update = vi.spyOn(db, "updateStreamMetadata");
    expect(await request()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(await validateLink("http://127.0.0.1/test.m3u8")).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not mark the operation incomplete when an expired DB row sits alongside a fresh one", async () => {
    vi.spyOn(db, "getStreamsJoinProvider").mockResolvedValue([
      entry(url + "?expires=1000000000", 60_000),
      entry(url, 60_000),
    ]);
    const operation: Operation = {};
    const result = await withOperation(operation, request);
    expect(result).toHaveLength(1);
    expect(result[0]?.url).toBe(url);
    expect(operation.incomplete).toBeUndefined();
  });

  it("shares a bounded HLS check and refreshes only after success", async () => {
    vi.spyOn(db, "getStreamsJoinProvider").mockResolvedValue([entry(url)]);
    const update = vi.spyOn(db, "updateStreamMetadata").mockResolvedValue();
    const get = vi
      .spyOn(axios, "get")
      .mockResolvedValue({ data: Buffer.from("#EXTM3U\n#EXTINF:5,\npart.ts") });
    const results = await Promise.all([request(), request()]);
    expect(results.every((result) => result[0]?.url === url)).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ maxContentLength: 524288, maxRedirects: 2 }),
    );
    await writes.whenIdle();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("accepts only a bounded video byte range and checks every redirect", async () => {
    const get = vi.spyOn(axios, "get").mockResolvedValue({
      status: 206,
      data: Buffer.alloc(64),
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-63/90000",
      },
    });
    const target = "https://media.example/video.mp4";
    expect(await validateLink(target)).toBeTruthy();
    const config = get.mock.calls[0]![1]!;
    expect(config.maxContentLength).toBe(4096);
    expect(config.headers).toMatchObject({ Range: "bytes=0-4095" });
    expect(() =>
      config.beforeRedirect!(
        { href: "http://localhost/admin" },
        { headers: {}, statusCode: 302 },
        { url: target, method: "GET", headers: {} },
      ),
    ).toThrow();
  });
});
