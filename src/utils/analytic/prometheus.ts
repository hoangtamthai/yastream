import prometheusClient, { Counter, Gauge } from "prom-client";
import { ENV } from "../env.js";

const metricPrefix = ENV.DISPLAY_NAME.replace(/[^a-zA-Z0-9_]/g, "_").replace(
  /^[0-9]/,
  "_$&",
);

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

export default prometheusClient;
export { currentVisitors, resourceRatelimit, resourceViews };
