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
