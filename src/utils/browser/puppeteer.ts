/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { load } from "cheerio";
import type {
  Browser,
  BrowserContext,
  CDPSession,
  CookieData,
  Handler,
  Page,
} from "puppeteer-core";
import { OUO_HOSTS } from "../../source/web/ouo.js";
import { MKVDRAMA_HOST, PIXELDRAIN_HOST } from "../constant.js";
import { ENV } from "../env.js";
import { handleError } from "../error.js";
import { formatError, Logger, sanitizeUrl } from "../logger.js";
import { isSafePublicUrl, matchesAnyHost, matchesHost } from "../url-validation.js";

const logger = new Logger("PUPPETEER");
const FINAL_HOSTS = [...OUO_HOSTS, PIXELDRAIN_HOST];
const NOT_FINAL_HOSTS = [
  "sl.buisthainan.com",
  "send.cm",
  "send.now",
  "cloudflare.com",
  "challenges.cloudflare.com",
  "google.com",
  "gstatic.com",
  "jsdelivr.net",
];

function isNotFinalHost(reqUrl: string): boolean {
  try {
    const host = new URL(reqUrl).hostname.toLowerCase();
    if (
      host === "send.cm" ||
      host === "send.now" ||
      host === "sl.buisthainan.com"
    ) {
      return true;
    }
    if (matchesHost(host, MKVDRAMA_HOST)) {
      return true;
    }
    return NOT_FINAL_HOSTS.some(
      (h) =>
        h !== "send.cm" &&
        h !== "send.now" &&
        (host === h || host.endsWith(`.${h}`)),
    );
  } catch {
    return true;
  }
}

export async function getBrowser(): Promise<Browser | null> {
  if (!ENV.PUPPETEER_WS_ENDPOINT) {
    logger.warn("PUPPETEER_WS_ENDPOINT is not configured");
    return null;
  }
  const puppeteer = (await import("puppeteer-core")).default;
  const headers: Record<string, string> = {};
  if (ENV.PUPPETEER_AUTH_HEADER) {
    headers.Authorization = ENV.PUPPETEER_AUTH_HEADER;
  }
  return await puppeteer.connect({
    browserWSEndpoint: ENV.PUPPETEER_WS_ENDPOINT,
    headers,
    protocolTimeout: ENV.PUPPETEER_TIMEOUT_MS,
  });
}

function extractFormSubmission(
  html: string,
  formSelector: string,
  baseUrl: string,
): { actionUrl: string; postData: string } {
  const $ = load(html);
  const form = $(formSelector);
  if (!form.length) {
    return { actionUrl: baseUrl, postData: "" };
  }
  const rawAction = form.attr("action") || baseUrl;
  let actionUrl = baseUrl;
  try {
    actionUrl = new URL(rawAction, baseUrl).toString();
  } catch {
    actionUrl = baseUrl;
  }
  const params = new URLSearchParams();
  form.find("input").each((_, el) => {
    const name = $(el).attr("name");
    const value = $(el).val();
    if (name && typeof value === "string") {
      params.append(name, value);
    }
  });
  return { actionUrl, postData: params.toString() };
}

interface CdpRedirectOptions {
  targetUrl: string;
  cookies?: CookieData[];
  userAgent?: string;
  method: "GET" | "POST";
  postData?: string;
  formSelector?: string;
}

async function resolveRedirectedUrlCDP(
  options: CdpRedirectOptions,
): Promise<string | null> {
  const { targetUrl, cookies, userAgent, method, formSelector } = options;
  if (!isSafePublicUrl(targetUrl)) {
    logger.warn(`Blocked unsafe CDP target URL | ${sanitizeUrl(targetUrl)}`);
    return null;
  }

  let postData = options.postData;
  let redirectLocation: string | undefined;

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let client: CDPSession | null = null;

  try {
    browser = await getBrowser();
    if (!browser) return null;

    context = await browser.createBrowserContext();
    if (cookies && cookies.length > 0) {
      await context.setCookie(...cookies);
    }
    page = await context.newPage();
    await page.setUserAgent({ userAgent: userAgent || ENV.USER_AGENT });
    client = await page.createCDPSession();
    await client.send("Network.enable");

    let navigateUrl = targetUrl;
    if (method === "POST" && formSelector && !postData) {
      await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 10000,
      });
      const html = await page.content();
      const extracted = extractFormSubmission(html, formSelector, page.url());
      navigateUrl = extracted.actionUrl;
      postData = extracted.postData;
      if (!isSafePublicUrl(navigateUrl)) {
        logger.warn(
          `Blocked unsafe form action | ${sanitizeUrl(navigateUrl)}`,
        );
        return null;
      }
      logger.trace(`form action ${sanitizeUrl(navigateUrl)}`);
    }

    const onRequestSent: Handler<any> = (params) => {
      if (params.type !== "Document") return;
      const reqUrl: string = params.request?.url || "";
      logger.trace(`reqUrl ${sanitizeUrl(reqUrl)}`);
      if (
        reqUrl.startsWith("http") &&
        !isNotFinalHost(reqUrl) &&
        !redirectLocation
      ) {
        redirectLocation = reqUrl.split("?__cf_chl")[0];
      }
      if (
        method === "GET" &&
        params.documentURL &&
        matchesAnyHost(params.documentURL, FINAL_HOSTS)
      ) {
        redirectLocation = params.documentURL;
      }
    };

    if (method === "POST") {
      await page.setRequestInterception(true);
      let interceptedPrimary = false;
      page.on("request", (interceptRequest) => {
        if (!interceptedPrimary && interceptRequest.isNavigationRequest()) {
          interceptedPrimary = true;
          void interceptRequest
            .continue({
              method: "POST",
              headers: {
                ...interceptRequest.headers(),
                "Content-Type": "application/x-www-form-urlencoded",
              },
              ...(postData !== undefined ? { postData } : {}),
            })
            .catch(() => {});
        } else {
          void interceptRequest.continue().catch(() => {});
        }
      });
    }

    client.on("Network.requestWillBeSent", onRequestSent);
    try {
      await page.goto(navigateUrl, {
        waitUntil: method === "POST" ? "domcontentloaded" : "load",
        timeout: method === "POST" ? 10000 : ENV.PUPPETEER_TIMEOUT_MS,
      });
      if (!redirectLocation) {
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (error) {
      handleError(
        error,
        logger,
        `Fail ${method} CDP request ${sanitizeUrl(targetUrl)}`,
      );
    } finally {
      client.off("Network.requestWillBeSent", onRequestSent);
    }

    if (redirectLocation) {
      logger.log(
        `redirected (CDP): ${sanitizeUrl(targetUrl)} → ${sanitizeUrl(redirectLocation)}`,
      );
      return redirectLocation;
    }
    return null;
  } catch (cdpErr) {
    logger.error(
      `CDP resolution failed | ${sanitizeUrl(targetUrl)} | ${formatError(cdpErr)}`,
    );
    return null;
  } finally {
    if (client) await client.detach().catch(() => {});
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (browser) await browser.disconnect().catch(() => {});
  }
}

export async function postRedirectedUrlCDP(
  targetUrl: string,
  postData?: string,
  cookies?: CookieData[],
  userAgent?: string,
  formSelector?: string,
) {
  const opts: CdpRedirectOptions = { targetUrl, method: "POST" };
  if (postData !== undefined) opts.postData = postData;
  if (cookies !== undefined) opts.cookies = cookies;
  if (userAgent !== undefined) opts.userAgent = userAgent;
  if (formSelector !== undefined) opts.formSelector = formSelector;
  return (await resolveRedirectedUrlCDP(opts)) ?? "";
}

/**
 * Turn on capture network events and get redirected url
 */
export async function getRedirectedUrlCDP(
  targetUrl: string,
  cookies?: CookieData[],
  userAgent?: string,
) {
  const opts: CdpRedirectOptions = { targetUrl, method: "GET" };
  if (cookies !== undefined) opts.cookies = cookies;
  if (userAgent !== undefined) opts.userAgent = userAgent;
  return await resolveRedirectedUrlCDP(opts);
}
