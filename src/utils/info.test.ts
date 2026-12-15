import { describe, expect, it, vi } from "vitest";

vi.mock("./axios.js", () => ({ axiosGet: vi.fn() }));
vi.mock("./error.js", () => ({
  handleError: vi.fn(),
  ProbeInfoError: class ProbeInfoError extends Error {},
}));

const { getFfprobeArgs, getProbeInfo, sanitizeRequestHeaders } = await import(
  "./info.js"
);

describe("sanitizeRequestHeaders", () => {
  it("strips hop-by-hop headers, canonicalizes names, and removes CR/LF", () => {
    const cleaned = sanitizeRequestHeaders({
      "user-agent": "Dalvik/2.1.0\r\nEvil: injected",
      connection: "keep-alive",
      te: "trailers",
      cookie: "Edge-Cache-Cookie=abc",
      referer: "https://example.com/embed/1",
      origin: "https://example.com",
      empty: "   ",
    });

    expect(cleaned).toEqual({
      "User-Agent": "Dalvik/2.1.0Evil: injected",
      Cookie: "Edge-Cache-Cookie=abc",
      Referer: "https://example.com/embed/1",
      Origin: "https://example.com",
    });
  });

  it("returns undefined when no valid headers remain", () => {
    expect(sanitizeRequestHeaders(undefined)).toBeUndefined();
    expect(
      sanitizeRequestHeaders({ connection: "keep-alive", te: "trailers" }),
    ).toBeUndefined();
  });
});

describe("getFfprobeArgs", () => {
  it("keeps a URL with shell metacharacters as one opaque argument", async () => {
    const url =
      "https://hls08.cdnvideo11.shop/hls08/13610/Ep1.v434_index.m3u8";

    const args = getFfprobeArgs(url);
    console.log(args);
    const info = await getProbeInfo(url);
    console.log(JSON.stringify(info));

    expect(args.at(-1)).toBe(url);
    expect(args.filter((arg) => arg === url)).toHaveLength(1);
    expect(args).toContain("-show_entries");
    expect(args.join(" ")).not.toContain(`"${url}"`);
  });

  it("includes sanitized -headers argument before the URL", () => {
    const url = "https://example.com/stream/index_web.mpd";
    const args = getFfprobeArgs(url, {
      "user-agent": "Dalvik/2.1.0",
      connection: "keep-alive",
      cookie: "Edge-Cache-Cookie=abc",
    });

    const headersIdx = args.indexOf("-headers");
    expect(headersIdx).toBeGreaterThan(-1);
    expect(args[headersIdx + 1]).toBe(
      "User-Agent: Dalvik/2.1.0\r\nCookie: Edge-Cache-Cookie=abc\r\n",
    );
    expect(args.at(-1)).toBe(url);
  });
});
