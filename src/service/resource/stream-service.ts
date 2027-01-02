import { Stream } from "@stremio-addon/sdk";
import {
  deleteStreams,
  getCountStream,
  getStream,
  getStreamsJoinProvider,
  updateStreamMetadata,
} from "../../db/queries.js";
import { extractCount, onCacheReadError } from "../../db/query/helpers.js";
import { UserConfig } from "../../lib/manifest.js";
import { getCachedMap } from "../../source/debrid/torbox.js";
import {
  getHosterDownloadUrl,
  getHosterFromUrl,
  Hoster,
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
import { Logger, sanitizeUrl } from "../../utils/logger.js";
import { limitValidity, markIncomplete } from "../../utils/operation.js";
import {
  isSafePublicUrl,
  matchesHost,
  unwrapMediaflowUrl,
  urlExpiry,
} from "../../utils/url-validation.js";
import { writes } from "../background/queue.js";
import RedirectService from "../redirect/redirect-service.js";
import {
  checkLink,
  checkPixeldrainLink,
  markStreamVerified,
} from "./validate-link.js";

const MAX_STREAM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const logger = new Logger("STREAM_SERVICE");

class StreamService {
  static async getStream(id: string) {
    const cacheKey = `stream:service:${id}`;
    const cached = cache.get(cacheKey);
    if (cached)
      return cached as NonNullable<Awaited<ReturnType<typeof getStream>>>;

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
    ).catch(onCacheReadError);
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

    const deadIds: string[] = [];

    const streams = await Promise.allSettled(
      streamsAndProvider.map(async (item, index) => {
        const streamId = item.stream.id;
        let url = item.stream.url;
        if (matchesHost(url, TICKCOUNTER_HOST) || !isSafePublicUrl(url)) {
          deadIds.push(streamId);
          return undefined;
        }
        const ttl = item.stream.ttl;
        const provider = item.provider_content.provider;
        let info = parseInfo(item.stream);
        const hoster = getHosterFromUrl(url);

        if (!hoster) {
          const signedExpiry = urlExpiry(url);
          if (signedExpiry <= Date.now()) {
            deadIds.push(streamId);
            return undefined;
          }
          const checked = await checkLink(url, undefined, {
            fullPlaylist: config.info && !checkWorkingStream(info),
          });
          if (checked.status === "dead") {
            logger.debug(
              `Removing dead stream ${streamId} (${checked.reason}) | ${sanitizeUrl(url)}`,
            );
            deadIds.push(streamId);
            return undefined;
          }
          if (checked.status === "error") {
            markIncomplete();
            return undefined;
          }
          let expires =
            ttl === null ? Infinity : item.stream.updatedAt.getTime() + ttl;
          if (expires <= Date.now()) {
            if (config.info && !checkWorkingStream(info)) {
              info =
                (await probeStreamInfo(url, undefined, checked.media)) ?? info;
            }
            const extended = Math.min(
              Math.max(ttl ?? 0, TTL_MS.stream) * 2,
              MAX_STREAM_TTL_MS,
            );
            expires = Math.min(Date.now() + extended, signedExpiry);
            writes.enqueue("write", `validate:${streamId}`, async () => {
              const fields: Parameters<typeof updateStreamMetadata>[1] = {
                ttl: expires - Date.now(),
              };
              if (fields.ttl! <= 0) return;
              applyStreamInfoToRow(fields, info);
              await updateStreamMetadata(streamId, fields);
              cache.delete(`stream:service:${streamId}`);
            });
          } else if (config.info && !checkWorkingStream(info)) {
            info =
              (await probeStreamInfo(url, undefined, checked.media)) ?? info;
          }
          limitValidity(Math.min(expires, signedExpiry));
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
          } else {
            if (hoster === Hoster.PIXELDRAIN) {
              const checked = await checkPixeldrainLink(url);
              if (checked.status === "dead") {
                if (isCached === false) {
                  logger.debug(
                    `Removing dead pixeldrain stream ${streamId} (${checked.reason}) | ${sanitizeUrl(url)}`,
                  );
                  deadIds.push(streamId);
                }
                return undefined;
              }
              if (checked.status === "error") {
                markIncomplete();
                return undefined;
              }
            }
            if (isCached === false) {
              name = `[TB] ${name}`;
              filename = `${description}-uncached-${fileHoster}(${provider})`;
            } else {
              name = `[TB?] ${name}`;
              filename = `${description}-torbox-${fileHoster}(${provider})`;
            }
          }
          url = RedirectService.getHosterRedirectApiUrl(url, config);
        } else if (hoster) {
          if (hoster === Hoster.PIXELDRAIN) {
            const checked = await checkPixeldrainLink(url);
            if (checked.status === "dead") {
              logger.debug(
                `Removing dead pixeldrain stream ${streamId} (${checked.reason}) | ${sanitizeUrl(url)}`,
              );
              deadIds.push(streamId);
              return undefined;
            }
            if (checked.status === "error" || !checked.canDownload) {
              markIncomplete();
              return undefined;
            }
          }
          url = await getHosterDownloadUrl(url, config);
          if (!url) return undefined;
          if (hoster === Hoster.SEND) {
            const checked = await checkLink(unwrapMediaflowUrl(url));
            if (checked.status !== "ok") {
              if (checked.status === "error") markIncomplete();
              return undefined;
            }
          }
        }

        if (!url) return undefined;
        return markStreamVerified(
          {
            url,
            name,
            description,
            behaviorHints: {
              notWebReady: true,
              bingeGroup: `${name}-${index}`,
              filename,
            },
          },
          { skipProbe: true },
        );
      }),
    );

    if (deadIds.length > 0) {
      const uniqueDeadIds = Array.from(new Set(deadIds)).sort();
      for (const deadId of uniqueDeadIds) {
        cache.delete(`stream:service:${deadId}`);
      }
      const deleteKey = `delete:streams:${uniqueDeadIds.join(",")}`;
      writes.enqueue("write", deleteKey, () => deleteStreams(uniqueDeadIds));
    }

    const valid = streams.flatMap((result) =>
      result.status === "fulfilled" && result.value ? [result.value] : [],
    );
    if (streams.some((result) => result.status === "rejected")) {
      markIncomplete();
    }
    return valid;
  }

  static async getTotalStreams() {
    return extractCount(await getCountStream());
  }
}

export default StreamService;
