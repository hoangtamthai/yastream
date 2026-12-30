import { describe, expect, it, vi } from "vitest";
import { cloneDefaultConfig } from "../../lib/manifest.js";

vi.mock("../../utils/browser/puppeteer.js", () => ({
  postRedirectedUrlCDP: vi.fn(),
}));

const { postRedirectedUrlCDP } = await import(
  "../../utils/browser/puppeteer.js"
);
const { getSendDownloadUrl } = await import("./send.js");

describe("Send Hoster", () => {
  it("submits download2 form via CDP and wraps with MediaFlowProxy when configured", async () => {
    vi.mocked(postRedirectedUrlCDP).mockResolvedValueOnce(
      "https://cdn.send.now/video.mkv",
    );

    const config = cloneDefaultConfig();
    config.mfpUrl = "https://mfp.example.com";
    config.mfpPass = "secret";

    const url = await getSendDownloadUrl(
      "https://send.now/y52ejnt1f6bb",
      config,
    );

    expect(postRedirectedUrlCDP).toHaveBeenCalledWith(
      "https://send.cm/",
      "op=download2&id=y52ejnt1f6bb&rand=&referer=&download_a=CONTINUE",
    );
    expect(url).toContain("https://mfp.example.com");
    expect(url).toContain(encodeURIComponent("https://cdn.send.now/video.mkv"));
  });

  it("returns empty string when CDP does not yield a redirected URL", async () => {
    vi.mocked(postRedirectedUrlCDP).mockResolvedValueOnce("");
    const url = await getSendDownloadUrl(
      "https://send.now/y52ejnt1f6bb",
      cloneDefaultConfig(),
    );
    expect(url).toBe("");
  });
});
