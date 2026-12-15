import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import analytics from "./api/router/analytics.js";
import api from "./api/router/api.js";
import dashboard from "./api/router/dashboard.js";
import publicRouter from "./api/router/public.js";
import stremio from "./api/router/stremio.js";
import { initMigrations } from "./db/drizzle.js";
import { pg } from "./db/pg.js";
import { buildManifest } from "./lib/manifest.js";
import { stopCronJob } from "./service/job/job.js";
import { API } from "./utils/constant.js";
import { ENV } from "./utils/env.js";
import { formatError, Logger } from "./utils/logger.js";

const logger = new Logger("SERVER");
const HOST = "0.0.0.0";
const PORT = ENV.PORT;

async function warmCache() {
  const defaultCatalogUrls = buildManifest()
    .catalogs.filter((catalog) => !catalog.id.toLowerCase().includes("search"))
    .map((catalog) => `/catalog/${catalog.type}/${catalog.id}.json`);
  const warmUrls = ["/manifest.json", ...defaultCatalogUrls];
  await Promise.allSettled(
    warmUrls.map((url) =>
      fetch(`http://127.0.0.1:${PORT}${url}`).catch((err) => {
        logger.warn(`Warm cache failed for ${url} | ${formatError(err)}`);
      }),
    ),
  );
}

const app = new Hono();
app.use("*", cors());
app.route("/", analytics);
app.route("/", stremio);
app.route(`/${API}`, api);
app.route("/dashboard", dashboard);
app.route("/", publicRouter);

app.onError((err, c) => {
  logger.error(`Request error (${c.req.method} ${c.req.path}) | ${formatError(err)}`);
  if (err.stack) logger.debug(err.stack);
  return c.text("Internal Server Error", 500);
});

let server: ReturnType<typeof serve> | null = null;
try {
  await initMigrations();
  server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
    logger.log(`yastream running on http://${HOST}:${PORT}`);
    if (ENV.WARM_CACHE) {
      warmCache()
        .then(() => logger.log("Warming cache completed"))
        .catch((err) => logger.warn(`Warming cache failed | ${formatError(err)}`));
    }
  });
} catch (error) {
  logger.error(`Fail to start | ${formatError(error)}`);
  process.exit(1);
}

process.on("unhandledRejection", (reason) => {
  logger.error(`UNHANDLED_REJECTION | ${formatError(reason)}`);
  if (reason instanceof Error && reason.stack) logger.debug(reason.stack);
});
process.on("uncaughtException", (err) => {
  logger.error(`UNCAUGHT_EXCEPTION | ${formatError(err)}`);
  if (err.stack) logger.debug(err.stack);
});

async function shutdown(signal: string) {
  logger.log(signal);
  stopCronJob();
  server?.close();
  await pg?.close();
  process.exit(0);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
