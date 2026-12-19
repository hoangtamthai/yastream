import { ENV } from "../env.js";
import { formatError, Logger } from "../logger.js";

const logger = new Logger("NTFY");
type Priority = "min" | "low" | "default" | "high" | "max";

export async function ntfy(
  title: string,
  message: string,
  priority: Priority = "default",
) {
  if (!ENV.NTFY_URL) return;
  try {
    const res = await fetch(ENV.NTFY_URL, {
      method: "POST",
      headers: { Markdown: "yes", Priority: priority },
      body: `**${title}**\n${message}`,
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel();
  } catch (error) {
    logger.warn(`Failed to send notification | ${formatError(error)}`);
  }
}
