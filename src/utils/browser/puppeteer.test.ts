import { describe, expect, it } from "vitest";
import { getRedirectedUrlCDP, postRedirectedUrlCDP } from "./puppeteer.js";

describe("Puppeteer helpers", () => {
  it("exports CDP redirect helpers", () => {
    expect(typeof getRedirectedUrlCDP).toBe("function");
    expect(typeof postRedirectedUrlCDP).toBe("function");
  });
});
