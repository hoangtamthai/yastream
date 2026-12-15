export function toAbsoluteM3u8(url: string, playlist: string) {
  const lines = playlist.split(/\r?\n/);
  if (!lines.some((line) => line.trim().startsWith("#EXTM3U"))) {
    return playlist;
  }

  const resolveUri = (uri: string): string => {
    try {
      return new URL(uri, url).toString();
    } catch {
      return uri;
    }
  };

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
