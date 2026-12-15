import axios from "axios";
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
    await axios.post(
      ENV.NTFY_URL,
      `**${title}**\n${message}`,
      {
        headers: { Markdown: "yes", Priority: priority },
        timeout: 5000,
      },
    );
  } catch (error) {
    logger.warn(`Failed to send notification | ${formatError(error)}`);
  }
}
