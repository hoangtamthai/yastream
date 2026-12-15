import { Context, Hono } from "hono";
import { REDIRECT, STREAMS, SUBTITLES } from "../../utils/constant.js";
import { ENV } from "../../utils/env.js";
import { Logger } from "../../utils/logger.js";
import {
  createResourceLimiter,
  RouteLimiterConfig,
} from "../../utils/ratelimit/limiter.js";
import { redirectApiHandler } from "../controller/redirect-api.js";
import { streamApiHandler } from "../controller/streams-api.js";
import { subtitleApiHandler } from "../controller/subtitles-api.js";

interface ApiRouteConfig extends RouteLimiterConfig {
  handler: (c: Context) => Promise<Response>;
}

const api = new Hono();
const logger = new Logger("API");

function createApiLimiter(
  resource: string,
  windowMinutes: number,
  limit: number,
) {
  return createResourceLimiter({
    resource,
    windowMinutes,
    limit,
    logger,
    buildResponse: (c, remainingSeconds, waitText) =>
      c.json(
        {
          message: `Too Many Requests, please wait ${waitText}`,
          retryAfter: remainingSeconds.toString(),
        },
        429,
      ),
  });
}

const streamsLimiter = createApiLimiter(
  STREAMS,
  ENV.STREAM_WINDOW_MINUTES,
  ENV.STREAM_REQUEST_LIMIT,
);
const subtitlesLimiter = createApiLimiter(
  SUBTITLES,
  ENV.SUBTITLES_WINDOW_MINUTES,
  ENV.SUBTITLES_REQUEST_LIMIT,
);
const redirectLimiter = createApiLimiter(
  REDIRECT,
  ENV.REDIRECT_WINDOW_MINUTES,
  ENV.REDIRECT_REQUEST_LIMIT,
);

const apiRouteConfigs: ApiRouteConfig[] = [
  {
    route: `/${STREAMS}/:id`,
    limiter: streamsLimiter,
    handler: streamApiHandler,
  },
  {
    route: `/${SUBTITLES}/:id`,
    limiter: subtitlesLimiter,
    handler: subtitleApiHandler,
  },
  {
    route: `/${REDIRECT}/:args{.*}`,
    limiter: redirectLimiter,
    handler: redirectApiHandler,
  },
  {
    route: `/:configBase64/${REDIRECT}/:args{.*}`,
    limiter: redirectLimiter,
    handler: redirectApiHandler,
  },
];

for (const config of apiRouteConfigs) {
  api.use(config.route, config.limiter);
  api.get(config.route, config.handler);
}

export default api;
