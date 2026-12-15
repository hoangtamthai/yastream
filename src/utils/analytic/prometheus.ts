import prometheusClient, { Counter, Gauge } from "prom-client";
import { ENV } from "../env.js";

const metricPrefix = ENV.DISPLAY_NAME.replace(/[^a-zA-Z0-9_]/g, "_").replace(
  /^[0-9]/,
  "_$&",
);

let resourceViews: Counter | undefined;
let currentVisitors: Gauge | undefined;
let resourceRatelimit: Gauge | undefined;
let clientViews: Counter | undefined;
if (ENV.PROMETHEUS_ENABLED) {
  prometheusClient.collectDefaultMetrics(); // CPU/memory auto-metrics
  resourceViews = new prometheusClient.Counter({
    name: `${metricPrefix}_resource_total`,
    help: "Total resource requests",
    labelNames: ["resource"],
  });
  currentVisitors = new prometheusClient.Gauge({
    name: `${metricPrefix}_current_visitors`,
    help: "Active unique visitors (15m session)",
  });
  resourceRatelimit = new prometheusClient.Gauge({
    name: `${metricPrefix}_resource_ratelimit`,
    help: "Resource that reached rate limit",
    labelNames: ["resource", "wait"],
  });
  clientViews = new prometheusClient.Counter({
    name: `${metricPrefix}_client_request`,
    help: "Total requests per client",
    labelNames: ["resource"],
  });
}
export default prometheusClient;
export { clientViews, currentVisitors, resourceRatelimit, resourceViews };
