import type { Context } from "hono";
import StreamService from "../../service/resource/stream-service.js";
import { TTL_SECS } from "../../utils/cache.js";
import { handleError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { toAbsoluteM3u8 } from "../../utils/playlist.js";

const logger = new Logger("STREAMS_API");

export async function streamApiHandler(c: Context) {
  const id = c.req.param("id");
  if (!id) {
    return c.text("Missing parameters", 400);
  }
  const streamId = id.endsWith(".m3u8") ? id.slice(0, -5) : id;
  try {
    const stream = await StreamService.getStream(streamId);
    if (!stream || !stream.playlist) {
      return c.text("No streams found", 404);
    }
    const playlist = toAbsoluteM3u8(stream.url, stream.playlist);
    return c.text(playlist, 200, {
      "Content-Type": "application/vnd.apple.mpegurl",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": `max-age=${TTL_SECS.stream}, public`,
    });
  } catch (error) {
    handleError(error, logger, `Stream API handler failed (${streamId})`);
    return c.text("Internal Server Error", 500);
  }
}
