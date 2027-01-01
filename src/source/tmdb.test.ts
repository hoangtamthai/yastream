import { beforeEach, describe, expect, it, vi } from "vitest";
import { cache } from "../utils/cache.js";
import { Operation, withOperation } from "../utils/operation.js";

const { mockAxiosGet } = vi.hoisted(() => ({
  mockAxiosGet: vi.fn(),
}));

vi.mock("../utils/axios.js", () => ({
  axiosGet: mockAxiosGet,
}));

import { tmdb } from "./tmdb.js";

describe("TMDBService catalog fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cache.clearAll();
  });

  it("returns the regular search match without running fallback queries", async () => {
    mockAxiosGet.mockImplementation(async (url: string) => {
      if (url.includes("/search/tv?")) {
        return {
          results: [
            {
              id: 93405,
              name: "Squid Game",
              original_name: "오징어 게임",
              overview: "Games.",
              first_air_date: "2021-09-17",
              poster_path: "/squid.jpg",
            },
          ],
        };
      }
      if (url.includes("/tv/93405?")) {
        return {
          id: 93405,
          name: "Squid Game",
          original_name: "오징어 게임",
          overview: "Games.",
          first_air_date: "2021-09-17",
          poster_path: "/squid.jpg",
          external_ids: { imdb_id: "tt10919420" },
        };
      }
      return null;
    });

    const detail = await tmdb.searchCatalogDetail("Squid Game", "series", {
      country: "Korean",
    });

    expect(detail?.tmdbId).toBe(93405);
    expect(detail?.imdbId).toBe("tt10919420");
    expect(
      mockAxiosGet.mock.calls.some(([url]) =>
        String(url).includes("include_adult=true"),
      ),
    ).toBe(false);
  });

  it("falls back with cleaned variants and filters by catalog country", async () => {
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/tv") {
        const query = parsed.searchParams.get("query");
        const includeAdult = parsed.searchParams.get("include_adult");
        if (!includeAdult) return { results: [] };
        if (query === "Knot") {
          return {
            results: [
              {
                id: 1001,
                name: "Knot",
                original_name: "Knot",
                overview: "Wrong country",
                first_air_date: "2025-05-01",
                poster_path: "/fr.jpg",
                origin_country: ["FR"],
                original_language: "fr",
              },
              {
                id: 2002,
                name: "Knot",
                original_name: "ปม",
                overview: "Thai series",
                first_air_date: "2025-06-01",
                poster_path: "/th.jpg",
                origin_country: ["TH"],
                original_language: "th",
              },
            ],
          };
        }
        return { results: [] };
      }
      if (parsed.pathname === "/3/tv/2002") {
        return {
          id: 2002,
          name: "Knot",
          original_name: "ปม",
          overview: "Thai series",
          first_air_date: "2025-06-01",
          poster_path: "/th.jpg",
          external_ids: { imdb_id: "tt2002002" },
        };
      }
      return null;
    });

    const detail = await tmdb.searchCatalogDetail(
      "Knot (Uncut Version)",
      "series",
      { country: "Thai" },
    );

    expect(detail?.tmdbId).toBe(2002);
    expect(detail?.imdbId).toBe("tt2002002");
  });

  it("matches via TMDB alternative titles for non-weak variants", async () => {
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/tv") {
        if (!parsed.searchParams.get("include_adult")) return { results: [] };
        return {
          results: [
            {
              id: 3003,
              name: "It's Just Business",
              original_name: "Original",
              overview: "Drama",
              first_air_date: "2024-02-10",
              poster_path: "/biz.jpg",
              origin_country: ["KR"],
              original_language: "ko",
            },
          ],
        };
      }
      if (parsed.pathname === "/3/tv/3003/alternative_titles") {
        return { results: [{ title: "It's Strictly Business" }] };
      }
      if (parsed.pathname === "/3/tv/3003") {
        return {
          id: 3003,
          name: "It's Just Business",
          original_name: "Original",
          overview: "Drama",
          first_air_date: "2024-02-10",
          poster_path: "/biz.jpg",
        };
      }
      return null;
    });

    const detail = await tmdb.searchCatalogDetail(
      "It's Strictly Business",
      "series",
      { country: "Korean" },
    );

    expect(detail?.tmdbId).toBe(3003);
    expect(detail?.title).toBe("It's Just Business");
  });

  it("does not cache transient getDetailTmdb or alternative_titles failures", async () => {
    let detailAttempts = 0;
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/movie") {
        if (!parsed.searchParams.get("include_adult")) return { results: [] };
        return {
          results: [
            {
              id: 4004,
              title: "Siping",
              original_title: "Siping",
              overview: "Film",
              release_date: "2026-01-15",
              poster_path: "/siping.jpg",
              original_language: "tl",
            },
          ],
        };
      }
      if (parsed.pathname === "/3/movie/4004") {
        detailAttempts++;
        if (detailAttempts === 1) {
          return null; // simulates transient detail fetch error
        }
        return {
          id: 4004,
          title: "Siping",
          original_title: "Siping",
          overview: "Film",
          release_date: "2026-01-15",
          poster_path: "/siping.jpg",
          external_ids: { imdb_id: "tt4004004" },
        };
      }
      return null;
    });

    const first = await tmdb.searchDetailFallback(
      "Siping (2026)",
      "movie",
      "Philippine",
    );
    expect(first).toBeNull();

    const second = await tmdb.searchDetailFallback(
      "Siping (2026)",
      "movie",
      "Philippine",
    );
    expect(second?.tmdbId).toBe(4004);
    expect(second?.imdbId).toBe("tt4004004");
    expect(detailAttempts).toBe(2);
  });

  it("caches clean fallback misses so repeated lookups skip TMDB", async () => {
    mockAxiosGet.mockResolvedValue({ results: [] });

    const first = await tmdb.searchDetailFallback(
      "Nonexistent Drama (2026)",
      "series",
      "Korean",
    );
    expect(first).toBeNull();
    const callsAfterFirst = mockAxiosGet.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const second = await tmdb.searchDetailFallback(
      "Nonexistent Drama (2026)",
      "series",
      "Korean",
    );
    expect(second).toBeNull();
    expect(mockAxiosGet.mock.calls.length).toBe(callsAfterFirst);
  });

  it("does not cache a miss when alternative_titles fails transiently", async () => {
    let altAttempts = 0;
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/tv") {
        return {
          results: [
            {
              id: 5005,
              name: "Different Main Title",
              original_name: "Original",
              overview: "Drama",
              first_air_date: "2025-01-01",
              poster_path: "/alt.jpg",
              origin_country: ["KR"],
              original_language: "ko",
            },
          ],
        };
      }
      if (parsed.pathname === "/3/tv/5005/alternative_titles") {
        altAttempts++;
        if (altAttempts === 1) {
          throw new Error("Transient TMDB timeout");
        }
        return { results: [{ title: "My Fallback Title" }] };
      }
      if (parsed.pathname === "/3/tv/5005") {
        return {
          id: 5005,
          name: "Different Main Title",
          original_name: "Original",
          overview: "Drama",
          first_air_date: "2025-01-01",
          poster_path: "/alt.jpg",
        };
      }
      return null;
    });

    const first = await tmdb.searchDetailFallback(
      "My Fallback Title",
      "series",
      "Korean",
    );
    expect(first).toBeNull();

    const second = await tmdb.searchDetailFallback(
      "My Fallback Title",
      "series",
      "Korean",
    );
    expect(second?.tmdbId).toBe(5005);
    expect(altAttempts).toBe(2);
  });

  it("uses options.year during fallback when rawTitle has no trailing year", async () => {
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/tv") {
        if (!parsed.searchParams.get("include_adult")) return { results: [] };
        return {
          results: [
            {
              id: 6001,
              name: "Autumn Tale",
              original_name: "Autumn Tale",
              overview: "Old version",
              first_air_date: "2000-09-18",
              poster_path: "/old.jpg",
              origin_country: ["KR"],
              original_language: "ko",
            },
            {
              id: 6002,
              name: "Autumn Tale",
              original_name: "Autumn Tale",
              overview: "Remake",
              first_air_date: "2025-09-18",
              poster_path: "/new.jpg",
              origin_country: ["KR"],
              original_language: "ko",
            },
          ],
        };
      }
      if (parsed.pathname === "/3/tv/6002") {
        return {
          id: 6002,
          name: "Autumn Tale",
          original_name: "Autumn Tale",
          overview: "Remake",
          first_air_date: "2025-09-18",
          poster_path: "/new.jpg",
        };
      }
      return null;
    });

    const detail = await tmdb.searchCatalogDetail(
      "Autumn Tale (Uncut Version)",
      "series",
      { year: 2025, country: "Korean" },
    );

    expect(detail?.tmdbId).toBe(6002);
  });

  it("returns a lightweight preview in searchPreviewFallback without fetching full details and ignores year 0", async () => {
    mockAxiosGet.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/3/search/tv") {
        return {
          results: [
            {
              id: 7007,
              name: "Knot",
              original_name: "ปม",
              overview: "Thai series",
              first_air_date: "2025-06-01",
              poster_path: "/th.jpg",
              origin_country: ["TH"],
              original_language: "th",
            },
          ],
        };
      }
      return null;
    });

    const preview = await tmdb.searchPreviewFallback(
      "Knot (Uncut Version)",
      "series",
      "TH",
      0,
    );

    expect(preview).toMatchObject({
      tmdbId: 7007,
      title: "Knot",
      year: 2025,
    });
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(
      mockAxiosGet.mock.calls.some(([url]) => String(url).includes("/3/tv/7007")),
    ).toBe(false);
  });

  it("marks operation incomplete and does not cache when fallback search fails transiently", async () => {
    mockAxiosGet.mockRejectedValueOnce(new Error("TMDB timeout"));
    const op: Operation = {};
    const first = await withOperation(op, () =>
      tmdb.searchPreviewFallback("Knot (Uncut Version)", "series", "Thai"),
    );
    expect(first).toBeNull();
    expect(op.incomplete).toBe(true);

    mockAxiosGet.mockResolvedValueOnce({
      results: [
        {
          id: 7008,
          name: "Knot",
          original_name: "ปม",
          overview: "Thai series",
          first_air_date: "2025-06-01",
          poster_path: "/th.jpg",
          origin_country: ["TH"],
          original_language: "th",
        },
      ],
    });
    const second = await tmdb.searchPreviewFallback(
      "Knot (Uncut Version)",
      "series",
      "Thai",
    );
    expect(second?.tmdbId).toBe(7008);
  });
});
