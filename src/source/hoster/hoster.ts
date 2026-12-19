import { uuidv7 } from "uuidv7";
import { StreamInsert } from "../../db/schema/stream.js";
import { UserConfig } from "../../lib/manifest.js";
import { TTL_MS } from "../../utils/cache.js";
import {
  GOFILE_HOST,
  MEGA_HOST,
  PIXELDRAIN_HOST,
  VIKING_HOST,
} from "../../utils/constant.js";
import { cleanUrl } from "../../utils/format.js";
import { Quality, toResolution } from "../../utils/info.js";
import { Logger } from "../../utils/logger.js";
import {
  isSafePublicUrl,
  matchesAnyHost,
  matchesHost,
  matchesHosterLabel,
} from "../../utils/url-validation.js";
import { getTorboxStreamUrl } from "../debrid/torbox.js";
import { Provider } from "../provider.js";
import { getPixeldrainDownloadUrl } from "./pixeldrain.js";
import { getSendDownloadUrl, SEND_HOSTS } from "./send.js";

export interface EpisodeHoster {
  ep: number;
  data: {
    hoster: Hoster;
    size: string;
  }[];
}

const logger = new Logger("HOSTER");
export enum Hoster {
  PIXELDRAIN = "pixeldrain",
  GOFILE = "gofile",
  SEND = "send",
  MEGA = "mega",
  VIKING = "viking",
}

export function getHosterFromUrl(url: string): Hoster | null {
  switch (true) {
    case matchesHost(url, PIXELDRAIN_HOST):
      return Hoster.PIXELDRAIN;
    case matchesHost(url, GOFILE_HOST):
      return Hoster.GOFILE;
    case matchesHost(url, MEGA_HOST):
      return Hoster.MEGA;
    case matchesHost(url, VIKING_HOST):
      return Hoster.VIKING;
    case matchesAnyHost(url, SEND_HOSTS):
      return Hoster.SEND;
    default:
      return null;
  }
}

export function getHosterFromLabel(label: string): Hoster | null {
  if (matchesHosterLabel(label, PIXELDRAIN_HOST)) return Hoster.PIXELDRAIN;
  if (matchesHosterLabel(label, GOFILE_HOST)) return Hoster.GOFILE;
  if (matchesHosterLabel(label, MEGA_HOST)) return Hoster.MEGA;
  if (matchesHosterLabel(label, VIKING_HOST)) return Hoster.VIKING;
  if (SEND_HOSTS.some((h) => matchesHosterLabel(label, h))) return Hoster.SEND;
  return null;
}

function groupUrlsByHoster(urls: string[]): Record<Hoster, string[]> {
  const grouped: Record<Hoster, string[]> = {
    [Hoster.PIXELDRAIN]: [],
    [Hoster.GOFILE]: [],
    [Hoster.SEND]: [],
    [Hoster.MEGA]: [],
    [Hoster.VIKING]: [],
  };
  for (const url of urls) {
    const hoster = getHosterFromUrl(url);
    if (hoster) {
      grouped[hoster].push(cleanUrl(url));
    }
  }
  logger.log(
    `PIXELDRAIN ${grouped[Hoster.PIXELDRAIN].length}, GOFILE ${grouped[Hoster.GOFILE].length}, MEGA ${grouped[Hoster.MEGA].length}, VIKING ${grouped[Hoster.VIKING].length}, SEND ${grouped[Hoster.SEND].length}`,
  );
  return grouped;
}

export function hosterToStream(
  urls: string[],
  episodes: EpisodeHoster[],
  quality: Quality,
  providerContentId: string,
  provider: Provider,
  externalId: string,
  season: string,
): StreamInsert[] {
  const grouped = groupUrlsByHoster(urls.flat());
  const cursors: Record<Hoster, number> = {
    [Hoster.PIXELDRAIN]: 0,
    [Hoster.GOFILE]: 0,
    [Hoster.SEND]: 0,
    [Hoster.MEGA]: 0,
    [Hoster.VIKING]: 0,
  };
  const streamResolution = toResolution(quality);
  const resolution = `${streamResolution.width}x${streamResolution.height}`;
  const streamRows: StreamInsert[] = [];

  for (const episode of episodes) {
    for (const hosterData of episode.data) {
      const list = grouped[hosterData.hoster];
      const idx = cursors[hosterData.hoster];
      const url = list[idx];
      if (!url) continue;
      cursors[hosterData.hoster] = idx + 1;
      streamRows.push({
        id: uuidv7(),
        providerContentId,
        provider,
        externalId,
        resolution,
        size: hosterData.size.toString(),
        season,
        episode: episode.ep.toString(),
        url,
        ttl: TTL_MS.stream,
      });
    }
  }
  return streamRows;
}

export async function getHosterDownloadUrl(url: string, config: UserConfig) {
  const hoster = getHosterFromUrl(url);
  if (hoster && config.tbKey) {
    return (await getTorboxStreamUrl(url, config)) || "";
  }
  switch (hoster) {
    case Hoster.PIXELDRAIN:
      return getPixeldrainDownloadUrl(url);
    case Hoster.SEND:
      if (config.mfpUrl) {
        return await getSendDownloadUrl(url, config);
      }
      return "";
    case Hoster.GOFILE:
    case Hoster.MEGA:
    case Hoster.VIKING:
      return "";
    default:
      return isSafePublicUrl(url) ? url : "";
  }
}

export function isHosterUrl(url: string) {
  return getHosterFromUrl(url) !== null;
}
