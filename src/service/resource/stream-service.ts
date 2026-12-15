import { Stream } from "@stremio-addon/sdk";
import {
  deleteStream,
  getCountStream,
  getStream,
  getStreamsJoinProvider,
  upsertStream,
} from "../../db/queries.js";
import { extractCount } from "../../db/query/helpers.js";
import { UserConfig } from "../../lib/manifest.js";
import { getCachedMap } from "../../source/debrid/torbox.js";
import {
  getHosterDownloadUrl,
  getHosterFromUrl,
  isHosterUrl,
} from "../../source/hoster/hoster.js";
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

class StreamService {
  static async getStream(id: string) {
    return getStream(id);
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
        : Promise.resolve(new Map<string, boolean>());

    const streams = await Promise.all(
      streamsAndProvider.map(async (item, index) => {
        let url = item.stream.url;
        if (matchesHost(url, TICKCOUNTER_HOST)) {
          return undefined;
        }
        const ttl = item.stream.ttl ?? 0;
        const isExpired = item.stream.updatedAt.getTime() + ttl < Date.now();
        const provider = item.provider_content.provider;
        let info = parseInfo(item.stream);

        if (isExpired && !isHosterUrl(url)) {
          const probeInfo = await probeStreamInfo(url);
          info = probeInfo || info;
          if (!checkWorkingStream(probeInfo)) {
            await deleteStream(item.stream.id);
            return undefined;
          }
          applyStreamInfoToRow(item.stream, info);
          // Extend ttl by double if link still working
          item.stream.ttl = ttl
            ? Math.min(ttl * 2, Number.MAX_SAFE_INTEGER)
            : ttl;
          await upsertStream([{ ...item.stream }]);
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
        const isCached = (await cachedMapPromise).get(url);
        if (isCached !== undefined) {
          if (isCached) {
            name = `[TB+] ${name}`;
            filename = `${description}-cached-${fileHoster}(${provider})`;
          } else {
            name = `[TB] ${name}`;
            filename = `${description}-uncached-${fileHoster}(${provider})`;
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

    return streams.filter((s): s is NonNullable<typeof s> => s !== undefined);
  }

  static async getTotalStreams() {
    return extractCount(await getCountStream());
  }
}

export default StreamService;
