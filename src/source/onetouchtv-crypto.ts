// Decryption
import crypto from "node:crypto";
import { formatError, Logger } from "../utils/logger.js";

const logger = new Logger("ONETOUCHTV");
const KEY_HEX = Buffer.from(
  "Njk2ZDM3MzI2MzY4NjE3MjUwNjE3MzczNzc2ZjcyNjQ2ZjY2NjQ0OTZlNjk3NDU2NjU2Mzc0NmY3MjUzNzQ2ZA==",
  "base64",
).toString();
const IV_HEX = Buffer.from(
  "Njk2ZDM3MzI2MzY4NjE3MjUwNjE3MzczNzc2ZjcyNjQ=",
  "base64",
).toString();
const KEY = Buffer.from(KEY_HEX, "hex");
const IV = Buffer.from(IV_HEX, "hex");
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizeCustomAlphabet(s: string): string {
  return s.replace(/-_\./g, "/").replace(/@/g, "+").replace(/\s+/g, "");
}

function base64ToBytes(b64: string): Buffer {
  let base64 = b64;
  const pad = base64.length % 4;
  if (pad !== 0) base64 += "=".repeat(4 - pad);
  if (!BASE64_REGEX.test(base64)) {
    throw new Error("Invalid base64");
  }
  return Buffer.from(base64, "base64");
}

function parseResult(text: string): any {
  try {
    const json = JSON.parse(text);
    return typeof json === "string" ? JSON.parse(json) : json;
  } catch {
    return text;
  }
}

export function decryptString<T>(input: string): T {
  try {
    if (typeof input !== "string" || !input) {
      throw new Error("Invalid encrypted input");
    }
    const normalized = normalizeCustomAlphabet(input);
    const cipherBytes = base64ToBytes(normalized);
    if (cipherBytes.length === 0 || cipherBytes.length % 16 !== 0) {
      throw new Error(
        `Ciphertext length (${cipherBytes.length}) not multiple of 16`,
      );
    }
    const decipher = crypto.createDecipheriv("aes-256-cbc", KEY, IV);
    const decrypted = Buffer.concat([
      decipher.update(cipherBytes),
      decipher.final(),
    ]);
    return parseResult(decrypted.toString("utf8"));
  } catch (error) {
    logger.warn(`Decryption failed | ${formatError(error)}`);
    throw new Error("Decryption failed");
  }
}
