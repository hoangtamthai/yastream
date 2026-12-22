import prometheusClient, { Counter, Gauge } from "prom-client";
import { ENV } from "../env.js";

const metricPrefix = (ENV.DISPLAY_NAME || "yastream")
  .replace(/[^a-zA-Z0-9_]/g, "_")
  .replace(/^[0-9]/, "_$&");

let resourceViews: Counter | undefined;
let currentVisitors: Gauge | undefined;
let resourceRatelimit: Counter | undefined;

if (ENV.PROMETHEUS_ENABLED) {
  if (typeof Bun !== "undefined") {
    new prometheusClient.Gauge({
      name: "process_resident_memory_bytes",
      help: "Resident memory size in bytes.",
      collect() {
        this.set(process.memoryUsage().rss);
      },
    });
    new prometheusClient.Gauge({
      name: "process_heap_used_bytes",
      help: "Process heap used in bytes.",
      collect() {
        this.set(process.memoryUsage().heapUsed);
      },
    });
    new prometheusClient.Gauge({
      name: "process_uptime_seconds",
      help: "Process uptime in seconds.",
      collect() {
        this.set(process.uptime());
      },
    });
  } else {
    prometheusClient.collectDefaultMetrics();
  }

  resourceViews = new prometheusClient.Counter({
    name: `${metricPrefix}_resource_total`,
    help: "Total resource requests",
    labelNames: ["resource"],
  });
  currentVisitors = new prometheusClient.Gauge({
    name: `${metricPrefix}_current_visitors`,
    help: "Active unique visitors (15m session)",
  });
  resourceRatelimit = new prometheusClient.Counter({
    name: `${metricPrefix}_resource_ratelimit`,
    help: "Resource that reached rate limit",
    labelNames: ["resource", "wait"],
  });
}

function histogram(name: string, help: string, labelNames: string[]) {
  if (!ENV.PROMETHEUS_ENABLED) return;
  return new prometheusClient.Histogram({
    name: `${metricPrefix}_${name}_seconds`,
    help,
    labelNames,
    buckets: [0.005, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60],
  });
}

function counter(name: string, help: string, labelNames: string[]) {
  if (!ENV.PROMETHEUS_ENABLED) return;
  return new prometheusClient.Counter({
    name: `${metricPrefix}_${name}_total`,
    help,
    labelNames,
  });
}

// Labels must come from bounded sets, never IDs, provider URLs or user config.
export const metrics = {
  sourceCount: ENV.PROMETHEUS_ENABLED
    ? new prometheusClient.Histogram({
        name: `${metricPrefix}_stream_provider_count`,
        help: "Providers with at least one usable URL per stream response",
        labelNames: ["cache"],
        buckets: [0, 1, 2, 3, 4, 5, 6, 7],
      })
    : undefined,
  resource: histogram("resource_duration", "Resource response time", [
    "resource",
    "cache",
  ]),
  firstStream: histogram(
    "first_stream",
    "Time until the first provider returns a playable URL",
    ["cache"],
  ),
  streamWait: histogram(
    "stream_wait",
    "Time between first URL and final stream list",
    ["cache"],
  ),
  provider: histogram("provider_duration", "Provider operation duration", [
    "provider",
    "resource",
    "outcome",
  ]),
  streams: counter("stream_responses", "Stream responses by completeness", [
    "result",
  ]),
  cache: counter("cache_events", "Cache operations", ["family", "event"]),
  upstream: counter("upstream_requests", "Upstream HTTP attempts", [
    "service",
    "operation",
    "outcome",
  ]),
  background: counter("background_tasks", "Background work by outcome", [
    "task",
    "outcome",
  ]),
};

export default prometheusClient;
export { currentVisitors, resourceRatelimit, resourceViews };
