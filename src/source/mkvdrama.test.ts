import { describe, expect, it, vi } from "vitest";
import { MkvdramaScraper } from "./mkvdrama.js";
import { Provider } from "./provider.js";

vi.mock("../utils/axios.js", () => ({
  axiosGet: vi.fn(),
}));
vi.mock("../utils/browser/flaresolverr.js", () => ({
  getFlareSolverr: vi.fn(),
}));

const { axiosGet } = await import("../utils/axios.js");
const { getFlareSolverr } = await import("../utils/browser/flaresolverr.js");
const { cloneDefaultConfig } = await import("../lib/manifest.js");

describe("MkvdramaScraper", () => {
  it("parses catalog items from HTML listings", async () => {
    vi.mocked(axiosGet).mockResolvedValueOnce(`
      <article class="bs">
        <a class="tip" title="Perfect Crown (2026)" href="/781538-perfect-crown/">
          <img src="https://img.example/crown.jpg" />
          <span class="country">South Korea</span>
          <span class="typez">Drama</span>
        </a>
      </article>
    `);

    const scraper = new MkvdramaScraper(Provider.MKVDRAMA);
    const items = await scraper.getCatalog(
      {
        id: "mkvdrama.series.Korean",
        type: "series",
        extra: {},
        config: {},
      },
      cloneDefaultConfig(),
    );

    expect(items).toEqual([
      {
        id: "mkvdrama:781538-perfect-crown",
        type: "series",
        name: "Perfect Crown (2026)",
        poster: "https://img.example/crown.jpg",
      },
    ]);
  });

  it("parses detail and episodes from FlareSolverr HTML", async () => {
    vi.mocked(getFlareSolverr).mockResolvedValueOnce({
      status: "ok",
      message: "ok",
      solution: {
        url: "https://mkvdrama.net/781538-perfect-crown",
        status: 200,
        cookies: [],
        userAgent: "test-agent",
        response: `
          <html>
            <head>
              <title>Perfect Crown at mkvdrama</title>
              <meta property="og:image" content="https://img.example/crown.jpg" />
            </head>
            <body>
              <h1>Perfect Crown</h1>
              <time>2026-04-01</time>
              <div class="entry-content"><p>A drama about a crown.</p></div>
              <div class="soraddlx">
                <h3>Episode 1 - 2</h3>
                <div class="soraurlx">
                  <strong>1080p</strong>
                  <a href="/redirect/ep1-2">Link 1</a>
                </div>
              </div>
            </body>
          </html>
        `,
      },
    });

    const scraper = new MkvdramaScraper(Provider.MKVDRAMA);
    const meta = await scraper.getMeta(
      {
        id: "781538-perfect-crown",
        mkvdramaId: "781538-perfect-crown",
        title: "Perfect Crown",
        type: "series",
        year: 2026,
      },
      "series",
    );

    expect(meta).not.toBeNull();
    expect(meta?.name).toBe("Perfect Crown");
    expect(meta?.videos).toHaveLength(2);
    expect(meta?.videos?.[0]?.id).toBe("mkvdrama:781538-perfect-crown:1:1");
  });
});
