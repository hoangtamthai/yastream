import { AxiosError, AxiosHeaders } from "axios";
import { describe, expect, it, vi } from "vitest";
import { FuseError, handleError } from "./error.js";
import { extractPgCause, formatError, Logger, sanitizeUrl } from "./logger.js";

describe("sanitizeUrl", () => {
  it("redacts sensitive query parameters and RPDB API keys", () => {
    expect(
      sanitizeUrl(
        "https://easyratingsdb.com/poster/tt12345.jpg?tmdbKey=secret123&lang=en",
      ),
    ).toBe(
      "https://easyratingsdb.com/poster/tt12345.jpg?tmdbKey=%5BREDACTED%5D&lang=en",
    );

    expect(
      sanitizeUrl(
        "https://kisskh.do/api/Sub/1234?kkey=A63500805996C5C28562B76137784B14",
      ),
    ).toBe("https://kisskh.do/api/Sub/1234?kkey=%5BREDACTED%5D");

    expect(
      sanitizeUrl(
        "https://api.ratingposterdb.com/t0-my-secret-key/imdb/poster-default/tt12345.jpg?fallback=true",
      ),
    ).toBe(
      "https://api.ratingposterdb.com/[REDACTED]/imdb/poster-default/tt12345.jpg?fallback=true",
    );

    expect(
      sanitizeUrl(
        "https://api.top-streaming.stream/tp-my-secret-key/imdb/poster-default/tt12345.jpg?fallback=true",
      ),
    ).toBe(
      "https://api.top-streaming.stream/[REDACTED]/imdb/poster-default/tt12345.jpg?fallback=true",
    );
  });
});

describe("formatError & handleError", () => {
  it("unwraps Drizzle/Postgres cause instead of dumping raw SQL", () => {
    const pgCause = Object.assign(
      new Error('duplicate key value violates unique constraint "uq_stream_url"'),
      {
        code: "23505",
        constraint: "uq_stream_url",
        detail: "Key (url)=(https://example.com/ep1.m3u8) already exists.",
      },
    );
    const drizzleErr = new Error(
      'Failed query: insert into "stream" (...) values (...)',
      { cause: pgCause },
    );

    const formatted = formatError(drizzleErr);
    expect(formatted).toBe(
      "PG 23505 (uq_stream_url): Key (url)=(https://example.com/ep1.m3u8) already exists.",
    );

    const logger = new Logger("DB");
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    handleError(drizzleErr, logger, "Failed to upsert streams kisskh:1:1:1");
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to upsert streams kisskh:1:1:1 | PG 23505 (uq_stream_url): Key (url)=(https://example.com/ep1.m3u8) already exists.",
    );
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("formats Axios CanceledError as timeout and HTTP errors concisely", () => {
    const canceled = new AxiosError("canceled", "ERR_CANCELED");
    expect(formatError(canceled)).toMatch(/^timeout \(\d+ms\)$/);

    const http404 = new AxiosError(
      "Request failed with status code 404",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 404,
        statusText: "Not Found",
        headers: new AxiosHeaders(),
        config: { headers: new AxiosHeaders() },
        data: null,
      },
    );
    expect(formatError(http404)).toBe("HTTP 404 Not Found");
  });

  it("formats AppError without duplicate prefixes and omits empty message separator", () => {
    const err = new FuseError("FUSE filtered all results | Title");
    const logger = new Logger("KKPHIM");
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    handleError(err, logger, "Failed to get streams Title");
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to get streams Title | [FUSE] FUSE filtered all results | Title",
    );

    warnSpy.mockClear();
    handleError(err, logger);
    expect(warnSpy).toHaveBeenCalledWith(
      "[FUSE] FUSE filtered all results | Title",
    );
  });

  it("unwraps fetch failed cause", () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
      code: "ECONNREFUSED",
    });
    const fetchErr = new TypeError("fetch failed", { cause });
    expect(formatError(fetchErr)).toContain("ECONNREFUSED");
  });

  it("redacts nested d= URLs and cache-key prefixed URLs in sanitizeUrl", () => {
    const nested =
      "https://proxy.example.com/proxy?api_password=topsecret&d=https%3A%2F%2Fapi.ratingposterdb.com%2Frpdbkey123%2Fimdb%2Fposter.jpg%3Ftoken%3Dabc";
    const redactedNested = sanitizeUrl(nested);
    expect(redactedNested).not.toContain("topsecret");
    expect(redactedNested).not.toContain("rpdbkey123");
    expect(redactedNested).not.toContain("abc");

    const prefixed = sanitizeUrl(
      "head:url:https://cdn.example.com/video.mp4?token=secret999&v=1",
    );
    expect(prefixed.startsWith("head:url:https://cdn.example.com")).toBe(true);
    expect(prefixed).not.toContain("secret999");
  });

  it("extracts PostgreSQL SQLSTATE from code or errno without confusing Node codes", () => {
    expect(extractPgCause({ code: "23505", detail: "dup" })).toEqual({
      code: "23505",
      detail: "dup",
    });
    expect(extractPgCause({ errno: "42P01", message: "missing" })).toEqual({
      code: "42P01",
      message: "missing",
    });
    expect(extractPgCause({ code: "ECONNREFUSED" })).toBeNull();
  });
});
