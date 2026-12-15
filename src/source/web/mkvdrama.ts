import * as cheerio from "cheerio";
import { axiosGet } from "../../utils/axios.js";
import { getFlareSolverr } from "../../utils/browser/flaresolverr.js";
import { MKVDRAMA_ORIGIN } from "../../utils/constant.js";
import { MkvdramaError } from "../../utils/error.js";
import { parseSizeToGb } from "../../utils/format.js";
import { EpisodeHoster, getHosterFromUrl, Hoster } from "../hoster/hoster.js";
import { getUrlsFromDecryptit } from "./decryptit.js";

export async function getUrlsFromMkvdrama(url: string) {
  const response = await getFlareSolverr(url, "mkvdrama", 0);
  const html = response?.solution?.response;
  if (!html) throw new MkvdramaError("No html");

  const $ = cheerio.load(html);
  const episodes = extractEpisodeHosters($);
  const link = $("a.btn-dlc").attr("href");
  if (!link) throw new MkvdramaError("No DLC link");

  const dlcUrl = new URL(link, MKVDRAMA_ORIGIN).toString();
  const dlc = await axiosGet<string>(dlcUrl);
  if (!dlc) throw new MkvdramaError("No dlc content");

  const urls = await getUrlsFromDecryptit(dlc);
  return { urls, episodes };
}

function extractEpisodeHosters($: cheerio.CheerioAPI): EpisodeHoster[] {
  const byEpisode = new Map<number, { hoster: Hoster; size: string }[]>();

  $("ul.link-list")
    .children()
    .each((_, el) => {
      const $el = $(el);
      const seasonEpisodeStr = $el.attr("data-e") || "";
      if (!seasonEpisodeStr) return;
      const epMatch = seasonEpisodeStr.match(/(?:S\d+)?E(\d+)/i);
      const ep = epMatch?.[1]
        ? parseInt(epMatch[1], 10)
        : parseInt(seasonEpisodeStr.replace(/.*E/i, ""), 10);
      if (Number.isNaN(ep)) return;

      const host = $el.attr("data-h") || "";
      const hoster = getHosterFromUrl(host);
      if (!hoster) return;

      const size = parseSizeToGb($el.find(".badge-size").text());
      const list = byEpisode.get(ep) ?? [];
      list.push({ size, hoster });
      byEpisode.set(ep, list);
    });

  return Array.from(byEpisode.entries()).map(([ep, data]) => ({ ep, data }));
}
