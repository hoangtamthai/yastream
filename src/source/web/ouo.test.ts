import { describe, expect, it, vi } from "vitest";

vi.mock("../../db/query/ouo.js", () => ({
  getOuo: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../utils/browser/flaresolverr.js", () => ({
  sendFlareSolverr: vi.fn(),
}));

const { getOuo } = await import("../../db/query/ouo.js");
const { sendFlareSolverr } = await import(
  "../../utils/browser/flaresolverr.js"
);
const { getOuoFinalUrl, getOuoId } = await import("./ouo.js");

describe("Ouo Linkshortener", () => {
  it("extracts ouo id from valid URLs and trailing slashes", () => {
    expect(getOuoId("https://ouo.io/QxXGPH")).toBe("QxXGPH");
    expect(getOuoId("https://ouo.press/QxXGPH/")).toBe("QxXGPH");
  });

  it("returns cached redirectedUrl from DB without calling FlareSolverr", async () => {
    vi.mocked(getOuo).mockResolvedValueOnce({
      id: "QxXGPH",
      originalUrl: "https://ouo.io/QxXGPH",
      redirectedUrl: "https://viewcrate.cc/c/abc123",
      password: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const finalUrl = await getOuoFinalUrl("https://ouo.io/QxXGPH", "ouo");
    expect(finalUrl).toBe("https://viewcrate.cc/c/abc123");
    expect(sendFlareSolverr).not.toHaveBeenCalled();
  });

  it("follows form submission via FlareSolverr until leaving ouo host", async () => {
    vi.mocked(sendFlareSolverr)
      .mockResolvedValueOnce({
        status: "ok",
        message: "ok",
        solution: {
          url: "https://ouo.io/QxXGPH",
          status: 200,
          cookies: [],
          userAgent: "ua",
          response: `<form id="form-captcha" method="POST" action="https://ouo.io/go/QxXGPH">
            <input name="_token" value="tok123" />
            <input name="x-token" value="" />
            <input name="v-token" value="vtok456" />
          </form>`,
        },
      })
      .mockResolvedValueOnce({
        status: "ok",
        message: "ok",
        solution: {
          url: "https://viewcrate.cc/c/final123",
          status: 200,
          cookies: [],
          userAgent: "ua",
          response: "<html>done</html>",
        },
      });

    const finalUrl = await getOuoFinalUrl("https://ouo.io/QxXGPH", "ouo");
    expect(finalUrl).toBe("https://viewcrate.cc/c/final123");
    expect(sendFlareSolverr).toHaveBeenCalledTimes(2);
  });
});
