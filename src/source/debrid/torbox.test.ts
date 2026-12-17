import { describe, expect, it } from "vitest";
import { cloneDefaultConfig } from "../../lib/manifest.js";
import { hashMD5 } from "../../utils/crypto.js";
import { checkCache, createWebdl, requestWebdl } from "./torbox.js";

const runLive =
  process.env["RUN_LIVE_SCRAPER_TESTS"] === "1" &&
  Boolean(process.env["TORBOX_API_KEY"]);

describe("TorBox", () => {
  it("computes deterministic MD5 cache hashes for hoster links", () => {
    expect(hashMD5("https://gofile.io/d/Ue3c5m")).toHaveLength(32);
    expect(hashMD5("https://pixeldrain.com/api/file/CrrgsbVb")).toHaveLength(
      32,
    );
  });

  it("throws TorboxAuthError when no API key is configured", async () => {
    const config = cloneDefaultConfig();
    config.tbKey = "";
    await expect(
      checkCache(
        { hashes: [hashMD5("https://gofile.io/d/Ue3c5m")], format: "list" },
        config,
      ),
    ).rejects.toThrow("TorBox API key is required");
  });

  describe.runIf(runLive)("live TorBox API", () => {
    it("checks cache hashes via TorBox API", async () => {
      const config = cloneDefaultConfig();
      config.tbKey = process.env["TORBOX_API_KEY"] || "";
      const data = await checkCache(
        {
          hashes: [
            hashMD5("https://gofile.io/d/Ue3c5m"),
            hashMD5("https://pixeldrain.com/api/file/CrrgsbVb"),
          ],
          format: "list",
        },
        config,
      );
      expect(data).not.toBeNull();
      expect(typeof createWebdl).toBe("function");
      expect(typeof requestWebdl).toBe("function");
    }, 15000);
  });
});
