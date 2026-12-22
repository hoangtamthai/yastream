import { beforeEach, describe, expect, it, vi } from "vitest";
import { tmdb } from "../src/source/tmdb.js";
import {
  OnetouchtvScrapper,
  ONETOUCHTV_HOST,
} from "../src/source/onetouchtv.js";
import { Provider } from "../src/source/provider.js";
import { cache } from "../src/utils/cache.js";
import { RateLimitError } from "../src/utils/error.js";
import { normalize } from "../src/utils/format.js";
import { headerKey, probeStreamInfo } from "../src/utils/info.js";
import { Operation, withOperation } from "../src/utils/operation.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/utils/axios.js", () => ({ axiosGet: get, axiosHead: vi.fn() }));

const preview = {
  id: 111,
  name: "Signal",
  original_name: "시그널",
  original_language: "ko",
  origin_country: ["KR"],
  first_air_date: "2016-01-22",
  poster_path: "/poster.jpg",
  backdrop_path: "/background.jpg",
  overview: "A drama",
};
const remake = {
  ...preview,
  id: 222,
  original_name: "シグナル",
  original_language: "ja",
  origin_country: ["JP"],
  first_air_date: "2018-04-10",
};
const requested = (index = 0) => new URL(get.mock.calls[index]![0]);

beforeEach(() => {
  cache.clearAll();
  get.mockReset();
});

describe("TMDB metadata coverage", () => {
  it("preserves Unicode originals, chooses the right remake and does not fetch images for a preview", async () => {
    expect(normalize("시그널")).toBe("시그널");
    expect(normalize("信号")).toBe("信号");
    expect(normalize("สัญญาณ")).toBe("สัญญาณ");
    get.mockResolvedValue({ results: [remake, preview] });
    const result = await tmdb.searchPreview("시그널", "series", 2016);
    expect(result).toMatchObject({
      title: "Signal",
      altTitle: "시그널",
      tmdbId: 111,
      year: 2016,
    });
    expect(result?.thumbnail).toContain("/w500/poster.jpg");
    expect(result?.background).toContain("/w780/background.jpg");
    expect(requested().searchParams.get("first_air_date_year")).toBe("2016");
    expect((await tmdb.getDetailTmdb("111", "series", "basic"))?.title).toBe(
      "Signal",
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(
      (await tmdb.searchPreview("Signal", "series", undefined, "JP"))?.tmdbId,
    ).toBe(222);
    expect(await tmdb.searchPreview("Signal", "series")).toBeNull();
    expect((await tmdb.searchPreview("Signal", "series", 2016))?.tmdbId).toBe(
      111,
    );
  });

  it("never treats a later season as the series premiere or a year alone as a match", async () => {
    get.mockResolvedValue({ results: [preview] });
    expect(
      (await tmdb.searchPreview("Signal Season 2 (2025)", "series", 2025))
        ?.tmdbId,
    ).toBe(111);
    expect(requested().searchParams.has("first_air_date_year")).toBe(false);
    expect(requested().searchParams.has("year")).toBe(false);
    expect(await tmdb.searchPreview("(2022)", "series")).toBeNull();
    expect(await tmdb.searchPreview("2022", "series")).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("only retries a valid search miss without the year, and uses the movie release parameter", async () => {
    get.mockResolvedValueOnce({ results: [] }).mockResolvedValueOnce({
      results: [
        {
          id: 111,
          title: "Signal",
          original_title: "信号",
          release_date: "2015-11-11",
          poster_path: null,
        },
      ],
    });
    expect((await tmdb.searchPreview("Signal", "movie", 2016))?.tmdbId).toBe(
      111,
    );
    expect(requested().searchParams.get("primary_release_year")).toBe("2016");
    expect(requested(1).searchParams.has("primary_release_year")).toBe(false);
    expect(tmdb.cachedPreview(111, "series")).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("marks every page waiting on a rate-limited search incomplete and retries on the next request", async () => {
    get
      .mockRejectedValueOnce(new RateLimitError("fixture"))
      .mockResolvedValueOnce({ results: [preview] });
    const pages: Operation[] = [{}, { background: true }];
    const results = await Promise.all(
      pages.map((page) =>
        withOperation(page, () => tmdb.searchPreview("Signal", "series", 2016)),
      ),
    );
    expect(results).toEqual([null, null]);
    expect(pages.every((page) => page.incomplete)).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect((await tmdb.searchPreview("Signal", "series", 2016))?.tmdbId).toBe(
      111,
    );
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("shares ID requests and performs no additional lookup for a known mapping", async () => {
    get.mockResolvedValueOnce({ id: 111, imdb_id: "tt111", tvdb_id: 801 });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => tmdb.externalIds(111, "series")),
    );
    expect(results[0]).toEqual({ imdbId: "tt111", tvdbId: 801 });
    expect(requested().pathname).toBe("/3/tv/111/external_ids");
    expect(await tmdb.externalIds(111, "series")).toEqual(results[0]);
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce({ id: 111, imdb_id: "tt112" });
    expect((await tmdb.externalIds(111, "movie"))?.imdbId).toBe("tt112");
    expect(requested(1).pathname).toBe("/3/movie/111/external_ids");
  });

  it("requests full art only when needed, with original-language fallback, and reuses external IDs", async () => {
    get.mockResolvedValueOnce({ results: [preview] }).mockResolvedValueOnce({
      ...preview,
      external_ids: { imdb_id: "tt111", tvdb_id: 801 },
      images: {
        logos: [
          { iso_639_1: "ja", file_path: "/ja.png" },
          { iso_639_1: "ko", file_path: "/ko.png" },
        ],
      },
    });
    const full = await tmdb.searchDetail("Signal", "series", 2016);
    expect(full?.logo).toContain("/ko.png");
    expect(requested(1).searchParams.get("append_to_response")).toBe(
      "images,external_ids",
    );
    expect(requested(1).searchParams.get("include_image_language")).toBe(
      "en,ko,null",
    );
    expect((await tmdb.findDetailImdb("tt111", "series"))?.tmdbId).toBe(111);
    expect((await tmdb.findDetailTvdb("801", "series"))?.tmdbId).toBe(111);
    expect((await tmdb.externalIds(111, "series"))?.imdbId).toBe("tt111");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("never uses TVDB movie, season or episode hits for a TV series", async () => {
    expect(await tmdb.findDetailTvdb("801", "movie")).toBeNull();
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({
      tv_results: [],
      movie_results: [preview],
      tv_episode_results: [preview],
    });
    expect(await tmdb.findDetailTvdb("801", "series")).toBeNull();
    expect(requested().searchParams.get("external_source")).toBe("tvdb_id");
  });
});

describe("playlist reuse", () => {
  const manifest =
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\nvariant.m3u8";
  const url = "https://cdn.example/master.m3u8";
  it("refreshes the underlying OneTouchTV episode when a signed URL expires", async () => {
    const source = new OnetouchtvScrapper(Provider.ONETOUCHTV);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_900_000_000_000);
      get
        .mockResolvedValueOnce({
          result: {
            sources: [{ url: `${url}?expires=1900000001` }],
            track: null,
          },
        })
        .mockResolvedValueOnce({
          result: {
            sources: [{ url: `${url}?expires=1900000020` }],
            track: [],
          },
        });
      await source.getEpisode("abc", "1");
      await source.getEpisode("abc", "1");
      expect(get).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 1_001);
      const refreshed = await source.getEpisode("abc", "1");
      expect(refreshed.result.sources[0]?.url).toContain("1900000020");
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps private headers separate and reuses an exact playlist snapshot", async () => {
    const headers = { Referer: "https://first.example" };
    const snapshot = {
      playlist: manifest,
      fetchedUrl: url,
      headerKey: headerKey(headers),
    };
    expect(
      (await probeStreamInfo(url, headers, snapshot))?.resolution?.width,
    ).toBe(1920);
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(manifest.replace("1920x1080", "1280x720"));
    expect(
      (
        await probeStreamInfo(
          url,
          { Referer: "https://second.example" },
          snapshot,
        )
      )?.resolution?.width,
    ).toBe(1280);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not reuse the previous response at the OneTouchTV redirect limit", async () => {
    const source = new OnetouchtvScrapper(Provider.ONETOUCHTV);
    const second = `https://${ONETOUCHTV_HOST}/second.m3u8`;
    const final = `https://${ONETOUCHTV_HOST}/final.m3u8`;
    get
      .mockResolvedValueOnce(`#EXTM3U\n${second}`)
      .mockResolvedValueOnce(`#EXTM3U\n${final}`)
      .mockResolvedValueOnce(manifest);
    const snapshot = await source.getFinalPlaylist(url);
    expect(snapshot).toMatchObject({ url: final, fetchedUrl: second });
    expect(
      (await probeStreamInfo(snapshot.url, undefined, snapshot))?.resolution
        ?.height,
    ).toBe(1080);
    expect(requested(2).href).toBe(final);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
