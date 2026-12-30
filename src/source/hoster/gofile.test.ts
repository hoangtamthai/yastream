import { describe, expect, it, vi } from "vitest";
import { GOFILE_API_ORIGIN } from "../../utils/constant.js";

vi.mock("../../utils/axios.js", () => ({
  axiosGet: vi.fn(),
}));

const { axiosGet } = await import("../../utils/axios.js");
const { getGofileContent } = await import("./gofile.js");

describe("Gofile Hoster", () => {
  it("requests gofile content metadata from the API origin", async () => {
    const mockResponse = { status: "ok", data: { id: "3DgzuG" } };
    vi.mocked(axiosGet).mockResolvedValueOnce(mockResponse);

    const data = await getGofileContent("3DgzuG");

    expect(axiosGet).toHaveBeenCalledWith(
      `${GOFILE_API_ORIGIN}/contents/3DgzuG?page=1&pageSize=10&sortField=name&sortDirection=1`,
    );
    expect(data).toEqual(mockResponse);
  });
});
