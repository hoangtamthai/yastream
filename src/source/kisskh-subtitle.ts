import { AxiosRequestConfig } from "axios";
import crypto from "node:crypto";
import { axiosGet } from "../utils/axios.js";
import { cache } from "../utils/cache.js";
import { createSingleflight } from "../utils/concurrency.js";
import { hashSHA256 } from "../utils/crypto.js";
import { ENV } from "../utils/env.js";
import { formatError, Logger, sanitizeUrl } from "../utils/logger.js";
import { getProxyUrl } from "../utils/proxy/proxy.js";
import { isSafePublicUrl } from "../utils/url-validation.js";

const logger = new Logger("SUB");

interface DecryptionKey {
  key: Buffer;
  iv: Buffer;
}

const DECRYPT_KEYS: Record<"txt" | "txt1" | "default", DecryptionKey> = {
  txt: {
    key: Buffer.from("8056483646328763"),
    iv: Buffer.from("6852612370185273"),
  },
  txt1: {
    key: Buffer.from("AmSmZVcH93UQUezi"),
    iv: Buffer.from("ReBKWW8cqdjPEnF6"),
  },
  default: {
    key: Buffer.from("sWODXX04QRTkHdlZ"),
    iv: Buffer.from("8pwhapJeC4hrS9hO"),
  },
};

const BASE64_LINE_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

function isEncrypted(trimmed: string) {
  // AES-128-CBC ciphertext is at least 16 bytes -> >= 24 base64 chars and a multiple of 4
  return (
    trimmed.length >= 24 &&
    trimmed.length % 4 === 0 &&
    BASE64_LINE_REGEX.test(trimmed)
  );
}

function unwrapJsonString(data: string): string {
  const trimmed = data.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through
    }
  }
  return data.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
}

function decrypt(data: string, key: Buffer, iv: Buffer): string {
  const normalizedData = unwrapJsonString(data);
  const lines = normalizedData.split(/\r?\n/);
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (isEncrypted(trimmed)) {
        try {
          const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
          let decryptedLine = decipher.update(trimmed, "base64", "utf8");
          decryptedLine += decipher.final("utf8");
          return decryptedLine;
        } catch {
          logger.warn(`Fail to decrypt | ${trimmed}`);
          return line;
        }
      }
      return line;
    })
    .join("\n");
}

function detectFormat(url: string): "txt" | "txt1" | "default" {
  const lowerUrl = (url.split("?")[0] || url).toLowerCase();
  if (lowerUrl.endsWith(".txt1")) return "txt1";
  if (lowerUrl.endsWith(".txt")) return "txt";
  return "default";
}

const loadOnce = createSingleflight();

export async function getSetDecryptedSubtitle(
  subtitleUrl: string,
): Promise<string | null> {
  if (!isSafePublicUrl(subtitleUrl)) {
    return null;
  }

  const decryptSubKey = `subtitles:body:${hashSHA256(subtitleUrl)}`;
  const cached: string | null = cache.get(decryptSubKey);
  if (cached !== null) {
    return cached;
  }

  return loadOnce(decryptSubKey, async () => {
    try {
      const proxiedUrl = getProxyUrl(subtitleUrl);
      const config: AxiosRequestConfig = {
        responseType: "text",
        timeout: 20000,
        maxRedirects: 0,
        maxContentLength: 2 * 1024 * 1024,
      };

      let encryptedData: string | null = null;
      const preferProxy =
        ENV.PROXY_KISSKH_SUBTITLE && proxiedUrl !== subtitleUrl;
      if (preferProxy) {
        encryptedData = await axiosGet<string>(proxiedUrl, config);
      } else {
        try {
          encryptedData = await axiosGet<string>(subtitleUrl, config);
        } catch {
          encryptedData = null;
        }
        if (!encryptedData && proxiedUrl !== subtitleUrl) {
          encryptedData = await axiosGet<string>(proxiedUrl, config);
        }
      }
      if (!encryptedData) return null;

      // Detect format from the original subtitle URL, not the proxied URL
      const format = detectFormat(subtitleUrl);
      const { key, iv } = DECRYPT_KEYS[format];
      logger.log(`Decrypt | ${sanitizeUrl(subtitleUrl)}`);
      const decrypted = decrypt(encryptedData, key, iv);
      cache.set(decryptSubKey, decrypted);
      return decrypted;
    } catch (error) {
      logger.warn(
        `Failed to decrypt | ${sanitizeUrl(subtitleUrl)} | ${formatError(error)}`,
      );
      return null;
    }
  });
}
