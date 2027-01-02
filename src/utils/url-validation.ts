// URL validation utilities for exact/subdomain hostname matching & SSRF prevention

const HTTP_SCHEME_RE = /^https?:\/\//i;

function extractHost(input: string): { host: string; fromUrl: boolean } {
  const trimmed = input.trim();
  if (HTTP_SCHEME_RE.test(trimmed)) {
    return {
      host: new URL(trimmed).hostname.toLowerCase().replace(/\.$/, ""),
      fromUrl: true,
    };
  }
  if (trimmed.includes("://")) {
    throw new Error("Unsupported protocol");
  }
  return {
    host: trimmed.toLowerCase().replace(/\.$/, ""),
    fromUrl: false,
  };
}

function hostMatches(
  candidate: string,
  targetHost: string,
  fromUrl: boolean,
): boolean {
  const normalizedTarget = extractHost(targetHost).host;
  if (!candidate || !normalizedTarget) return false;
  if (fromUrl && !candidate.includes(".")) {
    // Reject single-label internal hostnames like http://ouo:8191 or http://gofile/
    return false;
  }
  if (
    candidate === normalizedTarget ||
    candidate.endsWith(`.${normalizedTarget}`)
  ) {
    return true;
  }
  return false;
}

/**
 * Checks if a URL's hostname (or dotted host) matches the given host or its subdomains.
 * Prevents substring attacks like evil.example.com matching example.com, and rejects
 * single-label internal hostnames on http(s) URLs.
 */
export function matchesHost(url: string, host: string): boolean {
  try {
    const { host: candidate, fromUrl } = extractHost(url);
    return hostMatches(candidate, host, fromUrl);
  } catch {
    return false;
  }
}

/**
 * Unwraps Yastream-generated MediaFlowProxy URLs back to their upstream URL.
 */
export function unwrapMediaflowUrl(url: string): string {
  if (!url || !url.includes("?")) return url;
  try {
    const source = new URL(url);
    if (
      source.pathname.endsWith("/proxy/hls/manifest.m3u8") ||
      source.pathname.endsWith("/proxy/transcode/playlist.m3u8")
    ) {
      const wrapped = source.searchParams.get("d");
      if (wrapped && HTTP_SCHEME_RE.test(wrapped)) {
        return wrapped;
      }
    }
  } catch {
    // Relative or opaque link.
  }
  return url;
}

// Recognize explicit Unix timestamps only. An opaque token or relative time
// must not be interpreted as an already expired link.
export function urlExpiry(url: string) {
  if (!url || (!url.includes("?") && !url.includes("/subtitle/")))
    return Infinity;
  try {
    let source = new URL(url);
    // Unwrap only the routes Yastream generates. Other providers may use
    // a "d" parameter for unrelated data.
    let wrapped: string | null = null;
    if (source.pathname.startsWith("/subtitle/")) {
      wrapped = decodeURIComponent(source.pathname.slice("/subtitle/".length));
    } else {
      const unwrapped = unwrapMediaflowUrl(url);
      if (unwrapped !== url) wrapped = unwrapped;
    }
    if (wrapped && HTTP_SCHEME_RE.test(wrapped)) source = new URL(wrapped);
    const params = source.searchParams;
    const raw =
      params.get("expires") ??
      params.get("Expires") ??
      params.get("expire") ??
      params.get("exp");
    if (raw && /^\d{10}(?:\d{3})?$/.test(raw)) {
      return Number(raw) * (raw.length === 10 ? 1000 : 1);
    }
  } catch {
    // Relative or opaque link.
  }
  return Infinity;
}

export function assertSafeMediaRedirect(
  sourceUrl: string,
  headers: Record<string, string> | undefined,
  target: unknown,
): void {
  if (
    typeof target !== "string" ||
    !isSafePublicUrl(target) ||
    (headers && new URL(target).origin !== new URL(sourceUrl).origin)
  ) {
    throw new Error("Invalid media redirect");
  }
}

/**
 * Checks if a URL's hostname (or dotted host) matches any of the given hosts or their subdomains.
 */
export function matchesAnyHost(url: string, hosts: string[]): boolean {
  try {
    const { host: candidate, fromUrl } = extractHost(url);
    return hosts.some((h) => hostMatches(candidate, h, fromUrl));
  } catch {
    return false;
  }
}

/**
 * Matches either a bare hoster label without TLD (e.g. "pixeldrain" -> "pixeldrain.com")
 * or a full URL/hostname against the target host.
 */
export function matchesHosterLabel(label: string, host: string): boolean {
  const trimmed = label.trim().toLowerCase();
  if (!trimmed) return false;
  if (!HTTP_SCHEME_RE.test(trimmed) && !trimmed.includes(".")) {
    const normalizedTarget = extractHost(host).host;
    return trimmed === normalizedTarget.replace(/\.[^.]+$/, "");
  }
  return matchesHost(trimmed, host);
}

/**
 * Checks whether a URL is a public HTTP/HTTPS URL safe for outbound requests
 * (blocks credentials, non-HTTP protocols, loopback/private/reserved IPs,
 * single-label hostnames, and internal/local domains).
 */
export function isSafePublicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }

    const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!rawHost) {
      return false;
    }

    if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
      const ipv6 = rawHost.slice(1, -1);
      if (
        !ipv6 ||
        ipv6 === "::" ||
        ipv6 === "::1" ||
        ipv6.startsWith("::ffff:") ||
        ipv6.startsWith("fc") ||
        ipv6.startsWith("fd") ||
        /^fe[89ab]/.test(ipv6) ||
        ipv6.startsWith("ff")
      ) {
        return false;
      }
      return true;
    }

    if (
      rawHost === "localhost" ||
      rawHost.endsWith(".localhost") ||
      rawHost.endsWith(".local") ||
      rawHost.endsWith(".internal") ||
      !rawHost.includes(".")
    ) {
      return false;
    }

    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(
      rawHost,
    );
    if (ipv4Match) {
      if (!ipv4Match[1] || !ipv4Match[2] || !ipv4Match[3] || !ipv4Match[4]) {
        return false;
      }
      const a = Number(ipv4Match[1]);
      const b = Number(ipv4Match[2]);
      const c = Number(ipv4Match[3]);
      const d = Number(ipv4Match[4]);
      if (
        a > 255 ||
        b > 255 ||
        c > 255 ||
        d > 255 ||
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}
