import { describe, expect, it } from "vitest";
import { buildExcludedSet, dedupeByKey, extractCount } from "./query/helpers.js";
import { content } from "./schema/content.js";

describe("DB query helpers", () => {
  it("deduplicates rows by key keeping the last entry", () => {
    const rows = [
      { id: "1", value: "first" },
      { id: "2", value: "second" },
      { id: "1", value: "updated" },
    ];
    expect(dedupeByKey(rows, (r) => r.id)).toEqual([
      { id: "1", value: "updated" },
      { id: "2", value: "second" },
    ]);
  });

  it("extracts numeric count safely from query rows", () => {
    expect(extractCount([{ count: 42 }])).toBe(42);
    expect(extractCount([])).toBe(0);
    expect(extractCount(undefined)).toBe(0);
  });

  it("builds excluded column SQL map for upsert conflicts", () => {
    const excluded = buildExcludedSet({
      title: content.title,
      year: content.year,
    });
    expect(Object.keys(excluded)).toEqual(["title", "year"]);
  });
});
