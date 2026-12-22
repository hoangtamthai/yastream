import { metrics } from "../../utils/analytic/prometheus.js";
import { Logger, formatError } from "../../utils/logger.js";
import { currentOperation, withOperation } from "../../utils/operation.js";

type Kind = "write" | "catalog" | "refresh" | "prefetch" | "probe" | "changes";
type Task = { key: string; kind: Kind; run: () => Promise<unknown> };
const logger = new Logger("BACKGROUND");

export class TaskQueue {
  private readonly keys = new Set<string>();
  private readonly waiting: Task[] = [];
  private active = 0;
  private accepting = true;
  private readonly shutdown = new AbortController();
  private readonly idle = new Set<() => void>();

  constructor(
    private readonly workers: number,
    private readonly maxWaiting: number,
  ) {}

  get busy() {
    return this.active >= this.workers || this.waiting.length > 0;
  }

  enqueue(kind: Kind, id: string, run: Task["run"]): boolean {
    const key = `${kind}:${id}`;
    if (this.keys.has(key)) return true;
    if (
      !this.accepting ||
      currentOperation()?.signal?.aborted ||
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

  private pump() {
    while (this.active < this.workers && this.waiting.length) {
      const { kind, key, run } = this.waiting.shift()!;
      this.active++;
      // Probes own their subprocess and may be interrupted at shutdown.
      // Shared metadata and foreground calls have independent lifetimes.
      const signal =
        kind === "probe" || kind === "changes"
          ? this.shutdown.signal
          : undefined;
      void withOperation(
        { background: true, ...(signal ? { signal } : {}) },
        async () => {
          try {
            // Allow the caller to finish serializing its response before a worker
            // performs CPU-intensive preparation or starts a new network request.
            await new Promise<void>((resolve) => setImmediate(resolve));
            signal?.throwIfAborted();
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
        },
      );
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

  async drain(timeoutMs: number) {
    this.accepting = false;
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.idle.delete(finish);
        resolve();
      };
      const timer = setTimeout(() => {
        this.shutdown.abort();
        for (const item of this.waiting.splice(0)) {
          this.keys.delete(item.key);
          metrics.background?.inc({ task: item.kind, outcome: "dropped" });
        }
        finish();
      }, timeoutMs);
      this.idle.add(finish);
    });
  }
}

// Separate queues prevent poster requests from occupying all write slots.
export const writes = new TaskQueue(2, 100);
export const enrichment = new TaskQueue(2, 32);
export const speculative = new TaskQueue(1, 4);
export const probing = new TaskQueue(2, 24);

export async function drainBackground(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  await Promise.all(
    [enrichment, speculative, probing].map((q) => q.drain(timeoutMs)),
  );
  await writes.drain(Math.max(0, deadline - Date.now()));
}
