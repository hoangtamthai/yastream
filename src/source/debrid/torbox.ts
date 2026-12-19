import { AxiosHeaders } from "axios";
import { chunkArray } from "../../db/query/helpers.js";
import { UserConfig } from "../../lib/manifest.js";
import { axiosGet, axiosPost } from "../../utils/axios.js";
import { cache } from "../../utils/cache.js";
import { hashMD5 } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import { handleError, TorboxAuthError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";

interface TorboxResponse<T> {
  success: boolean;
  error: string;
  detail: string;
  data: T;
}

interface TorboxCreateWebdlResponse {
  hash: string;
  webdownload_id: number;
  auth_id: string;
}

export interface TorboxCheckCacheResponse {
  name: string;
  size: number;
  hash: string;
}
export interface TorboxWebdlRequest {
  link: string;
  asQueued?: boolean;
  addOnlyIfCached?: boolean;
  name?: string;
  password?: string;
}

interface TorboxCheckCacheRequest {
  hashes: string[];
  format?: "object" | "list";
  list_files?: boolean;
}

interface TorboxRequestWebdlRequest {
  webId: string;
}

const logger = new Logger("TORBOX");
const API_VERSION = "v1";
const TORBOX_ORIGIN = "https://api.torbox.app";
const TORBOX_WEBDL_ORIGIN = `${TORBOX_ORIGIN}/${API_VERSION}/api/webdl`;
const CHECK_CACHE_BATCH_SIZE = 50;

function buildRequestDlParams(webId: string, config: UserConfig) {
  const params = new URLSearchParams({
    web_id: webId,
    token: config.tbKey,
    redirect: "true",
  });
  if (config.ip) params.set("user_ip", config.ip);
  return params;
}

export async function getTorboxStreamUrl(url: string, config: UserConfig) {
  const keyHash = hashMD5(`${config.tbKey}`);
  const cacheKey = `torbox:webid:${url}:${keyHash}`;
  let webDownloadId = cache.get(cacheKey) as string | null;

  if (!webDownloadId) {
    const webdl = await createWebdl(
      { link: url, addOnlyIfCached: false, asQueued: false },
      config,
    );
    const id = webdl?.data?.webdownload_id;
    if (!webdl?.success || !id) return null;
    webDownloadId = id.toString();
    cache.set(cacheKey, webDownloadId, 3 * 60 * 60 * 1000);
  }

  return createRedirectRequestWebdl({ webId: webDownloadId }, config);
}

export async function createWebdl(
  request: TorboxWebdlRequest,
  config: UserConfig,
) {
  const { link, password, name, asQueued, addOnlyIfCached } = request;
  logger.log(`createWebdl ${link}`);
  const data = new URLSearchParams();
  data.set("link", link);
  data.set("password", password ?? "");
  if (name) data.set("name", name);
  data.set("as_queued", Boolean(asQueued ?? false).toString());
  data.set("add_only_if_cached", Boolean(addOnlyIfCached ?? false).toString());
  const url = `${TORBOX_WEBDL_ORIGIN}/createwebdownload`;
  try {
    const headers = getTorboxHeaders(config);
    return await axiosPost<TorboxResponse<TorboxCreateWebdlResponse>>(
      url,
      data.toString(),
      { headers, timeout: ENV.TORBOX_TIMEOUT_MS },
    );
  } catch (error) {
    handleError(error, logger, `Fail requestDownloadLink ${link}`);
    return null;
  }
}

export async function requestWebdl(
  request: TorboxRequestWebdlRequest,
  config: UserConfig,
) {
  const headers = getTorboxHeaders(config);
  logger.log(`requestWebdl ${request.webId}`);
  const params = buildRequestDlParams(request.webId, config);
  const url = `${TORBOX_WEBDL_ORIGIN}/requestdl`;
  return await axiosGet<TorboxResponse<string>>(url, {
    headers,
    params,
    timeout: ENV.TORBOX_TIMEOUT_MS,
  });
}

export function createRedirectRequestWebdl(
  request: TorboxRequestWebdlRequest,
  config: UserConfig,
) {
  const params = buildRequestDlParams(request.webId, config);
  return `${TORBOX_WEBDL_ORIGIN}/requestdl?${params.toString()}`;
}

export async function checkCache(
  request: TorboxCheckCacheRequest,
  config: UserConfig,
) {
  const headers = getTorboxHeaders(config);
  logger.debug(`checkCache ${request.hashes.length} hash(es)`);
  const { hashes, format, list_files } = request;
  const params = new URLSearchParams({
    hash: hashes.join(","),
    format: format ?? "object",
    list_files: String(list_files ?? false),
  });
  const url = `${TORBOX_WEBDL_ORIGIN}/checkcached`;
  if (format === "list") {
    return (
      await axiosGet<TorboxResponse<TorboxCheckCacheResponse[]>>(url, {
        headers,
        params,
        timeout: ENV.TORBOX_TIMEOUT_MS,
      })
    )?.data;
  }
  return await axiosGet<
    TorboxResponse<Record<string, TorboxCheckCacheResponse>>
  >(url, { headers, params, timeout: ENV.TORBOX_TIMEOUT_MS });
}

export async function getCachedMap(urls: string[], config: UserConfig) {
  const cachedMap = new Map<string, boolean>();
  if (urls.length === 0 || !config.tbKey) return cachedMap;

  const uniqueUrls = Array.from(new Set(urls));
  const hashes: string[] = [];
  const hashesMap = new Map<string, string>();
  for (const url of uniqueUrls) {
    const hash = hashMD5(url);
    hashes.push(hash);
    hashesMap.set(hash, url);
    cachedMap.set(url, false);
  }
  try {
    const batches = chunkArray(hashes, CHECK_CACHE_BATCH_SIZE);
    const results = await Promise.all(
      batches.map((batch) =>
        checkCache({ hashes: batch, format: "list" }, config),
      ),
    );
    for (const cacheStreams of results) {
      if (Array.isArray(cacheStreams)) {
        for (const cacheStream of cacheStreams) {
          const url = hashesMap.get(cacheStream.hash);
          if (url) cachedMap.set(url, true);
        }
      }
    }
  } catch {
    cachedMap.clear();
  }
  return cachedMap;
}

function getTorboxHeaders(config: UserConfig) {
  if (!config.tbKey) throw new TorboxAuthError("TorBox API key is required");
  const headers = new AxiosHeaders();
  headers.set("Content-Type", "application/x-www-form-urlencoded");
  headers.set("Accept", "application/json");
  headers.set("Authorization", `Bearer ${config.tbKey}`);
  return headers;
}
