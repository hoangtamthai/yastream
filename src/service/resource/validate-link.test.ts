import { Stream } from "@stremio-addon/sdk";
import axios, { AxiosError } from "axios";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cache } from "../../utils/cache.js";
import * as infoUtil from "../../utils/info.js";
import { Operation, withOperation } from "../../utils/operation.js";
import {
  checkLink,
  checkPixeldrainLink,
  filterWorkingStreams,
  isValidDashManifest,
  isValidHlsPlaylist,
  markStreamVerified,
  prepareWorkingStreams,
  validateLink,
} from "./validate-link.js";

function axiosStatusError(status: number, code = "ERR_BAD_REQUEST") {
  return Object.assign(new AxiosError(`HTTP ${status}`, code), {
    response: { status, headers: {} },
  });
}

beforeEach(() => {
  cache.clearAll();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("manifest helpers", () => {
  it("validates HLS playlists including BOM and master playlists", () => {
    expect(isValidHlsPlaylist("#EXTM3U\n#EXTINF:5,\nseg.ts\n")).toBe(true);
    expect(
      isValidHlsPlaylist(
        "\uFEFF#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nhigh.m3u8\n",
      ),
    ).toBe(true);
    expect(isValidHlsPlaylist("#EXTM3U\n#EXT-X-ENDLIST\n")).toBe(false);
    expect(isValidHlsPlaylist("<html>404</html>")).toBe(false);
  });

  it("validates DASH manifests", () => {
    expect(
      isValidDashManifest('<?xml version="1.0"?><MPD type="static"></MPD>'),
    ).toBe(true);
    expect(isValidDashManifest("<MPD></MPD>")).toBe(true);
    expect(isValidDashManifest("<html>Not found</html>")).toBe(false);
  });
});

describe("checkLink", () => {
  it("rejects unsafe and already-expired signed URLs as dead without network calls", async () => {
    const get = vi.spyOn(axios, "get");
    expect(await checkLink("http://127.0.0.1/video.m3u8")).toEqual({
      status: "dead",
      reason: "unsafe_url",
    });
    expect(
      await checkLink("https://media.example/video.m3u8?expires=1000000000"),
    ).toEqual({
      status: "dead",
      reason: "expired",
    });
    expect(get).not.toHaveBeenCalled();
  });

  it("validates HLS, DASH, and extensionless HLS playlists", async () => {
    const get = vi.spyOn(axios, "get");

    get.mockResolvedValueOnce({
      status: 200,
      data: Buffer.from("#EXTM3U\n#EXTINF:6,\npart1.ts\n"),
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
    const hls = await checkLink("https://media.example/live.m3u8");
    expect(hls.status).toBe("ok");
    if (hls.status === "ok") {
      expect(hls.media.playlist).toContain("#EXTINF:6,");
    }

    get.mockResolvedValueOnce({
      status: 200,
      data: Buffer.from('<?xml version="1.0"?><MPD></MPD>'),
      headers: { "content-type": "application/dash+xml" },
    });
    const dash = await checkLink("https://media.example/manifest.mpd", {
      Referer: "https://player.example/",
    });
    expect(dash.status).toBe("ok");

    get.mockResolvedValueOnce({
      status: 200,
      data: Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500\nv.m3u8\n"),
      headers: { "content-type": "application/x-mpegurl" },
    });
    const proxyHls = await checkLink("https://proxy.example/stream/abc123");
    expect(proxyHls.status).toBe("ok");
  });

  it("early-stops streaming large HLS manifests on the first valid chunk when fullPlaylist is false", async () => {
    const stream = new PassThrough();
    const destroySpy = vi.spyOn(stream, "destroy");
    vi.spyOn(axios, "get").mockResolvedValueOnce({
      status: 200,
      data: stream,
      headers: {
        "content-type": "application/vnd.apple.mpegurl",
        "content-length": "200000",
      },
    });

    const pending = checkLink("https://media.example/large-episode.m3u8");
    // Emit only the first valid chunk; never call stream.end()
    stream.write("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n");

    const res = await pending;
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.media.playlist).toBeNull();
    }
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("accepts octet-stream video ranges with MP4/MKV magic bytes and rejects HTML/text payloads", async () => {
    const get = vi.spyOn(axios, "get");

    const mp4Header = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    get.mockResolvedValueOnce({
      status: 206,
      data: mp4Header,
      headers: {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-11/50000",
      },
    });
    expect((await checkLink("https://media.example/movie.mp4")).status).toBe(
      "ok",
    );

    const mkvHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
    get.mockResolvedValueOnce({
      status: 206,
      data: mkvHeader,
      headers: {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-7/999999",
      },
    });
    expect((await checkLink("https://media.example/episode.mkv")).status).toBe(
      "ok",
    );

    get.mockResolvedValueOnce({
      status: 206,
      data: Buffer.from("<html>blocked</html>"),
      headers: {
        "content-type": "application/octet-stream",
        "content-range": "bytes 0-19/20",
      },
    });
    expect((await checkLink("https://media.example/fake.mp4")).status).toBe(
      "dead",
    );
  });

  it("falls back to HEAD when a non-ranged server exceeds maxContentLength", async () => {
    const get = vi.spyOn(axios, "get");
    const head = vi.spyOn(axios, "head");

    get.mockRejectedValueOnce(
      new AxiosError(
        "maxContentLength size of 4096 exceeded",
        AxiosError.ERR_BAD_RESPONSE,
      ),
    );
    head.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "1048576" },
    });
    expect((await checkLink("https://media.example/no-range.mp4")).status).toBe(
      "ok",
    );
    expect(head).toHaveBeenCalledTimes(1);

    get.mockRejectedValueOnce(
      new AxiosError(
        "maxContentLength size of 4096 exceeded",
        AxiosError.ERR_BAD_RESPONSE,
      ),
    );
    head.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    expect(
      (await checkLink("https://media.example/error-page.mp4")).status,
    ).toBe("dead");
  });

  it("distinguishes permanent dead HTTP responses from transient failures", async () => {
    const get = vi.spyOn(axios, "get");

    get.mockRejectedValueOnce(axiosStatusError(404));
    expect(await checkLink("https://media.example/missing.m3u8")).toEqual({
      status: "dead",
      reason: "http_404",
    });

    get.mockRejectedValueOnce(axiosStatusError(403));
    expect(await checkLink("https://media.example/revoked.m3u8")).toEqual({
      status: "dead",
      reason: "http_403",
    });

    get.mockRejectedValueOnce(axiosStatusError(503, "ERR_BAD_RESPONSE"));
    expect(await checkLink("https://media.example/overloaded.m3u8")).toEqual({
      status: "error",
      reason: "http_503",
    });

    get.mockRejectedValueOnce(axiosStatusError(429));
    expect(await checkLink("https://media.example/limited.m3u8")).toEqual({
      status: "error",
      reason: "http_429",
    });

    get.mockRejectedValueOnce(new AxiosError("timeout", "ECONNABORTED"));
    expect(await checkLink("https://media.example/slow.m3u8")).toEqual({
      status: "error",
      reason: "ECONNABORTED",
    });
  });

  it("allows safe cross-origin redirects with default UA while blocking cross-origin redirects with custom headers", async () => {
    const get = vi.spyOn(axios, "get").mockResolvedValue({
      status: 200,
      data: Buffer.from("#EXTM3U\n#EXTINF:5,\nseg.ts\n"),
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });

    await validateLink("https://cdn1.example/a.m3u8");
    const defaultConfig = get.mock.calls[0]![1]!;
    expect(defaultConfig.headers).toHaveProperty("User-Agent");
    expect(() =>
      defaultConfig.beforeRedirect!(
        { href: "https://cdn2.other.example/a.m3u8" },
        { headers: {}, statusCode: 302 },
        { url: "https://cdn1.example/a.m3u8", method: "GET", headers: {} },
      ),
    ).not.toThrow();

    await validateLink("https://cdn1.example/b.m3u8", {
      Cookie: "session=secret",
    });
    const customConfig = get.mock.calls[1]![1]!;
    expect(() =>
      customConfig.beforeRedirect!(
        { href: "https://cdn2.other.example/b.m3u8" },
        { headers: {}, statusCode: 302 },
        { url: "https://cdn1.example/b.m3u8", method: "GET", headers: {} },
      ),
    ).toThrow("Invalid media redirect");
  });
});

describe("checkPixeldrainLink", () => {
  it("detects working, rate-limited, deleted, and transiently failing pixeldrain links", async () => {
    const get = vi.spyOn(axios, "get");

    get.mockResolvedValueOnce({
      status: 200,
      data: { success: true, id: "abc123", can_download: true },
    });
    expect(await checkPixeldrainLink("https://pixeldrain.com/u/abc123")).toEqual(
      { status: "ok", canDownload: true },
    );

    get.mockResolvedValueOnce({
      status: 200,
      data: { success: true, id: "limited1", can_download: false },
    });
    expect(
      await checkPixeldrainLink("https://pixeldrain.com/u/limited1"),
    ).toEqual({ status: "ok", canDownload: false });

    get.mockRejectedValueOnce(axiosStatusError(404));
    expect(await checkPixeldrainLink("https://pixeldrain.com/u/gone404")).toEqual(
      { status: "dead", reason: "http_404" },
    );

    get.mockResolvedValueOnce({
      status: 200,
      data: { success: false, value: "file_not_found" },
    });
    expect(
      await checkPixeldrainLink("https://pixeldrain.com/u/missing200"),
    ).toEqual({ status: "dead", reason: "file_not_found" });

    // Cloudflare 403 / 503 on Pixeldrain info API is treated as transient error, not dead
    get.mockRejectedValueOnce(axiosStatusError(403));
    expect(await checkPixeldrainLink("https://pixeldrain.com/u/cf403")).toEqual({
      status: "error",
      reason: "http_403",
    });
  });
});

describe("filterWorkingStreams", () => {
  it("preserves notices and verified streams, unwraps MediaFlowProxy, passes proxyHeaders, and filters dead links", async () => {
    const get = vi.spyOn(axios, "get").mockImplementation(async (target) => {
      const url = String(target);
      if (url === "https://cdn.example/working.m3u8") {
        return {
          status: 200,
          data: Buffer.from("#EXTM3U\n#EXTINF:5,\nseg.ts\n"),
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        };
      }
      if (url === "https://cdn.example/dash.mpd") {
        return {
          status: 200,
          data: Buffer.from('<?xml version="1.0"?><MPD></MPD>'),
          headers: { "content-type": "application/dash+xml" },
        };
      }
      throw axiosStatusError(404);
    });

    const notice: Stream = {
      name: "Queue",
      externalUrl: "https://addon.example/",
    };
    const preVerified = markStreamVerified<Stream>({
      name: "Verified",
      url: "https://addon.example/api/cfg/redirect/https%3A%2F%2Fpixeldrain.com%2Fu%2Fabc",
    });
    const mfpStream: Stream = {
      name: "Proxied",
      url: `https://mfp.example/proxy/hls/manifest.m3u8?d=${encodeURIComponent("https://cdn.example/working.m3u8")}&api_password=secret`,
    };
    const headerStream: Stream = {
      name: "DASH",
      url: "https://cdn.example/dash.mpd",
      behaviorHints: {
        proxyHeaders: { request: { Referer: "https://origin.example/" } },
      },
    };
    const deadStream: Stream = {
      name: "Dead",
      url: "https://cdn.example/dead.m3u8",
    };

    const op: Operation = {};
    const result = await withOperation(op, () =>
      filterWorkingStreams([
        notice,
        preVerified,
        mfpStream,
        headerStream,
        deadStream,
      ]),
    );

    expect(result).toEqual([notice, preVerified, mfpStream, headerStream]);
    expect(op.incomplete).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls.map(([u]) => u)).toEqual([
      "https://cdn.example/working.m3u8",
      "https://cdn.example/dash.mpd",
      "https://cdn.example/dead.m3u8",
    ]);
    expect(get.mock.calls[1]![1]?.headers).toMatchObject({
      Referer: "https://origin.example/",
    });
  });

  it("caches positive checks briefly and does not cache dead or transient failures", async () => {
    const get = vi.spyOn(axios, "get");

    get.mockResolvedValueOnce({
      status: 200,
      data: Buffer.from("#EXTM3U\n#EXTINF:5,\nseg.ts\n"),
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
    expect((await checkLink("https://media.example/cached.m3u8")).status).toBe(
      "ok",
    );
    expect((await checkLink("https://media.example/cached.m3u8")).status).toBe(
      "ok",
    );
    expect(get).toHaveBeenCalledTimes(1);

    get.mockRejectedValueOnce(axiosStatusError(404));
    get.mockResolvedValueOnce({
      status: 200,
      data: Buffer.from("#EXTM3U\n#EXTINF:5,\nseg.ts\n"),
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
    expect(
      (await checkLink("https://media.example/recovering.m3u8")).status,
    ).toBe("dead");
    expect(
      (await checkLink("https://media.example/recovering.m3u8")).status,
    ).toBe("ok");
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("marks operation incomplete when a check fails transiently", async () => {
    vi.spyOn(axios, "get").mockRejectedValueOnce(
      axiosStatusError(503, "ERR_BAD_RESPONSE"),
    );
    const op: Operation = {};
    const result = await withOperation(op, () =>
      filterWorkingStreams([
        { name: "Flaky", url: "https://cdn.example/flaky.m3u8" },
      ]),
    );
    expect(result).toEqual([]);
    expect(op.incomplete).toBe(true);
  });
});

describe("prepareWorkingStreams with config.info", () => {
  it("probes only working links, reuses validated HLS playlists, skips skipProbe streams, and preserves multi-line descriptions", async () => {
    const masterPlaylist =
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nhigh.m3u8\n";
    vi.spyOn(axios, "get").mockImplementation(async (target) => {
      if (String(target) === "https://cdn.example/master.m3u8") {
        return {
          status: 200,
          data: Buffer.from(masterPlaylist),
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        };
      }
      throw axiosStatusError(404);
    });
    const probe = vi.spyOn(infoUtil, "probeStreamInfo");

    const liveStream: Stream = {
      name: "yastream\nasiantv",
      description: "Squid Game S01E01\nEnglish Sub | CDN #1",
      url: "https://cdn.example/master.m3u8",
      behaviorHints: {
        notWebReady: true,
        filename: "Squid Game S01E01-asiantv",
      },
    };
    const deadStream: Stream = {
      name: "yastream\nasiantv",
      description: "Squid Game S01E01\nEnglish Sub | Dead",
      url: "https://cdn.example/dead.m3u8",
    };
    const dbStream = markStreamVerified<Stream>(
      {
        name: "yastream\npixeldrain",
        description: "Squid Game S01E01\n2.50 GB | 1080p",
        url: "https://pixeldrain.com/api/file/abc",
      },
      { skipProbe: true },
    );

    const result = await prepareWorkingStreams(
      [liveStream, deadStream, dbStream],
      true,
    );
    expect(result).toHaveLength(2);
    expect(result[0]?.description).toBe(
      "Squid Game S01E01\n1080p\nEnglish Sub | CDN #1",
    );
    expect(result[0]?.behaviorHints?.filename).toBe(
      "Squid Game S01E01\n1080p-asiantv",
    );
    expect(result[1]).toBe(dbStream);
    // probeStreamInfo was ONLY called for the working live stream (never dead or skipProbe)
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(
      "https://cdn.example/master.m3u8",
      undefined,
      expect.objectContaining({ playlist: masterPlaylist }),
    );
  });
});
