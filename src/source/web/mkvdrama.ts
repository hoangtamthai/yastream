import * as cheerio from "cheerio";
import { axiosGet } from "../../utils/axios.js";
import { getFlareSolverr } from "../../utils/browser/flaresolverr.js";
import { MKVDRAMA_HOST, MKVDRAMA_ORIGIN } from "../../utils/constant.js";
import { MkvdramaError } from "../../utils/error.js";
import { parseSizeToGb } from "../../utils/format.js";
import { isSafePublicUrl, matchesHost } from "../../utils/url-validation.js";
import {
  EpisodeHoster,
  getHosterFromLabel,
  Hoster,
} from "../hoster/hoster.js";
import { getUrlsFromDecryptit } from "./decryptit.js";

export async function getUrlsFromMkvdrama(url: string) {
  const response = await getFlareSolverr(url, "mkvdrama", 0);
  const html = response?.solution?.response;
  if (!html) throw new MkvdramaError("No html");

  const $ = cheerio.load(html);
  const episodes = extractEpisodeHosters($);
  if (episodes.length === 0) throw new MkvdramaError("No available episodes");

  const link = $("a.btn-dlc").attr("href");
  if (!link) throw new MkvdramaError("No DLC link");

  const dlcUrl = new URL(link, MKVDRAMA_ORIGIN).toString();
  if (!isSafePublicUrl(dlcUrl) || !matchesHost(dlcUrl, MKVDRAMA_HOST)) {
    throw new MkvdramaError("Unsafe DLC link");
  }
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
      const epMatch = seasonEpisodeStr.match(
        /(?:S\d+E|Ep(?:isode)?\.?\s*|\bE)(\d+)/i,
      );
      const ep = epMatch?.[1] ? parseInt(epMatch[1], 10) : NaN;
      if (Number.isNaN(ep)) return;

      const host = $el.attr("data-h") || "";
      const hoster = getHosterFromLabel(host);
      if (!hoster) return;

      const size = parseSizeToGb($el.find(".badge-size").text());
      const list = byEpisode.get(ep) ?? [];
      list.push({ size, hoster });
      byEpisode.set(ep, list);
    });

  return Array.from(byEpisode.entries()).map(([ep, data]) => ({ ep, data }));
}
