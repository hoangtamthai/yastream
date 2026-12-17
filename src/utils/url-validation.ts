// URL validation utilities for exact hostname matching
// Prevents substring attacks and ensures secure URL validation

function extractHost(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return new URL(trimmed).hostname.toLowerCase();
  }
  return trimmed.toLowerCase();
}

function hostMatches(candidate: string, targetHost: string): boolean {
  const normalizedTarget = extractHost(targetHost);
  if (candidate === normalizedTarget) return true;
  // Support short hoster labels without TLD (e.g. "pixeldrain" matching "pixeldrain.com")
  if (!candidate.includes(".")) {
    return candidate === normalizedTarget.replace(/\.[^.]+$/, "");
  }
  return false;
}

/**
 * Checks if a URL's hostname (or short host label) matches the given host.
 * Prevents substring attacks like evil.example.com matching example.com.
 */
export function matchesHost(url: string, host: string): boolean {
  try {
    return hostMatches(extractHost(url), host);
  } catch {
    return false;
  }
}

/**
 * Checks if a URL's hostname (or short host label) matches any of the given hosts.
 */
export function matchesAnyHost(url: string, hosts: string[]): boolean {
  try {
    const candidate = extractHost(url);
    return hosts.some((h) => hostMatches(candidate, h));
  } catch {
    return false;
  }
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
      if (
        !ipv4Match[1] ||
        !ipv4Match[2] ||
        !ipv4Match[3] ||
        !ipv4Match[4]
      ) {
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
