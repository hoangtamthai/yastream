import { describe, expect, it } from "vitest";
import {
  isSafePublicUrl,
  matchesAnyHost,
  matchesHost,
  matchesHosterLabel,
} from "./url-validation.js";

describe("isSafePublicUrl", () => {
  it("allows public http and https URLs", () => {
    expect(
      isSafePublicUrl("https://api.ratingposterdb.com/key/imdb/tt123.jpg?fallback=true"),
    ).toBe(true);
    expect(isSafePublicUrl("http://posters.example.com:8080/p/1.webp")).toBe(true);
    expect(isSafePublicUrl("https://8.8.8.8/poster.jpg")).toBe(true);
    expect(isSafePublicUrl("https://[2606:4700:4700::1111]/poster.jpg")).toBe(true);
  });

  it("rejects non-HTTP protocols, malformed URLs, and embedded credentials", () => {
    expect(isSafePublicUrl("")).toBe(false);
    expect(isSafePublicUrl("not a url")).toBe(false);
    expect(isSafePublicUrl("file:///etc/passwd")).toBe(false);
    expect(isSafePublicUrl("javascript:alert(1)")).toBe(false);
    expect(isSafePublicUrl("ftp://example.com/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("https://user:pass@example.com/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("https://user@example.com/poster.jpg")).toBe(false);
  });

  it("rejects localhost, internal domains, and single-label hostnames", () => {
    expect(isSafePublicUrl("http://localhost/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://localhost:55913/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("https://api.localhost/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://localhost./poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://flaresolverr:8191/v1")).toBe(false);
    expect(isSafePublicUrl("http://postgres:5432/db")).toBe(false);
    expect(isSafePublicUrl("http://printer.local/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://metadata.google.internal/computeMetadata/v1/")).toBe(false);
  });

  it("rejects private, loopback, link-local, CGNAT, and reserved IPv4 addresses", () => {
    expect(isSafePublicUrl("http://127.0.0.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://127.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://0.0.0.0/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://10.0.0.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://172.16.0.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://172.31.255.254/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://172.32.0.1/poster.jpg")).toBe(true);
    expect(isSafePublicUrl("http://192.168.1.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(isSafePublicUrl("http://100.64.0.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://192.0.2.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://198.18.0.1/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://224.0.0.1/poster.jpg")).toBe(false);
  });

  it("rejects private, loopback, link-local, multicast, and IPv4-mapped IPv6 addresses", () => {
    expect(isSafePublicUrl("http://[::1]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[::]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[fc00::1]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[fd12:3456::1]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[fe80::1]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[ff02::1]/poster.jpg")).toBe(false);
    expect(isSafePublicUrl("http://[::ffff:127.0.0.1]/poster.jpg")).toBe(false);
  });
});

describe("host matching", () => {
  it("matches exact and subdomain hosts while blocking lookalike and single-label internal URLs", () => {
    expect(matchesHost("https://pixeldrain.com/u/abc", "pixeldrain.com")).toBe(
      true,
    );
    expect(
      matchesHost("https://cdn.pixeldrain.com/u/abc", "pixeldrain.com"),
    ).toBe(true);
    expect(
      matchesHost("https://evilpixeldrain.com/u/abc", "pixeldrain.com"),
    ).toBe(false);
    expect(matchesHost("http://pixeldrain:8080/u/abc", "pixeldrain")).toBe(
      false,
    );
    expect(matchesHost("ftp://pixeldrain.com/u/abc", "pixeldrain.com")).toBe(
      false,
    );
    expect(
      matchesAnyHost("https://sub.ouo.io/abc", ["ouo.io", "ouo.press"]),
    ).toBe(true);
  });

  it("matches bare hoster labels and full URLs via matchesHosterLabel", () => {
    expect(matchesHosterLabel("pixeldrain", "pixeldrain.com")).toBe(true);
    expect(
      matchesHosterLabel("https://dl.pixeldrain.com/u/1", "pixeldrain.com"),
    ).toBe(true);
    expect(matchesHosterLabel("evilpixeldrain", "pixeldrain.com")).toBe(false);
    expect(matchesHosterLabel("", "pixeldrain.com")).toBe(false);
  });
});
