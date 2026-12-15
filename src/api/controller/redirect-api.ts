import { Context } from "hono";
import { cloneDefaultConfig, decodeConfig } from "../../lib/manifest.js";
import RedirectService from "../../service/redirect/redirect-service.js";
import { isHosterUrl } from "../../source/hoster/hoster.js";
import { OUO_HOSTS } from "../../source/web/ouo.js";
import { extractHeaderInfo } from "../../utils/ratelimit/limiter.js";
import { matchesAnyHost } from "../../utils/url-validation.js";

export async function redirectApiHandler(c: Context) {
  const args = c.req.param("args");
  if (!args) {
    return c.text("Missing parameters", 400);
  }

  try {
    if (isHosterUrl(args)) {
      const configBase64 = c.req.param("configBase64");
      const config = configBase64
        ? decodeConfig(configBase64)
        : cloneDefaultConfig();
      config.ip = extractHeaderInfo(c).ip;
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
    if (!url || !season || !episode || !matchesAnyHost(url, OUO_HOSTS)) {
      return c.text("Invalid URL", 400);
    }

    return await RedirectService.resolveRedirectUrl(url, c, episode);
  } catch {
    return c.text("Invalid request", 400);
  }
}
