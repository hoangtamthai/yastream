import { axiosPost } from "../../utils/axios.js";
import { DECRYPTIT_ORIGIN } from "../../utils/constant.js";
import { DecryptitError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { isSafePublicUrl } from "../../utils/url-validation.js";

interface DecryptitResponse {
  success?: {
    message?: string;
    links?: string[];
  };
}

const logger = new Logger("DECRYPTIT");

export async function getUrlsFromDecryptit(dlcContent: string) {
  const data = `content=${encodeURIComponent(dlcContent)}`;
  const response = await axiosPost<DecryptitResponse>(
    `${DECRYPTIT_ORIGIN}/decrypt/paste`,
    data,
  );
  const rawLinks = response?.success?.links;
  if (!rawLinks) throw new DecryptitError("No response links");
  const links = rawLinks.filter((link) => isSafePublicUrl(link));
  logger.log(`getUrlsFromDecryptit ${links.length}`);
  return links;
}
