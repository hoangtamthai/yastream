import { UserConfig } from "../../lib/manifest.js";
import { postRedirectedUrlCDP } from "../../utils/browser/puppeteer.js";
import { getMediaflowproxyTranscodeUrl } from "../../utils/mediaflowproxy.js";

export const SEND_HOSTS = ["send.cm", "send.now"];
const SEND_ORIGIN = `https://${SEND_HOSTS[0]}`;

export async function getSendDownloadUrl(url: string, config: UserConfig) {
  let id: string | undefined;
  try {
    id = new URL(url).pathname.replace(/\/+$/, "").split("/").pop();
  } catch {
    return "";
  }
  if (!id) return "";
  const postData = new URLSearchParams({
    op: "download2",
    id,
    rand: "",
    referer: "",
    download_a: "CONTINUE",
  }).toString();
  const streamUrl = await postRedirectedUrlCDP(`${SEND_ORIGIN}/`, postData);
  if (!streamUrl) return "";
  return getMediaflowproxyTranscodeUrl(streamUrl, config);
}
