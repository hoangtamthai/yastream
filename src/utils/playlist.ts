export function toAbsoluteM3u8(url: string, playlist: string) {
  if (!playlist.includes("#EXTM3U")) {
    return playlist;
  }

  let baseUrl: URL | null = null;
  try {
    baseUrl = new URL(url);
  } catch {
    baseUrl = null;
  }

  const resolveUri = (uri: string): string => {
    if (!baseUrl) return uri;
    try {
      return new URL(uri, baseUrl).toString();
    } catch {
      return uri;
    }
  };

  const lines = playlist.split(/\r?\n/);
  return lines
    .map((rawLine) => {
      const line = rawLine.trim();
      if (!line) return rawLine;
      if (line.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri) => {
          return `URI="${resolveUri(uri)}"`;
        });
      }
      if (/^https?:\/\//i.test(line)) {
        return line;
      }
      return resolveUri(line);
    })
    .join("\n");
}
