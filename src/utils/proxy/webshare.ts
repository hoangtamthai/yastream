import { AxiosProxyConfig } from "axios";
import { ENV } from "../env.js";

function parseWebshareHost(): string | undefined {
  const raw = ENV.PROXY_WEBSHARE_URL.trim();
  if (!raw) return undefined;
  try {
    if (/^https?:\/\//i.test(raw)) {
      return new URL(raw).hostname;
    }
    return raw.replace(/\/+$/, "").split(":")[0] || undefined;
  } catch {
    return raw.replace(/^https?:\/\//i, "").replace(/\/+$/, "") || undefined;
  }
}

export function getWebshareProxyConfig(): AxiosProxyConfig | undefined {
  const host = parseWebshareHost();
  if (!host) return undefined;

  const proxyConfig: AxiosProxyConfig = {
    host,
    port: ENV.PROXY_WEBSHARE_PORT,
    protocol: "http",
  };
  if (ENV.PROXY_WEBSHARE_USERNAME || ENV.PROXY_WEBSHARE_PASSWORD) {
    proxyConfig.auth = {
      username: ENV.PROXY_WEBSHARE_USERNAME,
      password: ENV.PROXY_WEBSHARE_PASSWORD,
    };
  }
  return proxyConfig;
}

export function getWebshareProxyUrl() {
  const host = parseWebshareHost();
  if (!host) return undefined;
  if (ENV.PROXY_WEBSHARE_USERNAME || ENV.PROXY_WEBSHARE_PASSWORD) {
    const user = encodeURIComponent(ENV.PROXY_WEBSHARE_USERNAME);
    const pass = encodeURIComponent(ENV.PROXY_WEBSHARE_PASSWORD);
    return `http://${user}:${pass}@${host}:${ENV.PROXY_WEBSHARE_PORT}`;
  }
  return `http://${host}:${ENV.PROXY_WEBSHARE_PORT}`;
}
