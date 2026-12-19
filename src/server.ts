import type { ContentType } from "@stremio-addon/sdk";
import { Hono } from "hono";
import { cors } from "hono/cors";
import analytics from "./api/router/analytics.js";
import api from "./api/router/api.js";
import dashboard from "./api/router/dashboard.js";
import publicRouter from "./api/router/public.js";
import stremio from "./api/router/stremio.js";
import { initMigrations } from "./db/drizzle.js";
import { pg } from "./db/pg.js";
import { buildCatalogHandler, initAddonJobs } from "./lib/addon.js";
import { buildManifest } from "./lib/manifest.js";
import { drainJobs } from "./service/job/job.js";
import { API } from "./utils/constant.js";
import { ENV } from "./utils/env.js";
import { formatError, Logger } from "./utils/logger.js";

const logger = new Logger("SERVER");
const HOST = "0.0.0.0";
const PORT = ENV.PORT;

async function warmCache() {
  const catalogs = buildManifest().catalogs.filter(
    (catalog) => !catalog.id.toLowerCase().includes("search"),
  );
  await Promise.allSettled(
    catalogs.map((catalog) =>
      buildCatalogHandler({
        type: catalog.type as ContentType,
        id: catalog.id,
        extra: {},
        config: {},
      }).catch((err) => {
        logger.warn(
          `Warm cache failed for ${catalog.type}/${catalog.id} | ${formatError(err)}`,
        );
      }),
    ),
  );
}

const app = new Hono();
const corsMiddleware = cors();
app.use("*", async (c, next) => {
  if (
    c.req.path === "/metrics" ||
    c.req.path === "/dashboard" ||
    c.req.path.startsWith("/dashboard/")
  ) {
    return await next();
  }
  return await corsMiddleware(c, next);
});
app.route("/", analytics);
app.route("/", stremio);
app.route(`/${API}`, api);
app.route("/dashboard", dashboard);
app.route("/", publicRouter);

app.onError((err, c) => {
  logger.error(
    `Request error (${c.req.method} ${c.req.path}) | ${formatError(err)}`,
  );
  if (err.stack) logger.debug(err.stack);
  return c.text("Internal Server Error", 500);
});

let server: ReturnType<typeof Bun.serve> | null = null;
try {
  await initMigrations();
  await initAddonJobs();
  server = Bun.serve({
    hostname: HOST,
    port: PORT,
    fetch(req, srv) {
      const remoteIp = srv.requestIP(req)?.address ?? "";
      return app.fetch(req, { remoteIp });
    },
  });
  logger.log(`yastream running on http://${HOST}:${server.port}`);
  if (ENV.WARM_CACHE) {
    warmCache()
      .then(() => logger.log("Warming cache completed"))
      .catch((err) =>
        logger.warn(`Warming cache failed | ${formatError(err)}`),
      );
  }
} catch (error) {
  logger.error(`Fail to start | ${formatError(error)}`);
  process.exit(1);
}

let shutdownPromise: Promise<void> | null = null;
function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    logger.log(signal);
    try {
      if (server) {
        await Promise.race([
          server.stop(false),
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
    } catch (error) {
      logger.warn(`Error stopping HTTP server | ${formatError(error)}`);
    }
    try {
      await drainJobs(10_000);
    } catch (error) {
      logger.warn(`Error draining jobs | ${formatError(error)}`);
    }
    try {
      await pg?.close();
    } catch (error) {
      logger.warn(`Error closing Postgres pool | ${formatError(error)}`);
    }
    process.exit(exitCode);
  })();
  return shutdownPromise;
}

process.on("unhandledRejection", (reason) => {
  logger.error(`UNHANDLED_REJECTION | ${formatError(reason)}`);
  if (reason instanceof Error && reason.stack) logger.debug(reason.stack);
});
process.on("uncaughtException", (err) => {
  logger.error(`UNCAUGHT_EXCEPTION | ${formatError(err)}`);
  if (err.stack) logger.debug(err.stack);
  void shutdown("UNCAUGHT_EXCEPTION", 1);
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM", 0);
});
process.on("SIGINT", () => {
  void shutdown("SIGINT", 0);
});
