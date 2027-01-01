import { metrics } from "../../utils/analytic/prometheus.js";
import { Logger, formatError } from "../../utils/logger.js";
import { withOperation } from "../../utils/operation.js";

type Kind = "write" | "catalog" | "refresh";
type Task = { key: string; kind: Kind; run: () => Promise<unknown> };
const logger = new Logger("BACKGROUND");

export class TaskQueue {
  private readonly keys = new Set<string>();
  private readonly waiting: Task[] = [];
  private active = 0;
  private accepting = true;
  private readonly idle = new Set<() => void>();

  constructor(
    private readonly workers: number,
    private readonly maxWaiting: number,
  ) {}

  enqueue(kind: Kind, id: string, run: Task["run"]): boolean {
    const key = `${kind}:${id}`;
    if (this.keys.has(key)) return true;
    if (
      !this.accepting ||
      (this.active >= this.workers && this.waiting.length >= this.maxWaiting)
    ) {
      metrics.background?.inc({ task: kind, outcome: "dropped" });
      return false;
    }
    this.keys.add(key);
    this.waiting.push({ kind, key, run });
    metrics.background?.inc({ task: kind, outcome: "queued" });
    this.pump();
    return true;
  }

  private dropWaiting() {
    for (const item of this.waiting.splice(0)) {
      this.keys.delete(item.key);
      metrics.background?.inc({ task: item.kind, outcome: "dropped" });
    }
  }

  private pump() {
    while (this.active < this.workers && this.waiting.length) {
      const { kind, key, run } = this.waiting.shift()!;
      this.active++;
      void withOperation({ background: true }, async () => {
        try {
          // Allow the caller to finish serializing its response before a worker
          // performs CPU-intensive preparation or starts a new network request.
          await new Promise<void>((resolve) => setImmediate(resolve));
          await run();
          metrics.background?.inc({ task: kind, outcome: "completed" });
        } catch (error) {
          metrics.background?.inc({ task: kind, outcome: "failed" });
          logger.warn(`${kind} failed | ${formatError(error)}`);
        } finally {
          this.keys.delete(key);
          this.active--;
          this.pump();
        }
      });
    }
    if (this.active === 0) {
      for (const resolve of this.idle) resolve();
      this.idle.clear();
    }
  }

  async whenIdle() {
    if (this.active > 0)
      await new Promise<void>((resolve) => this.idle.add(resolve));
  }

  async drain(timeoutMs: number, dropQueued = false) {
    this.accepting = false;
    if (dropQueued) this.dropWaiting();
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.idle.delete(finish);
        resolve();
      };
      const timer = setTimeout(() => {
        this.dropWaiting();
        finish();
      }, timeoutMs);
      this.idle.add(finish);
    });
  }
}

// Separate queues prevent poster requests from occupying all write slots.
export const writes = new TaskQueue(2, 100);
export const enrichment = new TaskQueue(2, 32);

export async function drainBackground(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  // Drop unstarted enrichment tasks and cap in-flight enrichment wait so
  // pending database writes always receive dedicated shutdown time.
  await enrichment.drain(Math.min(Math.floor(timeoutMs / 2), 2_000), true);
  await writes.drain(Math.max(0, deadline - Date.now()));
}
