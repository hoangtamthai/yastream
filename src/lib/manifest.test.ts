import { describe, expect, it } from "vitest";
import {
  buildManifest,
  cloneDefaultConfig,
  decodeConfig,
  defaultConfig,
  encodeConfig,
  Prefix,
} from "./manifest.js";

describe("manifest config encoding", () => {
  it("round-trips custom poster config using URL-safe base64url", () => {
    const cfg = cloneDefaultConfig();
    cfg.poster = "custom";
    cfg.posterUrl =
      "  https://posters.example.com/{prefix}/{imdbId}.jpg?style=glass&fallback=true  ";

    const encoded = encodeConfig(cfg);
    expect(encoded).not.toMatch(/[+/=]/);

    const decoded = decodeConfig(encoded);
    expect(decoded.poster).toBe("custom");
    expect(decoded.posterUrl).toBe(
      "https://posters.example.com/{prefix}/{imdbId}.jpg?style=glass&fallback=true",
    );
  });

  it("decodes legacy standard base64 configs without posterUrl", () => {
    const legacyPayload = {
      catalog: ["kisskh"],
      stream: ["kisskh"],
      catalogs: ["kisskh.series.Korean"],
      nsfw: true,
      info: true,
      meta: false,
      poster: "erdb",
    };
    const legacyEncoded = Buffer.from(
      JSON.stringify(legacyPayload),
      "utf-8",
    ).toString("base64");

    const decoded = decodeConfig(legacyEncoded);
    expect(decoded.poster).toBe("erdb");
    expect(decoded.posterUrl).toBe("");
    expect(decoded.nsfw).toBe(true);
    expect(decoded.meta).toBe(false);
  });

  it("falls back to default poster on invalid poster value and non-string posterUrl", () => {
    const badEncoded = Buffer.from(
      JSON.stringify({
        poster: "unknown-provider",
        posterUrl: 12345,
      }),
      "utf-8",
    ).toString("base64url");

    const decoded = decodeConfig(badEncoded);
    expect(decoded.poster).toBe(defaultConfig.poster);
    expect(decoded.posterUrl).toBe("");
  });

  it("rejects oversized configs, unsafe mfpUrl, and spoofed ip fields", () => {
    expect(decodeConfig("A".repeat(9000))).toEqual(defaultConfig);

    const encodedUnsafe = Buffer.from(
      JSON.stringify({
        mfpUrl: "http://127.0.0.1:8888",
        ip: "1.2.3.4",
      }),
      "utf-8",
    ).toString("base64url");

    const decoded = decodeConfig(encodedUnsafe);
    expect(decoded.mfpUrl).toBe("");
    expect(decoded.ip).toBe("");
  });

  it("includes Prefix.MKVDRAMA in manifest idPrefixes", () => {
    const manifest = buildManifest();
    expect(manifest.idPrefixes).toContain(Prefix.MKVDRAMA);
  });
});
