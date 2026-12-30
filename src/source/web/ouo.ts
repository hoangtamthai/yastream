import * as cheerio from "cheerio";
import { getOuo } from "../../db/query/ouo.js";
import {
  CMD,
  RequestPayload,
  sendFlareSolverr,
} from "../../utils/browser/flaresolverr.js";
import { OuoError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { isSafePublicUrl, matchesAnyHost } from "../../utils/url-validation.js";

export const OUO_HOSTS = ["ouo.io", "ouo.press"];

const logger = new Logger("OUO");

export async function getOuoFinalUrl(url: string, session: string = "ouo") {
  const id = getOuoId(url);
  if (!id) throw new OuoError("No id found");

  const dbOuo = await getOuo(id);
  if (dbOuo?.redirectedUrl) {
    return dbOuo.redirectedUrl;
  }

  if (!isSafePublicUrl(url)) {
    throw new OuoError("Unsafe ouo URL");
  }

  logger.log(`Get final url with flaresolverr | ${url}`);
  let currentUrl = url;
  let cmd: CMD = "request.get";
  let postData: string | undefined;
  let finalUrl: string | undefined;

  for (let i = 0; i < 3; i++) {
    logger.debug(`round ${i} | ${currentUrl}`);
    const payload: RequestPayload = {
      url: currentUrl,
      session,
      maxTimeout: 20000,
      cmd,
    };
    if (cmd === "request.post" && postData) {
      payload.postData = postData;
    }

    const data = await sendFlareSolverr(payload);
    const content = data?.solution?.response;
    finalUrl = data?.solution?.url;
    if (!content) throw new OuoError("No content");
    if (finalUrl && !matchesAnyHost(finalUrl, OUO_HOSTS)) {
      logger.log(`Final Url ${finalUrl}`);
      return finalUrl;
    }

    const $ = cheerio.load(content);
    const form =
      $("#form-captcha").attr("action")
        ? $("#form-captcha")
        : $("#form-go").attr("action")
          ? $("#form-go")
          : $("#form-shorten");
    const action = form.attr("action");
    const method = form.attr("method");
    if (!action) throw new OuoError("No redirect url or form action");

    let resolvedAction: URL;
    try {
      resolvedAction = new URL(action, currentUrl);
    } catch {
      throw new OuoError("Invalid form action URL");
    }
    if (!isSafePublicUrl(resolvedAction.toString())) {
      throw new OuoError("Unsafe form action URL");
    }

    const params = new URLSearchParams();
    const token = String(form.find('input[name="_token"]').val() ?? "");
    const cfTurnstile = String(
      form.find('input[name="cf-turnstile-response"]').val() ?? "",
    );
    const xToken = String(form.find('input[name="x-token"]').val() ?? "");
    const vToken = String(form.find('input[name="v-token"]').val() ?? "");

    params.set("_token", token);
    if (cfTurnstile) params.set("cf-turnstile-response", cfTurnstile);
    params.set("x-token", xToken);
    if (vToken) params.set("v-token", vToken);

    if (method?.toUpperCase() === "POST") {
      cmd = "request.post";
      currentUrl = resolvedAction.toString();
      postData = params.toString();
    } else {
      cmd = "request.get";
      for (const [k, v] of params.entries()) {
        resolvedAction.searchParams.set(k, v);
      }
      currentUrl = resolvedAction.toString();
      postData = undefined;
    }
  }

  if (finalUrl && !matchesAnyHost(finalUrl, OUO_HOSTS)) {
    logger.log(`Final Url ${finalUrl}`);
    return finalUrl;
  }
  throw new OuoError(`Failed to resolve final url after 3 rounds: ${url}`);
}

export function getOuoId(url: string) {
  try {
    return new URL(url).pathname.replace(/\/+$/, "").split("/").pop();
  } catch {
    return url.split("?")[0]?.replace(/\/+$/, "").split("/").pop();
  }
}
