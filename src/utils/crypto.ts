import { createHash, timingSafeEqual } from "node:crypto";

export function hashSHA256(input: string): string {
  if (typeof Bun !== "undefined") {
    return new Bun.CryptoHasher("sha256").update(input).digest("hex");
  }
  return createHash("sha256").update(input).digest("hex");
}

export function hashMD5(input: string): string {
  if (typeof Bun !== "undefined") {
    return new Bun.CryptoHasher("md5").update(input).digest("hex");
  }
  return createHash("md5").update(input).digest("hex");
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}
