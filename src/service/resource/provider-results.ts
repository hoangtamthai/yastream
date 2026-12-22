import type { Provider } from "../../source/provider.js";
import { metrics } from "../../utils/analytic/prometheus.js";
import { cache, cacheEvent, TTL_MS } from "../../utils/cache.js";
import { createSingleflight } from "../../utils/concurrency.js";
import { ENV } from "../../utils/env.js";
import { handleError, providerFailure } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import {
  currentOperation,
  Operation,
  withOperation,
} from "../../utils/operation.js";

type Resource = "stream" | "subtitles" | "meta" | "catalog" | "resolve";
type Breaker = { failures: number; until: number; trial: boolean };
const breakers = new Map<string, Breaker>();
const logger = new Logger("PROVIDERS");
const providerOnce = createSingleflight((key) => cacheEvent(key, "shared"));
const resourceOnce = createSingleflight((key) => cacheEvent(key, "shared"));

export class RequestTiming {
  readonly start = performance.now();
  state: "hit" | "miss" | "shared" | "stale" = "miss";
  firstAt?: number;
  result: "complete" | "partial" | "empty" | "pending" | "failed" = "empty";
  providerCount = 0;

  observe(resource: string) {
    const end = performance.now();
    const labels = { cache: this.state };
    metrics.resource?.observe(
      { ...labels, resource },
      (end - this.start) / 1000,
    );
    if (resource !== "stream") return;
    metrics.streams?.inc({ result: this.result });
    metrics.sourceCount?.observe(labels, this.providerCount);
    if (this.firstAt !== undefined) {
      const first = Math.max(this.firstAt, this.start);
      metrics.firstStream?.observe(labels, (first - this.start) / 1000);
      metrics.streamWait?.observe(labels, (end - first) / 1000);
    }
  }
}

export function sharedResource<T>(
  key: string,
  timing: RequestTiming,
  load: () => Promise<T>,
) {
  return resourceOnce(key, load, () => {
    timing.state = "shared";
  });
}

export function providerAvailable(provider: Provider, resource: Resource) {
  const state = breakers.get(`${resource}:${provider}`);
  return !ENV.PROVIDER_CIRCUIT_BREAKER || !state?.until;
}

function acquire(key: string) {
  if (!ENV.PROVIDER_CIRCUIT_BREAKER) return true;
  const state = breakers.get(key);
  if (!state?.until) return true;
  if (state.trial || state.until > Date.now()) return false;
  state.trial = true;
  return true;
}

function settle(key: string, operation: Operation, successful: boolean) {
  if (!ENV.PROVIDER_CIRCUIT_BREAKER) return;
  if (successful || (!operation.failure && !operation.incomplete)) {
    breakers.delete(key);
    return;
  }
  const state = breakers.get(key) ?? { failures: 0, until: 0, trial: false };
  state.trial = false;
  if (operation.failure !== "failed" && operation.failure !== "timeout") return;
  if (++state.failures >= 5) state.until = Date.now() + 30_000;
  breakers.set(key, state);
}

// The timer belongs to shared provider work. One subscriber cannot cancel
// another, and a successful sibling never aborts this operation.
export async function callProvider<T>(
  resource: Resource,
  provider: Provider,
  load: () => Promise<T>,
  usable: (value: T) => boolean,
): Promise<{ value?: T; operation: Operation }> {
  const key = `${resource}:${provider}`;
  const operation: Operation = {
    background: currentOperation()?.background ?? false,
  };
  const started = performance.now();
  if (!acquire(key)) {
    metrics.provider?.observe({ resource, provider, outcome: "open" }, 0);
    return { operation: { failure: "unavailable" } };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let successful = false;
  let pending = false;
  try {
    let timeout: Promise<never> | undefined;
    if (ENV.PROVIDER_TIMEOUT_MS > 0) {
      const controller = new AbortController();
      operation.signal = controller.signal;
      operation.deadline = started + ENV.PROVIDER_TIMEOUT_MS;
      timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          operation.failure = "timeout";
          controller.abort();
          reject(controller.signal.reason);
        }, ENV.PROVIDER_TIMEOUT_MS);
      });
    }
    const task = withOperation(operation, load);
    const value = await (timeout ? Promise.race([task, timeout]) : task);
    pending =
      resource === "stream" &&
      Array.isArray(value) &&
      value.some((item) => item?.externalUrl && !item.url);
    successful =
      !operation.failure && (usable(value) || Boolean(operation.noMatch));
    return { value, operation };
  } catch (error) {
    operation.failure ??= providerFailure(error);
    if (operation.failure !== "timeout")
      handleError(error, logger, `${provider} ${resource} failed`);
    return { operation };
  } finally {
    clearTimeout(timer);
    settle(key, operation, successful);
    const outcome =
      operation.failure ??
      (pending ? "pending" : undefined) ??
      (operation.noMatch
        ? "no_match"
        : operation.incomplete
          ? "partial"
          : successful
            ? "ok"
            : "empty");
    metrics.provider?.observe(
      { resource, provider, outcome },
      (performance.now() - started) / 1000,
    );
  }
}

// A signed URL with an explicit epoch must never extend the lifetime of a
// provider result, an aggregate or a downstream HTTP response.
export function urlExpiry(url: string) {
  if (!url?.includes("?")) return Infinity;
  try {
    const params = new URL(url).searchParams;
    const raw =
      params.get("expires") ?? params.get("Expires") ?? params.get("exp");
    if (raw && /^\d{10}(?:\d{3})?$/.test(raw)) {
      return Number(raw) * (raw.length === 10 ? 1000 : 1);
    }
  } catch {
    // Relative and opaque links have no known expiry.
  }
  return Infinity;
}

type Link = { url?: string | undefined };
type SourceResult<T> = { items: T[]; expiresAt: number; failed: boolean };
type Aggregate<T> = {
  items: T[];
  providerCount: number;
  expiresAt: number;
  firstAt?: number;
  failed: boolean;
};

async function resolveSource<T extends Link>(
  resource: "stream" | "subtitles",
  name: Provider,
  scope: string,
  load: () => Promise<T[]>,
): Promise<SourceResult<T>> {
  const key = `provider:${resource}:${name}:${scope}`;
  const read = () => cache.get<SourceResult<T>>(key);
  return (
    read() ??
    providerOnce(key, async () => {
      const hit = read();
      if (hit) return hit;
      const { value, operation } = await callProvider(
        resource,
        name,
        load,
        (items) => items.some((item) => item.url),
      );
      const now = Date.now();
      const items = (value ?? []).filter(
        (item) => !item.url || urlExpiry(item.url) > now,
      );
      const failed = Boolean(
        operation.failure ||
        operation.incomplete ||
        value?.length !== items.length,
      );
      let expiresAt = 0;
      if (!failed && items.length && items.every((item) => item.url)) {
        expiresAt = Math.min(
          Date.now() + TTL_MS.stream,
          operation.expiresAt ?? Infinity,
          ...items.map((item) => urlExpiry(item.url!)),
        );
      } else if (!failed && !items.length && operation.noMatch) {
        expiresAt = Date.now() + 30_000;
      }
      const result = { items, expiresAt, failed };
      if (expiresAt > Date.now())
        cache.set(key, result, expiresAt - Date.now());
      return result;
    })
  );
}

export async function collectSources<T extends Link, C extends object>(
  resource: "stream" | "subtitles",
  scope: string,
  providers: Provider[],
  timing: RequestTiming,
  resolveContent: () => Promise<C | null>,
  load: (provider: Provider, content: C) => Promise<T[]>,
): Promise<{ items: T[]; cacheMaxAge?: number }> {
  const key = `${resource === "stream" ? "streams" : "subtitles"}:${scope}:${providers.join(",")}`;
  function read() {
    const hit = cache.get<Aggregate<T>>(key);
    if (!hit) return;
    timing.state = "hit";
    return { ...hit, firstAt: performance.now() };
  }
  const result =
    read() ??
    (await sharedResource<Aggregate<T>>(key, timing, async () => {
      const cached = read();
      if (cached) return cached;
      const content = await resolveContent();
      if (!content)
        return { items: [], providerCount: 0, expiresAt: 0, failed: true };
      const aggregate: Aggregate<T> = {
        items: [],
        providerCount: 0,
        expiresAt: Infinity,
        failed: false,
      };
      const results = await Promise.allSettled(
        providers.map(async (name) => {
          const source = await resolveSource(resource, name, scope, () =>
            load(name, content),
          );
          if (source.items.some((item) => item.url)) {
            aggregate.firstAt ??= performance.now();
            aggregate.providerCount++;
          }
          return source;
        }),
      );
      // Preserve provider order and wait for every selected source, including
      // providers which finish after the first usable URL.
      for (const result of results) {
        if (result.status === "rejected") {
          aggregate.failed = true;
          aggregate.expiresAt = 0;
          continue;
        }
        // A very slow sibling can outlive an earlier signed URL.
        const active = result.value.items.filter(
          (item) => !item.url || urlExpiry(item.url) > Date.now(),
        );
        if (active.length !== result.value.items.length) {
          aggregate.failed = true;
          aggregate.expiresAt = 0;
          if (!active.some((item) => item.url)) aggregate.providerCount--;
        }
        aggregate.items.push(...active);
        aggregate.failed ||= result.value.failed;
        aggregate.expiresAt = Math.min(
          aggregate.expiresAt,
          result.value.expiresAt,
        );
      }
      if (
        aggregate.providerCount === providers.length &&
        aggregate.expiresAt > Date.now()
      ) {
        cache.set(key, aggregate, aggregate.expiresAt - Date.now());
      } else {
        aggregate.expiresAt = 0;
      }
      return aggregate;
    }));
  const { items, providerCount, expiresAt, firstAt, failed } = result;
  if (firstAt !== undefined) timing.firstAt = firstAt;
  timing.providerCount = providerCount;
  timing.result = providerCount
    ? providerCount === providers.length &&
      !failed &&
      items.every((item) => item.url)
      ? "complete"
      : "partial"
    : items.length
      ? "pending"
      : failed
        ? "failed"
        : "empty";
  const remaining = Math.floor((expiresAt - Date.now()) / 1000);
  return remaining > 0 ? { items, cacheMaxAge: remaining } : { items };
}
