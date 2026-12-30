import { Stream } from "@stremio-addon/sdk";
import {
  getCountStream,
  getStream,
  getStreamsJoinProvider,
  updateStreamMetadata,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { UserConfig } from "../../lib/manifest.js";
import { getCachedMap } from "../../source/debrid/torbox.js";
import {
  getHosterDownloadUrl,
  getHosterFromUrl,
  isHosterUrl,
} from "../../source/hoster/hoster.js";
import { cache, TTL_MS } from "../../utils/cache.js";
import { TICKCOUNTER_HOST } from "../../utils/constant.js";
import { extractSeason, formatStreamTitle } from "../../utils/format.js";
import {
  applyStreamInfoToRow,
  checkWorkingStream,
  parseInfo,
  probeStreamInfo,
} from "../../utils/info.js";
import { matchesHost } from "../../utils/url-validation.js";
import RedirectService from "../redirect/redirect-service.js";

const MAX_STREAM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

class StreamService {
  static async getStream(id: string) {
    const cacheKey = `stream:service:${id}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached as NonNullable<Awaited<ReturnType<typeof getStream>>>;

    const row = await getStream(id);
    if (!row) return undefined;
    cache.set(cacheKey, row, TTL_MS.stream);
    return row;
  }

  static async getDbStreams(
    id: string,
    season: number,
    episode: number,
    displayName: string,
    config: UserConfig,
  ): Promise<Stream[]> {
    const streamsAndProvider = await getStreamsJoinProvider(
      id,
      season ?? 1,
      episode ?? 1,
    );
    if (!streamsAndProvider || streamsAndProvider.length === 0) {
      return [];
    }

    const hosterUrls = streamsAndProvider
      .filter((item) => isHosterUrl(item.stream.url))
      .map((item) => item.stream.url);
    const cachedMapPromise =
      hosterUrls.length > 0 && config.tbKey
        ? getCachedMap(hosterUrls, config)
        : null;

    const metadataUpdates: Array<Promise<void>> = [];

    const streams = await Promise.all(
      streamsAndProvider.map(async (item, index) => {
        let url = item.stream.url;
        if (matchesHost(url, TICKCOUNTER_HOST)) {
          return undefined;
        }
        const ttl = item.stream.ttl;
        const isExpired =
          ttl !== null && item.stream.updatedAt.getTime() + ttl < Date.now();
        const provider = item.provider_content.provider;
        let info = parseInfo(item.stream);

        if (isExpired && !isHosterUrl(url)) {
          const probeInfo = await probeStreamInfo(url);
          if (checkWorkingStream(probeInfo)) {
            info = probeInfo!;
            const nextTtl = Math.min(
              Math.max(ttl, TTL_MS.stream) * 2,
              MAX_STREAM_TTL_MS,
            );
            const updateFields: {
              resolution?: string;
              size?: string;
              duration?: string;
              ttl: number;
            } = { ttl: nextTtl };
            applyStreamInfoToRow(updateFields, info);
            metadataUpdates.push(
              updateStreamMetadata(item.stream.id, updateFields),
            );
          }
        }

        const streamSeason =
          extractSeason(item.provider_content.title).season ?? 1;
        const description = formatStreamTitle(
          item.provider_content.title,
          item.provider_content.year,
          streamSeason,
          episode,
          info,
        );
        const hoster = getHosterFromUrl(url);
        let name = displayName;
        let fileHoster = "";
        if (hoster) {
          name = `${displayName}\n${hoster}`;
          fileHoster = hoster;
        }
        let filename = `${description}-${provider}`;

        if (hoster && config.tbKey) {
          const cachedMap = cachedMapPromise
            ? await cachedMapPromise
            : undefined;
          const isCached = cachedMap?.get(url);
          if (isCached === true) {
            name = `[TB+] ${name}`;
            filename = `${description}-cached-${fileHoster}(${provider})`;
          } else if (isCached === false) {
            name = `[TB] ${name}`;
            filename = `${description}-uncached-${fileHoster}(${provider})`;
          } else {
            name = `[TB?] ${name}`;
            filename = `${description}-torbox-${fileHoster}(${provider})`;
          }
          url = RedirectService.getHosterRedirectApiUrl(url, config);
        } else {
          url = await getHosterDownloadUrl(url, config);
        }

        if (!url) return undefined;
        return {
          url,
          name,
          description,
          behaviorHints: {
            notWebReady: true,
            bingeGroup: `${name}-${index}`,
            filename,
          },
        };
      }),
    );

    if (metadataUpdates.length > 0) {
      await Promise.allSettled(metadataUpdates);
    }

    return streams.filter((s): s is NonNullable<typeof s> => s !== undefined);
  }

  static async getTotalStreams() {
    return extractCount(await getCountStream());
  }
}

export default StreamService;
