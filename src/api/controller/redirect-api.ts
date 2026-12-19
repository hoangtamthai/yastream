import { isIP } from "node:net";
import type { Context } from "hono";
import { cloneDefaultConfig, decodeConfig } from "../../lib/manifest.js";
import RedirectService from "../../service/redirect/redirect-service.js";
import { isHosterUrl } from "../../source/hoster/hoster.js";
import { OUO_HOSTS } from "../../source/web/ouo.js";
import { handleError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { extractHeaderInfo } from "../../utils/ratelimit/limiter.js";
import { matchesAnyHost } from "../../utils/url-validation.js";

const logger = new Logger("REDIRECT_API");
const HTTP_URL_RE = /^https?:\/\//i;

export async function redirectApiHandler(c: Context) {
  const args = c.req.param("args");
  if (!args) {
    return c.text("Missing parameters", 400);
  }

  try {
    if (HTTP_URL_RE.test(args) && isHosterUrl(args)) {
      const configBase64 = c.req.param("configBase64");
      const config = configBase64
        ? decodeConfig(configBase64)
        : cloneDefaultConfig();
      const { ip } = extractHeaderInfo(c);
      config.ip = isIP(ip) !== 0 ? ip : "";
      return await RedirectService.resolveHosterRedirectUrl(args, c, config);
    }

    // Format: <url>:<season>:<episode> — split off the last two colon segments safely
    const parts = args.split(":");
    if (parts.length < 4) {
      return c.text("Invalid URL", 400);
    }
    const episode = parts.pop();
    const season = parts.pop();
    const url = parts.join(":");
    if (
      !url ||
      !HTTP_URL_RE.test(url) ||
      !season ||
      !episode ||
      !matchesAnyHost(url, OUO_HOSTS)
    ) {
      return c.text("Invalid URL", 400);
    }

    return await RedirectService.resolveRedirectUrl(url, c, episode);
  } catch (error) {
    handleError(error, logger, "Redirect API handler failed");
    return c.text("Internal Server Error", 500);
  }
}
