import { describe, expect, it, vi } from "vitest";
import { DECRYPTIT_ORIGIN } from "../../utils/constant.js";

vi.mock("../../utils/axios.js", () => ({
  axiosPost: vi.fn(),
}));

const { axiosPost } = await import("../../utils/axios.js");
const { getUrlsFromDecryptit } = await import("./decryptit.js");

describe("Decryptit", () => {
  it("posts DLC payload and returns decrypted links", async () => {
    vi.mocked(axiosPost).mockResolvedValueOnce({
      success: {
        links: [
          "https://pixeldrain.com/u/abc123",
          "https://gofile.io/d/xyz789",
        ],
      },
    });

    const urls = await getUrlsFromDecryptit("BASE64_DLC_CONTENT");

    expect(axiosPost).toHaveBeenCalledWith(
      `${DECRYPTIT_ORIGIN}/decrypt/paste`,
      "content=BASE64_DLC_CONTENT",
    );
    expect(urls).toEqual([
      "https://pixeldrain.com/u/abc123",
      "https://gofile.io/d/xyz789",
    ]);
  });

  it("throws DecryptitError when response contains no links", async () => {
    vi.mocked(axiosPost).mockResolvedValueOnce({});
    await expect(getUrlsFromDecryptit("EMPTY")).rejects.toThrow(
      "No response links",
    );
  });
});
