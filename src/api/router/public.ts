import fs from "node:fs";
import path from "node:path";
import { serveStatic } from "@hono/bun";
import { Hono } from "hono";
import pkg from "../../../package.json" with { type: "json" };
import { defaultConfig } from "../../lib/manifest.js";
import { ENV } from "../../utils/env.js";

const publicRouter = new Hono();
const rootDir = process.cwd();
const publicDir = path.join(rootDir, "public");
const CACHE_CONTROL = "max-age=3600, public";

function sanitizeInlineScriptValue(val: string): string {
  return val.replace(/["'<>\\\r\n]/g, "");
}

function escapeJsonForHtml(json: string): string {
  return json
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function mdToHtml(md: string) {
  return md
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/^### (.*$)/gim, "<h4>$1</h4>")
    .replace(/^## (.*$)/gim, "<h3>$1</h3>")
    .replace(/^# (.*$)/gim, "<h2>$1</h2>")
    .replace(/^(\d+\.\s+.*)$/gm, "<li>$1</li>")
    .replace(/^[*-] (.*$)/gim, "<li>$1</li>")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
}

function loadLandingPage(): string | null {
  const filePath = path.join(publicDir, "landing.html");
  if (!fs.existsSync(filePath)) return null;
  const changelogPath = path.join(rootDir, "CHANGELOG.md");
  const changelog = fs.existsSync(changelogPath)
    ? fs.readFileSync(changelogPath, "utf-8")
    : "";
  const changelogHtml = mdToHtml(changelog);
  const defaultConfigJson = escapeJsonForHtml(JSON.stringify(defaultConfig));
  const umamiUrl = sanitizeInlineScriptValue(ENV.UMAMI_URL);
  const umamiWebsiteId = sanitizeInlineScriptValue(ENV.UMAMI_WEBSITE_ID);
  const umamiShareId = sanitizeInlineScriptValue(ENV.UMAMI_SHARE_ID);

  return fs
    .readFileSync(filePath, "utf8")
    .replace("{{VERSION}}", () => pkg.version)
    .replaceAll("{{UMAMI_URL}}", () => umamiUrl)
    .replaceAll("{{UMAMI_WEBSITE_ID}}", () => umamiWebsiteId)
    .replaceAll("{{UMAMI_SHARE_ID}}", () => umamiShareId)
    .replace("{{CHANGELOG}}", () => changelogHtml)
    .replace("{{DEFAULT_CONFIG}}", () => defaultConfigJson);
}

// Preload once at startup so requests don't do sync disk I/O
const cachedLandingHtml = loadLandingPage();

publicRouter.on("GET", ["/", "/configure", "/:configBase64/configure"], (c) => {
  if (!cachedLandingHtml) return c.notFound();
  c.header("Cache-Control", CACHE_CONTROL);
  return c.html(cachedLandingHtml);
});

const staticMiddleware = serveStatic({ root: "./public" });
publicRouter.use("/*", async (c, next) => {
  if (c.req.path === "/landing.html" || c.req.path.startsWith("/dashboard")) {
    return await next();
  }
  const res = await staticMiddleware(c, next);
  const targetRes = res ?? c.res;
  if (targetRes && targetRes.status >= 200 && targetRes.status < 300) {
    targetRes.headers.set("Cache-Control", CACHE_CONTROL);
  }
  return res;
});

export default publicRouter;
