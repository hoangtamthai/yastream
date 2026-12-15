/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import { load } from "cheerio";
import puppeteer, { CDPSession, CookieData, Handler, Page } from "puppeteer";
import { OUO_HOSTS } from "../../source/web/ouo.js";
import { matchesAnyHost } from "../../utils/url-validation.js";
import { PIXELDRAIN_HOST } from "../constant.js";
import { ENV } from "../env.js";
import { handleError } from "../error.js";
import { formatError, Logger, sanitizeUrl } from "../logger.js";

const logger = new Logger("PUPPETEER");
const FINAL_HOSTS = [...OUO_HOSTS, PIXELDRAIN_HOST];
const NOT_FINAL_HOSTS = [
  "sl.buisthainan.com",
  "mkvdrama",
  "send",
  "cloudflare",
  "google",
  "gstatic",
  "jsdelivr",
  "turnstile",
];

export async function getBrowser() {
  const headers: Record<string, string> = {};
  if (ENV.PUPPETEER_AUTH_HEADER) {
    headers.Authorization = ENV.PUPPETEER_AUTH_HEADER;
  }
  return await puppeteer.connect({
    browserWSEndpoint: ENV.PUPPETEER_WS_ENDPOINT,
    headers,
  });
}

function parseFormFields(html: string, formSelector: string): string {
  const $ = load(html);
  const form = $(formSelector);
  if (!form.length) return "";

  const params = new URLSearchParams();
  form.find("input").each((_, el) => {
    const name = $(el).attr("name");
    const value = $(el).val();
    if (name && typeof value === "string") {
      params.append(name, value);
    }
  });
  return params.toString();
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
  let postData = options.postData;
  let redirectLocation: string | undefined;

  const browser = await getBrowser();
  let page: Page | null = null;
  let client: CDPSession | null = null;

  try {
    if (cookies && cookies.length > 0) {
      await browser.setCookie(...cookies);
    }
    page = await browser.newPage();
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
      const $ = load(html);
      navigateUrl = $(formSelector).attr("action") || targetUrl;
      postData = parseFormFields(html, formSelector);
      logger.trace(`form action ${navigateUrl}`);
    }

    const onRequestSent: Handler<any> = (params) => {
      const reqUrl: string = params.request?.url || "";
      logger.trace(`reqUrl ${reqUrl}`);
      if (
        reqUrl.startsWith("http") &&
        !NOT_FINAL_HOSTS.some((host) => reqUrl.includes(host)) &&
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
          interceptRequest.continue({
            method: "POST",
            ...(postData !== undefined ? { postData } : {}),
          });
        } else {
          interceptRequest.continue();
        }
      });
    }

    client.on("Network.requestWillBeSent", onRequestSent);
    try {
      await page.goto(navigateUrl, {
        waitUntil: method === "POST" ? "domcontentloaded" : "load",
        timeout: method === "POST" ? 10000 : ENV.PUPPETEER_TIMEOUT_MS,
      });
      await new Promise((r) => setTimeout(r, 500));
    } catch (error) {
      handleError(error, logger, `Fail ${method} CDP request ${targetUrl}`);
    } finally {
      client.off("Network.requestWillBeSent", onRequestSent);
    }

    if (redirectLocation) {
      logger.log(`redirected (CDP): ${targetUrl} → ${redirectLocation}`);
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
    await browser.disconnect().catch(() => {});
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
