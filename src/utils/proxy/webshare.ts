import { AxiosProxyConfig } from "axios";
import { ENV } from "../env.js";

export function getWebshareProxyConfig(): AxiosProxyConfig | undefined {
  if (!ENV.PROXY_WEBSHARE_URL) return undefined;
  return {
    host: ENV.PROXY_WEBSHARE_URL,
    port: ENV.PROXY_WEBSHARE_PORT,
    auth: {
      username: ENV.PROXY_WEBSHARE_USERNAME,
      password: ENV.PROXY_WEBSHARE_PASSWORD,
    },
    protocol: "http",
  };
}

export function getWebshareProxyUrl() {
  if (!ENV.PROXY_WEBSHARE_URL) return undefined;
  const user = encodeURIComponent(ENV.PROXY_WEBSHARE_USERNAME);
  const pass = encodeURIComponent(ENV.PROXY_WEBSHARE_PASSWORD);
  return `http://${user}:${pass}@${ENV.PROXY_WEBSHARE_URL}:${ENV.PROXY_WEBSHARE_PORT}`;
}
