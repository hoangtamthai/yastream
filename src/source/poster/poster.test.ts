import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloneDefaultConfig, Prefix } from "../../lib/manifest.js";

const mockAxiosHead = vi.fn();

vi.mock("../../utils/axios.js", () => ({
  axiosHead: mockAxiosHead,
}));

vi.mock("../../utils/env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/env.js")>();
  return {
    ENV: {
      ...actual.ENV,
      RPDB_API_KEY: "test-rpdb-key",
      TMDB_KEY: "test-tmdb-key",
    },
  };
});

const { buildPosterUrl, getPosterUrl } = await import("./poster.js");

describe("poster resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("expands all custom poster placeholders for IMDb+TMDB movies and series", async () => {
    mockAxiosHead.mockResolvedValue(true);
    const cfg = cloneDefaultConfig();
    cfg.poster = "custom";
    cfg.posterUrl =
      "https://posters.example.com/{prefix}/{id}/{imdbId}/{tmdbId}/{type}/{tmdbType}.jpg?fallback=true";

    const seriesUrl = await getPosterUrl(
      {
        prefix: Prefix.IMDB,
        id: "tt10919420",
        imdbId: "tt10919420",
        tmdbId: "93405",
        type: "series",
        fallbackUrl: "https://fallback.example/series.jpg",
      },
      cfg,
    );
    expect(seriesUrl).toBe(
      "https://posters.example.com/imdb/tt10919420/tt10919420/93405/series/tv.jpg?fallback=true",
    );

    const movieUrl = await getPosterUrl(
      {
        prefix: Prefix.TMDB,
        id: "550",
        imdbId: "tt0137523",
        tmdbId: "550",
        type: "movie",
        fallbackUrl: "https://fallback.example/movie.jpg",
      },
      cfg,
    );
    expect(movieUrl).toBe(
      "https://posters.example.com/tmdb/550/tt0137523/550/movie/movie.jpg?fallback=true",
    );
    expect(mockAxiosHead).toHaveBeenCalledTimes(2);
  });

  it("falls back without calling axiosHead when a referenced placeholder is missing", async () => {
    const cfg = cloneDefaultConfig();
    cfg.poster = "custom";
    cfg.posterUrl = "https://posters.example.com/imdb/{imdbId}.jpg";

    const result = await getPosterUrl(
      {
        prefix: Prefix.TMDB,
        id: "93405",
        tmdbId: "93405",
        type: "series",
        fallbackUrl: "https://fallback.example/tmdb.jpg",
      },
      cfg,
    );
    expect(result).toBe("https://fallback.example/tmdb.jpg");
    expect(mockAxiosHead).not.toHaveBeenCalled();
  });

  it("falls back without calling axiosHead when custom posterUrl is empty or unsafe", async () => {
    const unsafeTemplates = [
      "",
      "   ",
      "http://localhost:8080/{id}.jpg",
      "http://127.0.0.1/{id}.jpg",
      "http://169.254.169.254/{id}.jpg",
      "http://flaresolverr:8191/{id}.jpg",
      "file:///etc/{id}",
    ];

    for (const posterUrl of unsafeTemplates) {
      const cfg = cloneDefaultConfig();
      cfg.poster = "custom";
      cfg.posterUrl = posterUrl;

      const result = await getPosterUrl(
        {
          prefix: Prefix.IMDB,
          id: "tt10919420",
          imdbId: "tt10919420",
          type: "series",
          fallbackUrl: "https://fallback.example/safe.jpg",
        },
        cfg,
      );
      expect(result).toBe("https://fallback.example/safe.jpg");
    }
    expect(mockAxiosHead).not.toHaveBeenCalled();
  });

  it("falls back to fallbackUrl when axiosHead returns false", async () => {
    mockAxiosHead.mockResolvedValue(false);
    const cfg = cloneDefaultConfig();
    cfg.poster = "custom";
    cfg.posterUrl = "https://posters.example.com/{id}.jpg";

    const result = await getPosterUrl(
      {
        prefix: Prefix.IMDB,
        id: "tt10919420",
        type: "series",
        fallbackUrl: "https://fallback.example/missing.jpg",
      },
      cfg,
    );
    expect(result).toBe("https://fallback.example/missing.jpg");
    expect(mockAxiosHead).toHaveBeenCalledTimes(1);
  });

  it("guards redirects via beforeRedirect for custom poster URLs", async () => {
    mockAxiosHead.mockResolvedValue(true);
    const cfg = cloneDefaultConfig();
    cfg.poster = "custom";
    cfg.posterUrl = "https://posters.example.com/{id}.jpg";

    await getPosterUrl(
      {
        prefix: Prefix.IMDB,
        id: "tt10919420",
        type: "series",
        fallbackUrl: "https://fallback.example/safe.jpg",
      },
      cfg,
    );

    const requestConfig = mockAxiosHead.mock.calls[0]?.[1];
    expect(requestConfig?.maxRedirects).toBe(3);
    expect(typeof requestConfig?.beforeRedirect).toBe("function");

    expect(() =>
      requestConfig.beforeRedirect({ href: "http://127.0.0.1/secret.jpg" }),
    ).toThrow();
    expect(() =>
      requestConfig.beforeRedirect({ href: "https://cdn.example.com/poster.jpg" }),
    ).not.toThrow();
  });

  it("preserves built-in rpdb, erdb, and xrdb poster URLs", () => {
    const param = {
      prefix: Prefix.IMDB,
      id: "tt10919420",
      type: "series" as const,
      fallbackUrl: "https://fallback.example/default.jpg",
    };

    expect(buildPosterUrl({ poster: "rpdb", posterUrl: "" }, param)).toBe(
      "https://api.ratingposterdb.com/test-rpdb-key/imdb/poster-default/tt10919420.jpg?fallback=true",
    );
    expect(buildPosterUrl({ poster: "erdb", posterUrl: "" }, param)).toContain(
      "https://easyratingsdb.com/poster/tt10919420.jpg?tmdbKey=test-tmdb-key&",
    );
    expect(buildPosterUrl({ poster: "xrdb", posterUrl: "" }, param)).toContain(
      "https://xrdb.ibbylabs.dev/poster/tt10919420.jpg?tmdbKey=test-tmdb-key&",
    );
  });
});
