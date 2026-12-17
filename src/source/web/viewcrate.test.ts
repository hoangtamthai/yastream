import * as fs from "fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../utils/axios.js", () => ({
  axiosGet: vi.fn(),
  axiosPost: vi.fn(),
}));

const { axiosGet } = await import("../../utils/axios.js");
const { getDlcUrl, getEpisodeHosters, parseJkAndCryptedFromHtml } =
  await import("./viewcrate.js");

describe("Viewcrate Hoster", () => {
  it("parses episode hosters from saved HTML fixture", () => {
    const html = fs.readFileSync("./src/source/web/viewcrate2.html", "utf8");
    const episodes = getEpisodeHosters(html);
    expect(episodes.length).toBeGreaterThan(0);
    for (const ep of episodes) {
      expect(ep.ep).toBeGreaterThan(0);
      expect(Array.isArray(ep.data)).toBe(true);
    }
  });

  it("resolves DLC URL from viewcrate fixture HTML", async () => {
    vi.mocked(axiosGet).mockResolvedValueOnce({
      url: "https://viewcrate.cc/dlc/mock.dlc",
    });
    const html = fs.readFileSync("./src/source/web/viewcrate2.html", "utf8");
    const dlcUrl = await getDlcUrl(html);
    expect(dlcUrl).toBe("https://viewcrate.cc/dlc/mock.dlc");
  });

  it("extracts crypted payload and jk key from CNL response HTML", () => {
    const html = `<html><body><pre>{"crypted":"MfQR3yzdUBaa==","jk":"function f(){ return 'c94304ee9e39313ae97c5ed6f390b6dd'; }"}</pre></body></html>`;
    const parsed = parseJkAndCryptedFromHtml(html);
    expect(parsed.crypted).toBe("MfQR3yzdUBaa==");
    expect(parsed.jk).toBe("c94304ee9e39313ae97c5ed6f390b6dd");
  });

  it("handles missing crypted/jk cleanly", () => {
    expect(parseJkAndCryptedFromHtml("<html></html>")).toEqual({
      crypted: "",
      jk: "",
    });
  });
});
