import * as fs from "fs";
import { describe, expect, it } from "vitest";
import {
  getDlcFromFilecryptId,
  getEpisodeHosters,
  getUrlsFromFilecrypt,
} from "./filecrypt.js";

const runLive = process.env["RUN_LIVE_SCRAPER_TESTS"] === "1";

describe("Filecrypt", () => {
  it("parses episode hosters from saved HTML fixture", () => {
    const html = fs.readFileSync("./src/source/web/filecrypt.html", "utf8");
    const episodes = getEpisodeHosters(html);
    expect(episodes.length).toBeGreaterThan(0);
    for (const ep of episodes) {
      expect(ep.ep).toBeGreaterThan(0);
      expect(ep.data.length).toBeGreaterThan(0);
    }
  });

  describe.runIf(runLive)("live Filecrypt", () => {
    it("fetches urls from filecrypt container", async () => {
      const url = "https://www.filecrypt.cc/Container/B0269C7BFA.html";
      const episodes = await getUrlsFromFilecrypt(url);
      expect(episodes).not.toBeNull();
    }, 30000);

    it("fetches dlc payload from filecrypt id", async () => {
      const response = await getDlcFromFilecryptId("023899F466");
      expect(response).toBeTruthy();
    }, 30000);
  });
});
