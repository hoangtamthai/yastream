import { describe, expect, it } from "vitest";
import { getHosterFromUrl, Hoster, isHosterUrl } from "./hoster.js";
import {
  filterPixeldrainUrls,
  getPixeldrainDownloadUrl,
  getPixeldrainFileId,
  getPixeldrainInfoUrl,
} from "./pixeldrain.js";

describe("Pixeldrain Hoster", () => {
  it("converts a pixeldrain share URL to its direct API file and info URLs", () => {
    expect(getPixeldrainFileId("https://pixeldrain.com/u/wimmXq88")).toBe(
      "wimmXq88",
    );
    expect(
      getPixeldrainFileId("https://pixeldrain.com/api/file/wimmXq88/"),
    ).toBe("wimmXq88");
    expect(getPixeldrainFileId("https://evil.example/u/wimmXq88")).toBeNull();
    expect(getPixeldrainInfoUrl("https://pixeldrain.com/u/wimmXq88")).toBe(
      "https://pixeldrain.com/api/file/wimmXq88/info",
    );
    expect(getPixeldrainDownloadUrl("https://pixeldrain.com/u/wimmXq88")).toBe(
      "https://pixeldrain.com/api/file/wimmXq88",
    );
    expect(
      getPixeldrainDownloadUrl("https://pixeldrain.com/u/wimmXq88/"),
    ).toBe("https://pixeldrain.com/api/file/wimmXq88");
  });

  it("filters only genuine pixeldrain host URLs", () => {
    const filtered = filterPixeldrainUrls([
      "https://pixeldrain.com/u/abc123",
      "https://evil-pixeldrain.com/u/spoof",
      "https://gofile.io/d/xyz",
    ]);
    expect(filtered).toEqual(["https://pixeldrain.com/u/abc123"]);
  });

  it("identifies hoster types accurately", () => {
    expect(getHosterFromUrl("https://pixeldrain.com/u/abc")).toBe(
      Hoster.PIXELDRAIN,
    );
    expect(getHosterFromUrl("https://gofile.io/d/abc")).toBe(Hoster.GOFILE);
    expect(getHosterFromUrl("https://send.now/abc")).toBe(Hoster.SEND);
    expect(isHosterUrl("https://example.com/file")).toBe(false);
  });
});
