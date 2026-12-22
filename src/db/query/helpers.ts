import { AnyColumn, SQL, sql } from "drizzle-orm";
import { handleError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";

export const dbLogger = new Logger("DB");

// A failed cache read should let the provider resolve the request normally.
// Keep writes and durable job queries on their existing error paths.
export function onCacheReadError(error: unknown) {
  handleError(error, dbLogger, "Database cache read failed");
  return null;
}

export function buildExcludedSet<T extends Record<string, AnyColumn>>(
  columns: T,
): { [K in keyof T]: SQL } {
  const result = {} as { [K in keyof T]: SQL };
  for (const [key, col] of Object.entries(columns)) {
    result[key as keyof T] = sql`excluded.${sql.identifier(col.name)}`;
  }
  return result;
}

export function buildCoalesceExcludedSet<T extends Record<string, AnyColumn>>(
  columns: T,
): { [K in keyof T]: SQL } {
  const result = {} as { [K in keyof T]: SQL };
  for (const [key, col] of Object.entries(columns)) {
    result[key as keyof T] =
      sql`COALESCE(excluded.${sql.identifier(col.name)}, ${col})`;
  }
  return result;
}

export function dedupeByKey<T>(rows: T[], keyFn: (row: T) => string): T[] {
  const map = new Map<string, T>();
  for (const row of rows) {
    map.set(keyFn(row), row);
  }
  return Array.from(map.values());
}

export function chunkArray<T>(items: T[], size = 500): T[][] {
  if (items.length <= size) return items.length > 0 ? [items] : [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function extractCount(rows: { count: number }[] | undefined): number {
  return Number(rows?.[0]?.count ?? 0);
}
