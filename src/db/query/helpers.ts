import { AnyColumn, SQL, sql } from "drizzle-orm";
import { Logger } from "../../utils/logger.js";

export const dbLogger = new Logger("DB");

export function buildExcludedSet<T extends Record<string, AnyColumn>>(
  columns: T,
): { [K in keyof T]: SQL } {
  const result = {} as { [K in keyof T]: SQL };
  for (const [key, col] of Object.entries(columns)) {
    result[key as keyof T] = sql.raw(`excluded."${col.name}"`);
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

export function extractCount(
  rows: { count: number }[] | undefined,
): number {
  return Number(rows?.[0]?.count ?? 0);
}
