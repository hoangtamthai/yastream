import { createCipheriv } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cloneDefaultConfig,
  encodeConfig,
  UserConfig,
} from "../src/lib/manifest.js";
import { Provider } from "../src/source/provider.js";
import { cache } from "../src/utils/cache.js";
import { enrichment, writes } from "../src/service/background/queue.js";
import { tvdb } from "../src/source/tvdb.js";

// ── Network boundary mocks (providers, addon handlers, and Hono router are REAL) ──
const {
  mockAxiosGet,
  mockAxiosPost,
  mockAxiosHead,
  mockGetFlareSolverr,
  mockVidboltGet,
  mockRawAxiosGet,
  mockRawAxiosHead,
  mockRawAxiosPost,
} = vi.hoisted(() => ({
  mockAxiosGet: vi.fn(),
  mockAxiosPost: vi.fn(),
  mockAxiosHead: vi.fn(),
  mockGetFlareSolverr: vi.fn(),
  mockVidboltGet: vi.fn(),
  mockRawAxiosGet: vi.fn(),
  mockRawAxiosHead: vi.fn(),
  mockRawAxiosPost: vi.fn(),
}));

vi.mock("axios", async (importOriginal) => {
  const actual = await importOriginal<typeof import("axios")>();
  const create = vi.fn((...args: Parameters<typeof actual.default.create>) => {
    const instance = actual.default.create(...args);
    instance.get = mockVidboltGet as typeof instance.get;
    return instance;
  });
  return {
    ...actual,
    default: {
      ...actual.default,
      create,
      get: mockRawAxiosGet,
      head: mockRawAxiosHead,
      post: mockRawAxiosPost,
    },
  };
});

vi.mock("../src/utils/axios.js", () => ({
  axiosGet: mockAxiosGet,
  axiosPost: mockAxiosPost,
  axiosHead: mockAxiosHead,
  selectKisskhUrl: () => "https://kisskh.co",
}));

vi.mock("../src/utils/browser/flaresolverr.js", () => ({
  getFlareSolverr: mockGetFlareSolverr,
  postFlareSolverr: vi.fn(),
  sendFlareSolverr: vi.fn(),
}));

const { default: stremio } = await import("../src/api/router/stremio.js");
const { stopCronJob } = await import("../src/service/job/job.js");

// ── Realistic upstream fixture router ─────────────────────────────────────────
const KISSKH_INDEX_HTML = `<html><head><script src="common.12345.js"></script></head></html>`;
const KISSKH_COMMON_JS = `function _0x54b991(id) { return "mock-kkey-" + id; }`;

const TMDB_SQUID_GAME = {
  id: 93405,
  name: "Squid Game",
  original_name: "오징어 게임",
  overview: "Hundreds of cash-strapped players compete in children's games.",
  first_air_date: "2021-09-17",
  poster_path: "/squid-poster.jpg",
  backdrop_path: "/squid-backdrop.jpg",
  external_ids: { imdb_id: "tt10919420", tvdb_id: 383275 },
  images: {
    logos: [{ iso_639_1: "en", file_path: "/squid-logo.png" }],
    backdrops: [{ iso_639_1: "en", file_path: "/squid-backdrop.jpg" }],
  },
};

const TMDB_PREVIEW = {
  id: 93405,
  name: "Squid Game",
  original_name: "오징어 게임",
  original_language: "ko",
  origin_country: ["KR"],
  overview: TMDB_SQUID_GAME.overview,
  first_air_date: "2021-09-17",
  poster_path: "/squid-poster.jpg",
  backdrop_path: "/squid-backdrop.jpg",
};

const ANIKOTO_HASH_A = "71a3cb155f8dc89bf3d0365288219936";
const ANIKOTO_HASH_B = "86fef3660e9f19a15eb6948b7dad8499";
const ANIKOTO_MASTER_URL = `https://fetch1.nexabloom.top/anime/${ANIKOTO_HASH_A}/${ANIKOTO_HASH_B}/master.m3u8`;
const ANIKOTO_VARIANT_URL = `https://fetch1.nexabloom.top/anime/${ANIKOTO_HASH_A}/${ANIKOTO_HASH_B}/index-f1-v1-a1.m3u8`;
const ANIKOTO_SUB_URL = `https://ow13u.mysubsplay.com/anime/${ANIKOTO_HASH_A}/${ANIKOTO_HASH_B}/subtitles/eng-2.vtt`;
const ANIKOTO_VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nBelieve it!\n";

function encryptMockMegaPlay(plaintext: string): string {
  const key = Buffer.alloc(32);
  key.write("i?LMTAx0Q6,:}50U");
  const iv = Buffer.from("W0;27ToaUpl_P%'c");
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]).toString("base64url");
}

let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

function setupUpstreamFixtures() {
  mockAxiosHead.mockResolvedValue(true);

  mockRawAxiosGet.mockImplementation(async (url: string) => {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".m3u8")) {
      return {
        status: 200,
        data: Buffer.from("#EXTM3U\n#EXTINF:5,\nseg-1.ts\n"),
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      };
    }
    if (pathname.endsWith(".mpd")) {
      return {
        status: 200,
        data: Buffer.from('<?xml version="1.0"?><MPD></MPD>'),
        headers: { "content-type": "application/dash+xml" },
      };
    }
    if (pathname.endsWith(".mp4")) {
      return {
        status: 206,
        data: Buffer.alloc(64),
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-63/90000",
        },
      };
    }
    throw new Error(`Unexpected raw axios.get: ${url}`);
  });

  mockRawAxiosHead.mockResolvedValue({
    status: 200,
    headers: { "content-type": "video/mp4", "content-length": "90000" },
  });

  mockRawAxiosPost.mockImplementation(async (url: string) => {
    if (url.includes("api4.thetvdb.com/v4/login")) {
      return { data: { data: { token: "mock-tvdb-token" } } };
    }
    throw new Error(`Unexpected axios.post: ${url}`);
  });

  mockVidboltGet.mockImplementation(async (url: string) => {
    if (url.includes("vidbolt.pro/embed/")) {
      return {
        data: `<html><script>window.__vbTok="mock-vb-token";</script></html>`,
        headers: { "set-cookie": ["vb_sess=abc123; Path=/; HttpOnly"] },
      };
    }
    if (url.includes("vidbolt.pro/api/resolve")) {
      return {
        data: {
          stream: {
            server: "vidbolt",
            sources: [
              {
                url: "https://proxy.vidbolt.xyz/m/mock-stream.m3u8",
                quality: "1080p",
                language: "en",
              },
            ],
          },
        },
        headers: {},
      };
    }
    throw new Error(`Unexpected vidboltClient.get: ${url}`);
  });

  mockGetFlareSolverr.mockImplementation(async (url: string) => {
    if (url.includes("mkvdrama.net/781538-perfect-crown")) {
      return {
        status: "ok",
        message: "ok",
        solution: {
          url,
          status: 200,
          headers: {},
          cookies: [],
          userAgent: "mock-ua",
          response: `
            <html>
              <head>
                <title>Perfect Crown at mkvdrama</title>
                <meta property="og:image" content="https://img.example/perfect-crown.jpg" />
              </head>
              <body>
                <h1>Perfect Crown</h1>
                <time>2026-04-01</time>
                <div class="entry-content"><p>A royal drama.</p></div>
                <div class="soraddlx">
                  <h3>Episode 1 - 2</h3>
                  <div class="soraurlx">
                    <strong>1080p</strong>
                    <a href="/go/crown-1080p">Link 1</a>
                  </div>
                </div>
              </body>
            </html>
          `,
        },
      };
    }
    return null;
  });

  mockAxiosGet.mockImplementation(async (url: string) => {
    // ── TMDB ──
    if (
      url.includes("api.tmdb.org/3/find/tt10919420") ||
      url.includes("api.tmdb.org/3/find/383275")
    ) {
      return { movie_results: [], tv_results: [TMDB_PREVIEW] };
    }
    if (url.includes("api.tmdb.org/3/find/9999"))
      return { tv_results: [], tv_episode_results: [TMDB_PREVIEW] };
    if (url.includes("api.tmdb.org/3/tv/93405/external_ids")) {
      return { id: 93405, ...TMDB_SQUID_GAME.external_ids };
    }
    if (url.includes("api.tmdb.org/3/tv/93405")) {
      return url.includes("append_to_response")
        ? TMDB_SQUID_GAME
        : TMDB_PREVIEW;
    }
    if (url.includes("api.tmdb.org/3/search/tv")) {
      return { results: [TMDB_PREVIEW] };
    }

    // ── TVDB ──
    if (url.includes("api4.thetvdb.com/v4/series/383275/translations/eng")) {
      return {
        data: {
          id: 383275,
          name: "Squid Game",
          year: "2021",
          lang: "eng",
          alias: [],
          overview: TMDB_SQUID_GAME.overview,
        },
      };
    }
    if (url.includes("api4.thetvdb.com/v4/series/383275")) {
      return {
        data: {
          id: 383275,
          name: "Squid Game",
          aliases: [{ language: "eng", name: "Squid Game" }],
          firstAired: "2021-09-17",
          image: "https://artworks.thetvdb.com/squid.jpg",
          year: "2021",
          overview: TMDB_SQUID_GAME.overview,
        },
      };
    }

    // ── KissKH ──
    if (url.includes("kisskh.co/index.html")) return KISSKH_INDEX_HTML;
    if (url.includes("kisskh.co/common.12345.js")) return KISSKH_COMMON_JS;
    if (url.includes("kisskh.co/api/DramaList/List")) {
      return {
        data: [
          {
            id: 9001,
            title: "Squid Game",
            thumbnail: "https://kisskh.co/img/9001.jpg",
            episodesCount: 9,
          },
        ],
      };
    }
    if (url.includes("kisskh.co/api/DramaList/Search")) {
      return [
        {
          id: 9001,
          title: "Squid Game",
          thumbnail: "https://kisskh.co/img/9001.jpg",
          episodesCount: 9,
        },
      ];
    }
    if (url.includes("kisskh.co/api/DramaList/Drama/9001")) {
      return {
        id: 9001,
        title: "Squid Game",
        description: "Cash-strapped players compete.",
        releaseDate: "2021-09-17T00:00:00",
        thumbnail: "https://kisskh.co/img/9001.jpg",
        type: "TVSeries",
        country: "South Korea",
        status: "Completed",
        episodesCount: 2,
        episodes: [
          { id: 90012, number: 2, sub: 1 },
          { id: 90011, number: 1, sub: 1 },
        ],
      };
    }
    if (url.includes("kisskh.co/api/DramaList/Episode/90011.png")) {
      return {
        Video: "https://cdn.kisskh.example/squid-ep1.m3u8",
        ThirdParty: "",
        Type: 0,
      };
    }
    if (url.includes("kisskh.co/api/Sub/90011")) {
      return [
        {
          src: "https://sub.kisskh.example/90011-en.srt",
          label: "English",
          land: "en",
          default: true,
        },
        {
          src: "https://sub.kisskh.example/90011-vi.txt",
          label: "Vietnamese",
          land: "vi",
          default: false,
        },
      ];
    }
    if (url.includes("sub.kisskh.example/90011-vi.txt")) {
      return "1\n00:00:01,000 --> 00:00:03,000\nHello\n";
    }

    // ── OneTouchTV ──
    if (url.includes("api3.devcorp.me/vod/home")) {
      return {
        result: {
          recents: [
            {
              id: "101-squid-game-2021",
              title: "Squid Game (2021)",
              image: "https://img.devcorp.example/101.jpg",
              year: "2021",
              country: "korean",
              type: "TV Series",
            },
          ],
        },
      };
    }
    if (url.includes("api3.devcorp.me/vod/top")) {
      return {
        result: {
          day: [
            {
              id: "101-squid-game-2021",
              title: "Squid Game (2021)",
              image: "https://img.devcorp.example/101.jpg",
              year: "2021",
              country: "South Korea",
              type: "TV Series",
            },
          ],
        },
      };
    }
    if (url.includes("api3.devcorp.me/vod/search")) {
      return {
        result: [
          {
            id: "101-squid-game-2021",
            title: "Squid Game (2021)",
            image: "https://img.devcorp.example/101.jpg",
            year: "2021",
            country: "South Korea",
            type: "TV Series",
          },
        ],
      };
    }
    if (url.includes("api3.devcorp.me/vod/101-squid-game-2021/episode/")) {
      return {
        result: {
          sources: [
            {
              url: "https://cdn.onetouchtv.example/ep1/master.mpd",
              type: "dash",
              headers: {
                "user-agent": "Dalvik/2.1.0",
                connection: "keep-alive",
                referer: "https://cdn.onetouchtv.example/",
              },
            },
          ],
          track: [
            {
              file: "https://sub.onetouchtv.example/en.vtt",
              name: "English",
            },
          ],
        },
      };
    }
    if (url.includes("api3.devcorp.me/vod/101-squid-game-2021")) {
      return {
        result: {
          id: "101-squid-game-2021",
          title: "Squid Game (2021)",
          description: "Survival drama.",
          image: "https://img.devcorp.example/101.jpg",
          year: "2021",
          country: "South Korea",
          genres: ["Thriller"],
          episodes: [
            {
              id: "ep1",
              identifier: "101-squid-game-2021",
              episode: "1",
              playId: "1",
              createdAt: "2021-09-17T00:00:00Z",
            },
            {
              id: "ep2",
              identifier: "101-squid-game-2021",
              episode: "2",
              playId: "2",
              createdAt: "2021-09-18T00:00:00Z",
            },
          ],
        },
      };
    }

    // ── AsianTV ──
    if (url.includes("asiantv1.lol/api/movies/555")) {
      return {
        movie: {
          id: "555",
          title: "Squid Game",
          englishTitle: "Squid Game",
          year: 2021,
          type: "series",
          poster: "/posters/555.jpg",
          backdrop: "/backdrops/555.jpg",
          description: "Korean survival thriller.",
          categories: ["Thriller", "Drama"],
          episodes: [
            { id: 55502, name: "02" },
            { id: 55501, name: "01" },
          ],
        },
      };
    }
    if (url.includes("asiantv1.lol/api/movies")) {
      return {
        movies: [
          {
            id: "555",
            title: "Squid Game",
            englishTitle: "Squid Game",
            year: 2021,
            type: "series",
            poster: "/posters/555.jpg",
            backdrop: "/backdrops/555.jpg",
          },
        ],
      };
    }
    if (url.includes("asiantv1.lol/api/episodes/55501")) {
      return {
        episode: {
          id: 55501,
          servers: [{ eId: 88001, langName: "English Sub" }],
        },
      };
    }
    if (url.includes("asiantv1.lol/api/ep/88001")) {
      return [
        {
          name: "Embed (not playable)",
          videourl: "https://embed.example/drive/1.html",
          videotype: 1,
        },
        {
          name: "CDN #1",
          videourl: "https://cdn.asiantv.example/squid-ep1.m3u8",
          videotype: 2,
        },
      ];
    }

    // ── Kissbae ──
    if (url.includes("kissbae.com/browse")) {
      return `
        <div class="cards-grid-wrapper">
          <div class="sw-item">
            <div class="v-thumbnail">
              <div><img alt="Squid Game" src="/images/posters/squid-game-93405.webp"/></div>
            </div>
            <div class="info">
              <h4 class="item-title lim-1">
                <a class="kb-card-link" title="Squid Game" href="/movie/squid-game-93405">Squid Game</a>
              </h4>
            </div>
          </div>
        </div>
      `;
    }
    if (url.includes("kissbae.com/api/search")) {
      return {
        results: [
          {
            slug: "squid-game-93405",
            title: "Squid Game",
            posterPath: "/images/posters/squid-game-93405.webp",
            type: "TV_SHOW",
            year: 2021,
          },
        ],
      };
    }
    if (url.includes("kissbae.com/movie/squid-game-93405")) {
      return `
        <html><head>
          <script type="application/ld+json">
            {"@graph":[{"@type":"TVSeries","name":"Squid Game","description":"Survival drama","image":["/images/posters/squid.webp","/images/backdrops/squid.webp"],"datePublished":"2021-09-17","genre":["Thriller"]}]}
          </script>
        </head></html>
      `;
    }
    if (url.includes("kissbae.com/watch/squid-game-93405")) {
      return `
        <html><body>
          <a href="/watch/squid-game-93405" class="item">Ep 1</a>
          <a href="/watch/squid-game-93405?ep=2" class="item">Ep 2</a>
          <iframe src="https://vidbolt.pro/embed/tv/93405/1/1?autoPlay=true"></iframe>
        </body></html>
      `;
    }
    if (url.includes("api.thesubtitledb.org/v1/by-tmdb/tv/93405")) {
      return {
        subtitles: {
          items: [
            {
              id: 777,
              language: "en",
              download_url: "https://api.thesubtitledb.org/get/777",
            },
          ],
        },
      };
    }

    // ── iDrama ──
    if (
      url.includes("idramahd.com/page/") ||
      url.includes("idramahd.com/?s=")
    ) {
      return `
        <article class="hitmag-post">
          <div class="archive-thumb"><img src="https://img.idrama.example/khmer.jpg" /></div>
          <h3 class="entry-title"><a href="https://www.idramahd.com/khmer-drama/">Khmer Drama</a></h3>
        </article>
      `;
    }
    if (url.includes("idramahd.com/khmer-drama")) {
      return `
        <html>
          <head><meta property="og:image" content="https://img.idrama.example/khmer.jpg" /></head>
          <body>
            <h1 class="entry-title">Khmer Drama</h1>
            <div id="player" data-post-id="4857576768249632109"></div>
            <p>Khmer dubbed series.</p>
          </body>
        </html>
      `;
    }
    if (
      url.includes("blogger.com/feeds/") &&
      url.includes("4857576768249632109")
    ) {
      return {
        entry: {
          title: { $t: "Khmer Drama" },
          published: { $t: "2026-01-10T00:00:00Z" },
          media$thumbnail: { url: "https://img.idrama.example/khmer.jpg" },
          content: {
            $t: `Episode 1: https://cdn.idrama.example/2026/0110/ep1.mp4 Episode 2: https://cdn.idrama.example/2026/0111/ep2.mp4`,
          },
        },
      };
    }

    // ── KKPhim ──
    if (url.includes("phimapi.com/tmdb/tv/93405")) {
      return {
        status: true,
        movie: {
          name: "Trò Chơi Con Mực",
          origin_name: "Squid Game",
          slug: "tro-choi-con-muc",
          poster_url: "https://phimimg.com/squid.jpg",
          year: 2021,
        },
        episodes: [
          {
            server_data: [
              {
                name: "Tập 01",
                slug: "tap-01",
                link_m3u8: "https://cdn.kkphim.example/sub/ep1.m3u8",
              },
            ],
          },
          {
            server_data: [
              {
                name: "Tập 01",
                slug: "tap-01",
                link_m3u8: "https://cdn.kkphim.example/dub/ep1.m3u8",
              },
            ],
          },
          {
            server_name: "Additional audio",
            server_data: [
              {
                name: "Tập 01",
                slug: "tap-01",
                link_m3u8: "https://cdn.kkphim.example/alt/ep1.m3u8",
              },
            ],
          },
        ],
      };
    }

    // ── Anikoto ──
    if (
      url.includes("anikototv.bz/filter") ||
      url.includes("anikototv.bz/search")
    ) {
      if (url.includes("Squid")) {
        return `
          <div class="ani items">
            <div class="item">
              <div class="inner">
                <div class="ani poster">
                  <a href="https://anikototv.bz/watch/squid-game-anime/ep-1">
                    <img src="https://cdn.anipixcdn.co/thumbnail/squid.jpg" alt="Squid Game">
                    <div class="meta"><div class="inner"><div class="right">TV</div></div></div>
                  </a>
                </div>
                <div class="info">
                  <div class="b1">
                    <a class="name d-title" href="https://anikototv.bz/watch/squid-game-anime/ep-1" data-jp="Squid Game">Squid Game</a>
                  </div>
                </div>
              </div>
            </div>
            <div class="item">
              <div class="inner">
                <div class="ani poster">
                  <a href="https://anikototv.bz/watch/squid-game-season-2/ep-1">
                    <img src="https://cdn.anipixcdn.co/thumbnail/squid2.jpg" alt="Squid Game Season 2">
                    <div class="meta"><div class="inner"><div class="right">TV</div></div></div>
                  </a>
                </div>
                <div class="info">
                  <div class="b1">
                    <a class="name d-title" href="https://anikototv.bz/watch/squid-game-season-2/ep-1" data-jp="Squid Game 2nd Season">Squid Game Season 2</a>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `;
      }
      return `
        <div class="ani items">
          <div class="item">
            <div class="inner">
              <div class="ani poster">
                <a href="https://anikototv.bz/watch/naruto-eybxz/ep-1">
                  <img src="https://cdn.anipixcdn.co/thumbnail/naruto.jpg" alt="Naruto">
                  <div class="meta"><div class="inner"><div class="right">TV</div></div></div>
                </a>
              </div>
              <div class="info">
                <div class="b1">
                  <a class="name d-title" href="https://anikototv.bz/watch/naruto-eybxz/ep-1" data-jp="Naruto">Naruto</a>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;
    }
    if (url.includes("anikototv.bz/watch/")) {
      const isSquidS2 = url.includes("squid-game-season-2");
      const isSquid = url.includes("squid-game-anime");
      const animeId = isSquidS2 ? "959" : "958";
      const pageTitle = isSquidS2
        ? "Squid Game Season 2"
        : isSquid
          ? "Squid Game"
          : "Naruto";
      return `
        <html>
          <head><meta property="og:image" content="https://cdn.anipixcdn.co/thumbnail/naruto.jpg"></head>
          <body>
            <div data-anime-id="${animeId}"></div>
            <h1 class="title" data-jp="${pageTitle}">${pageTitle}</h1>
            <div class="bmeta"><div class="meta">
              <div>Type: TV</div>
              <div>Premiered: FALL 2002</div>
              <div>Aired: Oct 3, 2002 to Feb 8, 2007</div>
              <div>Episodes: 220</div>
              <div>Genres: Action, Adventure</div>
            </div></div>
            <div class="synopsis"><div class="shorting"><div class="content">A young ninja.</div></div></div>
          </body>
        </html>
      `;
    }
    if (url.includes("anikototv.bz/ajax/episode/list/958")) {
      return {
        result: `<a href="#" data-num="1" data-ids="ep1-ids" data-sub="1" data-dub="1" data-timestamp="1729197616" data-mal="20">1</a>`,
      };
    }
    if (url.includes("anikototv.bz/ajax/episode/list/959")) {
      return {
        result: `<a href="#" data-num="1" data-ids="s2-ep1-ids" data-sub="1" data-dub="0" data-timestamp="1729197616" data-mal="21">1</a>`,
      };
    }
    if (url.includes("anikototv.bz/ajax/server/list?servers=s2-ep1-ids")) {
      return {
        result: `
          <div class="servers">
            <div class="type" data-type="sub">
              <ul><li data-sv-id="e54" data-link-id="s2-sub-link-1">Vidstream-2</li></ul>
            </div>
          </div>
        `,
      };
    }
    if (url.includes("anikototv.bz/ajax/server/list")) {
      return {
        result: `
          <div class="servers">
            <div class="type" data-type="sub">
              <ul><li data-sv-id="e54" data-link-id="sub-link-1">Vidstream-2</li></ul>
            </div>
            <div class="type" data-type="dub">
              <ul><li data-sv-id="e54" data-link-id="dub-link-1">Vidstream-2</li></ul>
            </div>
          </div>
        `,
      };
    }
    if (url.includes("anikototv.bz/ajax/server?get=s2-sub-link-1")) {
      return {
        status: 200,
        result: {
          url: "https://megaplay.buzz/stream/s-2/22352/sub",
        },
      };
    }
    if (url.includes("anikototv.bz/ajax/server?get=sub-link-1")) {
      return {
        status: 200,
        result: {
          url: "https://megaplay.buzz/stream/s-2/12352/sub",
          skip_data: { intro: [0, 0], outro: [1280, 1369] },
        },
      };
    }
    if (url.includes("anikototv.bz/ajax/server?get=dub-link-1")) {
      return {
        status: 200,
        result: {
          url: "https://megaplay.buzz/stream/s-2/12352/dub",
        },
      };
    }

    // ── MKVDrama ──
    if (
      url.includes("mkvdrama.net/titles") ||
      url.includes("mkvdrama.net/search")
    ) {
      return `
        <article class="bs">
          <a class="tip" title="Perfect Crown (2026)" href="/781538-perfect-crown/">
            <img src="https://img.example/perfect-crown.jpg" />
            <span class="country">South Korea</span>
            <span class="typez">Drama</span>
          </a>
        </article>
      `;
    }

    return null;
  });

  fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("megaplay.buzz/stream/s-2/22352/")) {
        return new Response(
          `<html><div id="megaplay-player" data-id="204103"></div><script src="https://megaplay.buzz/lib/newclient.min.js"></script></html>`,
          { status: 200 },
        );
      }
      if (url.includes("megaplay.buzz/stream/s-2/12352/")) {
        return new Response(
          `<html><div id="megaplay-player" data-id="104103"></div><script src="https://megaplay.buzz/lib/newclient.min.js"></script></html>`,
          { status: 200 },
        );
      }
      if (url.includes("megaplay.buzz/lib/newclient.min.js")) {
        return new Response(`const r = "stream/getSources";`, { status: 200 });
      }
      if (url.includes("megaplay.buzz/lib/check_domain.json")) {
        return new Response(
          JSON.stringify({
            fallback: "wlzr8.lootbeforehomework.site",
            failed: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("megaplay.buzz/stream/getSources?id=204103")) {
        return new Response(
          JSON.stringify({
            tracks: [],
            enc: encryptMockMegaPlay(
              JSON.stringify({
                file: `https://fetch1.nexabloom.top/anime/${ANIKOTO_HASH_A}/${ANIKOTO_HASH_B}/s2/master.m3u8`,
              }),
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("megaplay.buzz/stream/getSources")) {
        return new Response(
          JSON.stringify({
            tracks: [
              {
                file: ANIKOTO_SUB_URL,
                label: "English",
                kind: "captions",
                default: true,
              },
            ],
            enc: encryptMockMegaPlay(
              JSON.stringify({ file: ANIKOTO_MASTER_URL }),
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/s2/master.m3u8")) {
        return new Response(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=864463,RESOLUTION=1056x800\nindex-f1-v1-a1.m3u8\n`,
          { status: 200 },
        );
      }
      if (url.endsWith("/s2/index-f1-v1-a1.m3u8")) {
        return new Response(
          `#EXTM3U\n#EXTINF:3.921,\nhttps://nekotube.cc/s2-seg-1.webp\n`,
          { status: 200 },
        );
      }
      if (url === ANIKOTO_MASTER_URL) {
        return new Response(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=864463,RESOLUTION=1056x800\nindex-f1-v1-a1.m3u8\n`,
          { status: 200 },
        );
      }
      if (url === ANIKOTO_VARIANT_URL) {
        return new Response(
          `#EXTM3U\n#EXTINF:3.921,\nhttps://nekotube.cc/seg-1.webp\n`,
          { status: 200 },
        );
      }
      if (url === ANIKOTO_SUB_URL) {
        return new Response(ANIKOTO_VTT, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });
}

let ipCounter = 1;
async function stremioJson<T = any>(path: string, ip?: string) {
  const clientIp = ip ?? `10.99.0.${++ipCounter}`;
  const res = await stremio.request(path, undefined, { remoteIp: clientIp });
  const body = (await res.json()) as T;
  return { status: res.status, headers: res.headers, body };
}

function makeEncodedConfig(overrides: Partial<UserConfig>): string {
  const cfg = cloneDefaultConfig();
  Object.assign(cfg, overrides);
  return encodeConfig(cfg);
}

describe("Stremio Addon E2E — All Providers", () => {
  beforeEach(() => {
    cache.clearAll();
    vi.clearAllMocks();
    setupUpstreamFixtures();
  });

  afterEach(async () => {
    await Promise.all([enrichment.whenIdle(), writes.whenIdle()]);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    fetchSpy?.mockRestore();
    stopCronJob();
  });

  describe("Manifest & Config", () => {
    it("serves default manifest and respects custom provider & meta toggles", async () => {
      const def = await stremioJson("/manifest.json");
      expect(def.status).toBe(200);
      expect(def.body.id).toBe("community.yastream");
      expect(def.body.resources).toContain("catalog");
      expect(def.body.resources).toContain("stream");
      expect(def.body.resources).toContain("subtitles");

      const noMetaEnc = makeEncodedConfig({
        catalog: [Provider.ASIANTV],
        stream: [Provider.KKPHIM],
        meta: false,
      });
      const custom = await stremioJson(`/${noMetaEnc}/manifest.json`);
      expect(custom.status).toBe(200);
      expect(
        custom.body.catalogs.every((c: { id: string }) =>
          c.id.startsWith("asiantv."),
        ),
      ).toBe(true);
      expect(
        custom.body.resources.some(
          (r: unknown) =>
            r === "meta" ||
            (typeof r === "object" && (r as any)?.name === "meta"),
        ),
      ).toBe(false);

      const fallback = await stremioJson("/!!!invalid-base64!!!/manifest.json");
      expect(fallback.status).toBe(200);
      expect(fallback.body.id).toBe("community.yastream");
    });

    it("supports custom poster URL templates with base64url routing, cache isolation, and SSRF guard", async () => {
      const customEnc1 = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: true,
        poster: "custom",
        posterUrl:
          "https://posters.example.com/{prefix}/{imdbId}/{tmdbId}/{tmdbType}.jpg?fallback=true&style=glass",
      });
      expect(customEnc1).not.toMatch(/[+/=]/);

      const cat1 = await stremioJson(
        `/${customEnc1}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(cat1.status).toBe(200);
      expect(cat1.body.metas[0].poster).toBe(
        "https://posters.example.com/imdb/tt10919420/93405/tv.jpg?fallback=true&style=glass",
      );
      expect(mockAxiosHead).toHaveBeenCalledWith(
        "https://posters.example.com/imdb/tt10919420/93405/tv.jpg?fallback=true&style=glass",
        expect.objectContaining({
          maxRedirects: 3,
          beforeRedirect: expect.any(Function),
        }),
      );

      // Different custom posterUrl gets an isolated catalog cache entry
      const customEnc2 = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: true,
        poster: "custom",
        posterUrl: "https://other.example.com/{id}.webp?v=2",
      });
      const cat2 = await stremioJson(
        `/${customEnc2}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(cat2.status).toBe(200);
      expect(cat2.body.metas[0].poster).toBe(
        "https://other.example.com/tt10919420.webp?v=2",
      );

      // Unsafe custom posterUrl falls back to TMDB/site poster without probing
      mockAxiosHead.mockClear();
      const unsafeEnc = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: true,
        poster: "custom",
        posterUrl: "http://127.0.0.1/{id}.jpg",
      });
      const unsafeCat = await stremioJson(
        `/${unsafeEnc}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(unsafeCat.status).toBe(200);
      expect(unsafeCat.body.metas[0].poster).toBe(
        "https://image.tmdb.org/t/p/w500/squid-poster.jpg",
      );
      expect(mockAxiosHead).not.toHaveBeenCalled();
    });
  });

  describe("Provider: KissKH", () => {
    it("runs catalog, search, meta, stream, subtitles, and subtitle SSRF guard", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas.length).toBeGreaterThan(0);
      expect(cat.body.metas[0].id).toBe("kisskh:9001");

      // meta: false should prefer IMDb IDs on catalog previews
      const noMetaEnc = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        meta: false,
      });
      const imdbCat = await stremioJson(
        `/${noMetaEnc}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(imdbCat.body.metas[0].id).toBe("tt10919420");

      const search = await stremioJson(
        `/${enc}/catalog/series/kisskh.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas[0].name).toBe("Squid Game");

      const meta = await stremioJson(`/${enc}/meta/series/kisskh:9001.json`);
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).toBe("Squid Game");
      expect(meta.body.meta.videos).toHaveLength(2);

      const stream = await stremioJson(
        `/${enc}/stream/series/kisskh:9001:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.kisskh.example/squid-ep1.m3u8",
      );

      const subs = await stremioJson(
        `/${enc}/subtitles/series/kisskh:9001:1:1.json`,
      );
      expect(subs.status).toBe(200);
      expect(subs.body.subtitles.length).toBeGreaterThanOrEqual(2);
      expect(
        subs.body.subtitles.some((s: { url: string }) =>
          s.url.includes("/subtitle/"),
        ),
      ).toBe(true);

      // SSRF protection on /subtitle/*
      const ssrfLocal = await stremio.request(
        "/subtitle/http://127.0.0.1:8080/internal.srt",
        undefined,
        { remoteIp: "10.99.9.1" },
      );
      expect(ssrfLocal.status).toBe(400);

      const ssrfMeta = await stremio.request(
        "/subtitle/http://169.254.169.254/latest/meta-data/",
        undefined,
        { remoteIp: "10.99.9.2" },
      );
      expect(ssrfMeta.status).toBe(400);

      const ssrfIpv6Loopback = await stremio.request(
        "/subtitle/http://[::1]:55995/metrics",
        undefined,
        { remoteIp: "10.99.9.3" },
      );
      expect(ssrfIpv6Loopback.status).toBe(400);

      const ssrfIpv6Mapped = await stremio.request(
        "/subtitle/http://[::ffff:127.0.0.1]/secret",
        undefined,
        { remoteIp: "10.99.9.4" },
      );
      expect(ssrfIpv6Mapped.status).toBe(400);

      const encryptedSubRes = await stremio.request(
        `/subtitle/${encodeURIComponent("https://sub.kisskh.example/90011-vi.txt?v=1&token=abc")}`,
        undefined,
        { remoteIp: "10.99.9.5" },
      );
      expect(encryptedSubRes.status).toBe(200);
      expect(await encryptedSubRes.text()).toContain("Hello");
    });

    it("drops dead live stream links instead of returning them to the user", async () => {
      mockRawAxiosGet.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from("<html>Gone</html>"),
        headers: { "content-type": "text/html" },
      });
      const enc = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        info: false,
      });

      const stream = await stremioJson(
        `/${enc}/stream/series/kisskh:9001:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toEqual([]);
    });
  });

  describe("Provider: OneTouchTV", () => {
    it("runs catalog (Korean & Popular), search, meta, stream, and subtitles", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.ONETOUCHTV],
        catalogs: [
          "onetouchtv.series.Korean",
          "onetouchtv.series.Popular",
          "onetouchtv.series.Search",
        ],
        stream: [Provider.ONETOUCHTV],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/onetouchtv.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas[0].id).toBe("onetouchtv:101-squid-game-2021");

      const pop = await stremioJson(
        `/${enc}/catalog/series/onetouchtv.series.Popular.json`,
      );
      expect(pop.status).toBe(200);
      expect(pop.body.metas).toHaveLength(1);

      const search = await stremioJson(
        `/${enc}/catalog/series/onetouchtv.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(
        `/${enc}/meta/series/onetouchtv:101-squid-game-2021.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.videos).toHaveLength(2);

      const stream = await stremioJson(
        `/${enc}/stream/series/onetouchtv:101-squid-game-2021:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.onetouchtv.example/ep1/master.mpd",
      );
      // Hop-by-hop "connection" header stripped, canonicalized request headers preserved
      expect(
        stream.body.streams[0].behaviorHints?.proxyHeaders?.request,
      ).toEqual({
        "User-Agent": "Dalvik/2.1.0",
        Referer: "https://cdn.onetouchtv.example/",
      });

      const subs = await stremioJson(
        `/${enc}/subtitles/series/onetouchtv:101-squid-game-2021:1:1.json`,
      );
      expect(subs.status).toBe(200);
      expect(subs.body.subtitles).toHaveLength(1);
      expect(subs.body.subtitles[0].url).toBe(
        "https://sub.onetouchtv.example/en.vtt",
      );
    });
  });

  describe("Provider: AsianTV", () => {
    it("runs catalog, search, meta (sorted episodes), and stream (playable mirrors only)", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.ASIANTV],
        stream: [Provider.ASIANTV],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/asiantv.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas[0].id).toBe("asiantv:555");

      const search = await stremioJson(
        `/${enc}/catalog/series/asiantv.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(`/${enc}/meta/series/asiantv:555.json`);
      expect(meta.status).toBe(200);
      expect(meta.body.meta.videos).toHaveLength(2);
      expect(meta.body.meta.videos[0].title).toContain("01");
      expect(meta.body.meta.videos[1].title).toContain("02");

      const stream = await stremioJson(
        `/${enc}/stream/series/asiantv:555:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.asiantv.example/squid-ep1.m3u8",
      );
    });
  });

  describe("Provider: Kissbae", () => {
    it("runs catalog (new card HTML), search, meta, stream (vidbolt), and subtitles", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.KISSBAE],
        stream: [Provider.KISSBAE],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/kissbae.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas).toHaveLength(1);
      expect(cat.body.metas[0].id).toBe("kissbae:squid-game-93405");

      const search = await stremioJson(
        `/${enc}/catalog/series/kissbae.series.Search/search=Squid%20Game.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(
        `/${enc}/meta/series/kissbae:squid-game-93405.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).toBe("Squid Game");
      expect(meta.body.meta.videos).toHaveLength(2);

      const stream = await stremioJson(
        `/${enc}/stream/series/kissbae:squid-game-93405:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://proxy.vidbolt.xyz/m/mock-stream.m3u8",
      );

      const subs = await stremioJson(
        `/${enc}/subtitles/series/kissbae:squid-game-93405:1:1.json`,
      );
      expect(subs.status).toBe(200);
      expect(subs.body.subtitles).toHaveLength(1);
      expect(subs.body.subtitles[0].url).toBe(
        "https://api.thesubtitledb.org/get/777?format=vtt",
      );
    });
  });

  describe("Provider: Anikoto", () => {
    it("runs catalog, search, meta, stream, subtitles, subtitle proxy, and IMDb resolution", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.ANIKOTO],
        stream: [Provider.ANIKOTO],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/anikoto.series.Latest.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas).toHaveLength(1);
      expect(cat.body.metas[0].id).toBe("anikoto:naruto-eybxz");

      const search = await stremioJson(
        `/${enc}/catalog/series/anikoto.series.Search/search=Naruto.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(
        `/${enc}/meta/series/anikoto:naruto-eybxz.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).toBe("Naruto");
      expect(meta.body.meta.videos).toHaveLength(1);

      const stream = await stremioJson(
        `/${enc}/stream/series/anikoto:naruto-eybxz:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(ANIKOTO_VARIANT_URL);
      expect(
        stream.body.streams[0].behaviorHints?.proxyHeaders?.request?.Referer,
      ).toBe("https://megaplay.buzz/");

      const subs = await stremioJson(
        `/${enc}/subtitles/series/anikoto:naruto-eybxz:1:1.json`,
      );
      expect(subs.status).toBe(200);
      expect(subs.body.subtitles).toHaveLength(1);
      expect(subs.body.subtitles[0].lang).toBe("eng");

      const subUrl = new URL(subs.body.subtitles[0].url);
      const subProxyRes = await stremio.request(
        `${subUrl.pathname}${subUrl.search}`,
        undefined,
        { remoteIp: "10.99.5.1" },
      );
      expect(subProxyRes.status).toBe(200);
      expect(await subProxyRes.text()).toContain("WEBVTT");

      const badProxyRes = await stremio.request(
        "/anikoto/subtitle?token=tampered.token",
        undefined,
        { remoteIp: "10.99.5.2" },
      );
      expect(badProxyRes.status).toBe(400);

      const fromImdb = await stremioJson(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(fromImdb.status).toBe(200);
      expect(fromImdb.body.streams[0].url).toBe(ANIKOTO_VARIANT_URL);

      // Season 2 must resolve to the Season 2 entry, not Season 1
      const fromImdbS2 = await stremioJson(
        `/${enc}/stream/series/tt10919420:2:1.json`,
      );
      expect(fromImdbS2.status).toBe(200);
      expect(fromImdbS2.body.streams[0].url).toBe(
        `https://fetch1.nexabloom.top/anime/${ANIKOTO_HASH_A}/${ANIKOTO_HASH_B}/s2/index-f1-v1-a1.m3u8`,
      );

      // meta: false maps TMDB-matched catalog entries to IMDb IDs
      const encNoMeta = makeEncodedConfig({
        catalog: [Provider.ANIKOTO],
        stream: [Provider.ANIKOTO],
        meta: false,
        info: false,
      });
      const searchNoMeta = await stremioJson(
        `/${encNoMeta}/catalog/series/anikoto.series.Search/search=Squid.json`,
      );
      expect(searchNoMeta.status).toBe(200);
      expect(searchNoMeta.body.metas[0].id).toBe("tt10919420");
    });
  });

  describe("Provider: iDrama", () => {
    it("runs catalog, search, meta (blogger feed), and stream", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.IDRAMA],
        stream: [Provider.IDRAMA],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/idrama.series.iDrama.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas).toHaveLength(1);
      expect(cat.body.metas[0].id).toBe("idrama:4857576768249632109");

      const search = await stremioJson(
        `/${enc}/catalog/series/idrama.series.Search/search=Khmer.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(
        `/${enc}/meta/series/idrama:4857576768249632109.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).toBe("Khmer Drama");
      expect(meta.body.meta.videos).toHaveLength(2);

      const stream = await stremioJson(
        `/${enc}/stream/series/idrama:4857576768249632109:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.idrama.example/2026/0110/ep1.mp4",
      );
    });
  });

  describe("Provider: KKPhim", () => {
    it("keeps all KKPhim servers, including additional audio after the first two", async () => {
      const enc = makeEncodedConfig({
        catalog: [],
        stream: [Provider.KKPHIM],
        info: false,
      });

      const stream = await stremioJson(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(3);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.kkphim.example/sub/ep1.m3u8",
      );
      expect(stream.body.streams[1].url).toBe(
        "https://cdn.kkphim.example/dub/ep1.m3u8",
      );
      expect(stream.body.streams[2].url).toBe(
        "https://cdn.kkphim.example/alt/ep1.m3u8",
      );
    });

    it("filters out dead stream links while returning working mirrors", async () => {
      const baseGet = mockRawAxiosGet.getMockImplementation()!;
      mockRawAxiosGet.mockImplementation(async (url: string) => {
        if (url.includes("/dub/ep1.m3u8")) {
          return {
            status: 200,
            data: Buffer.from("<html>404 Not Found</html>"),
            headers: { "content-type": "text/html" },
          };
        }
        return baseGet(url);
      });

      const enc = makeEncodedConfig({
        catalog: [],
        stream: [Provider.KKPHIM],
        info: false,
      });

      const stream = await stremioJson(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams.map((s: { url: string }) => s.url)).toEqual([
        "https://cdn.kkphim.example/sub/ep1.m3u8",
        "https://cdn.kkphim.example/alt/ep1.m3u8",
      ]);
    });

    it("enriches working streams centrally when config.info is enabled without probing dead links", async () => {
      mockRawAxiosGet.mockImplementation(async (url: string) => {
        if (url.includes("/sub/ep1.m3u8")) {
          return {
            status: 200,
            data: Buffer.from(
              "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080\n1080.m3u8\n",
            ),
            headers: { "content-type": "application/vnd.apple.mpegurl" },
          };
        }
        return {
          status: 200,
          data: Buffer.from("<html>404</html>"),
          headers: { "content-type": "text/html" },
        };
      });

      const enc = makeEncodedConfig({
        catalog: [],
        stream: [Provider.KKPHIM],
        info: true,
      });

      const stream = await stremioJson(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].url).toBe(
        "https://cdn.kkphim.example/sub/ep1.m3u8",
      );
      expect(stream.body.streams[0].description).toContain("1080p");
    });
  });

  describe("Provider: MKVDrama", () => {
    it("runs catalog, search, meta, and queued stream status", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.MKVDRAMA],
        catalogs: ["mkvdrama.series.Korean", "mkvdrama.series.Search"],
        stream: [Provider.MKVDRAMA],
        meta: true,
        info: false,
      });

      const cat = await stremioJson(
        `/${enc}/catalog/series/mkvdrama.series.Korean.json`,
      );
      expect(cat.status).toBe(200);
      expect(cat.body.metas).toHaveLength(1);
      expect(cat.body.metas[0].id).toBe("mkvdrama:781538-perfect-crown");

      const search = await stremioJson(
        `/${enc}/catalog/series/mkvdrama.series.Search/search=Perfect.json`,
      );
      expect(search.status).toBe(200);
      expect(search.body.metas).toHaveLength(1);

      const meta = await stremioJson(
        `/${enc}/meta/series/mkvdrama:781538-perfect-crown.json`,
      );
      expect(meta.status).toBe(200);
      expect(meta.body.meta.name).toBe("Perfect Crown");
      expect(meta.body.meta.videos).toHaveLength(2);

      const stream = await stremioJson(
        `/${enc}/stream/series/mkvdrama:781538-perfect-crown:1:1.json`,
      );
      expect(stream.status).toBe(200);
      expect(stream.body.streams).toHaveLength(1);
      expect(stream.body.streams[0].name).toContain("mkvdrama");
    });
  });

  describe("Performance and coverage", () => {
    const urls = (text: string) =>
      mockAxiosGet.mock.calls.filter(([url]) => url.includes(text));
    const seriesPage = "/catalog/series/kisskh.series.Korean.json";

    function twentyTitles() {
      const fixture = mockAxiosGet.getMockImplementation()!;
      mockAxiosGet.mockImplementation(async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith("/DramaList/List")) {
          const start = searchParams.get("status") === "1" ? 1 : 11;
          return {
            data: Array.from({ length: 10 }, (_, i) => ({
              id: 30000 + start + i,
              title: `Show ${start + i}`,
              episodesCount: 10,
              thumbnail: `https://images.example/${start + i}.jpg`,
            })),
          };
        }
        if (pathname.endsWith("/search/tv")) {
          const name = searchParams.get("query")!;
          const id = Number(name.split(" ")[1]);
          return {
            results: [
              {
                ...TMDB_PREVIEW,
                id,
                name,
                original_name: name,
                poster_path: `/${id}.jpg`,
              },
            ],
          };
        }
        if (pathname.endsWith("/external_ids")) {
          const id = Number(pathname.split("/")[3]);
          return { id, imdb_id: `tt${1000000 + id}`, tvdb_id: id + 100 };
        }
        return fixture(url);
      });
    }

    it("serves 20 native cards with just two list calls, then publishes artwork and reuses a zero-skip page", async () => {
      twentyTitles();
      const page = await stremioJson(seriesPage);
      expect(page.body.metas).toHaveLength(20);
      expect(page.body.metas[0].poster).toBe("https://images.example/1.jpg");
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
      expect(mockAxiosHead).not.toHaveBeenCalled();
      await enrichment.whenIdle();
      expect(urls("/search/tv")).toHaveLength(20);
      expect(urls("/external_ids")).toHaveLength(0);
      expect(urls("/3/tv/")).toHaveLength(0);
      expect(mockAxiosHead).toHaveBeenCalledTimes(20);
      mockAxiosGet.mockClear();
      mockAxiosHead.mockClear();
      const warm = await stremioJson(
        "/catalog/series/kisskh.series.Korean/skip=0.json",
      );
      expect(warm.body.metas[0].poster).toContain(
        "/tmdb/poster-default/series-1.jpg",
      );
      expect(warm.body.metas.map((m: { id: string }) => m.id)).toEqual(
        page.body.metas.map((m: { id: string }) => m.id),
      );
      expect(mockAxiosGet).not.toHaveBeenCalled();
      expect(mockAxiosHead).not.toHaveBeenCalled();
    });

    it("waits for IMDb mappings but defers poster checks and reuses known IDs", async () => {
      twentyTitles();
      const enc = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        meta: false,
      });
      const page = await stremioJson(`/${enc}${seriesPage}`);
      expect(page.body.metas).toHaveLength(20);
      expect(page.body.metas[0].id).toBe("tt1000001");
      expect(urls("/search/tv")).toHaveLength(20);
      expect(urls("/external_ids")).toHaveLength(20);
      expect(mockAxiosGet).toHaveBeenCalledTimes(42);
      expect(mockAxiosHead).not.toHaveBeenCalled();
      await enrichment.whenIdle();
      expect(mockAxiosHead).toHaveBeenCalledTimes(20);
      mockAxiosGet.mockClear();
      const other = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        meta: false,
        nsfw: true,
      });
      await stremioJson(`/${other}${seriesPage}`);
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });

    it("uses a KissBae slug without searching or loading detail, and reuses the movie page", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.KISSBAE],
        meta: true,
      });
      await stremioJson(`/${enc}/catalog/series/kissbae.series.Korean.json`);
      await enrichment.whenIdle();
      expect(urls("api.tmdb.org")).toHaveLength(0);
      const path = `/${enc}/meta/series/kissbae:squid-game-93405.json`;
      const pages = await Promise.all(
        Array.from({ length: 10 }, () => stremioJson(path)),
      );
      expect(pages[0]!.body.meta.videos).toHaveLength(2);
      expect(urls("kissbae.com/movie/")).toHaveLength(1);
      expect(urls("kissbae.com/watch/")).toHaveLength(1);
    });

    it("shares catalog misses, deduplicates titles, and keeps adult art masked before and after enrichment", async () => {
      const fixture = mockAxiosGet.getMockImplementation()!;
      mockAxiosGet.mockImplementation(async (url: string) => {
        if (url.includes("DramaList/List"))
          return {
            data: [
              {
                id: 13797,
                title: "Squid Game",
                thumbnail: "https://images.example/secret.jpg",
                episodesCount: 1,
              },
            ],
          };
        return fixture(url);
      });
      const pages = await Promise.all(
        Array.from({ length: 10 }, () => stremioJson(seriesPage)),
      );
      expect(urls("DramaList/List")).toHaveLength(2);
      const first = pages[0]!.body.metas[0];
      expect(first.poster).not.toContain("secret");
      expect(first.background).toBe(first.poster);
      await enrichment.whenIdle();
      expect(urls("/search/tv")).toHaveLength(1);
      expect(mockAxiosHead).not.toHaveBeenCalled();
      expect((await stremioJson(seriesPage)).body.metas[0]).toEqual(first);
    });

    it("retains a stale page on refresh failure, coalesces readers, and respects hard expiry", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const page = await stremioJson(seriesPage);
      await enrichment.whenIdle();
      const warm = await stremioJson(seriesPage);
      expect(page.body.metas.length).toBeGreaterThan(0);
      vi.setSystemTime(Date.now() + 61 * 60_000);
      mockAxiosGet.mockClear();
      mockAxiosGet.mockResolvedValue(null);
      const stale = await Promise.all(
        Array.from({ length: 5 }, () => stremioJson(seriesPage)),
      );
      expect(stale.every((result) => result.body.cacheMaxAge === 0)).toBe(true);
      expect(stale[0]!.body.metas).toEqual(warm.body.metas);
      await enrichment.whenIdle();
      expect(urls("DramaList/List")).toHaveLength(2);
      vi.setSystemTime(Date.now() + 4 * 60 * 60_000);
      expect((await stremioJson(seriesPage)).body.metas).toEqual([]);
    });

    it("lists ten protected tracks without downloading them and shares a selected track", async () => {
      const fixture = mockAxiosGet.getMockImplementation()!;
      mockAxiosGet.mockImplementation(async (url: string) => {
        if (url.includes("/api/Sub/90011"))
          return Array.from({ length: 10 }, (_, i) => ({
            src: `https://sub.kisskh.example/90011-vi.txt?lang=${i}`,
            land: "vi",
          }));
        return fixture(url);
      });
      const enc = makeEncodedConfig({ stream: [Provider.KISSKH] });
      const path = `/${enc}/subtitles/series/kisskh:9001:1:1.json`;
      const pages = await Promise.all(
        Array.from({ length: 5 }, () => stremioJson(path)),
      );
      expect(urls("/api/Sub/90011")).toHaveLength(1);
      expect(pages[0]!.body.subtitles).toHaveLength(10);
      expect(urls("sub.kisskh.example")).toHaveLength(0);
      const selected = new URL(pages[0]!.body.subtitles[4].url).pathname;
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          stremio.request(selected, undefined, {
            remoteIp: `10.96.0.${i + 1}`,
          }),
        ),
      );
      expect(await responses[0]!.text()).toContain("Hello");
      expect(urls("sub.kisskh.example")).toHaveLength(1);
      expect(urls("sub.kisskh.example")[0]![0]).toContain("lang=4");
    });

    it("isolates proxy credentials on simultaneous requests and marks those streams private", async () => {
      const request = (mfpPass: string) => {
        const enc = makeEncodedConfig({
          stream: [Provider.KKPHIM],
          info: false,
          mfpUrl: "https://proxy.example",
          mfpPass,
        });
        return stremioJson(`/${enc}/stream/series/tt10919420:1:1.json`);
      };
      const [a, b] = await Promise.all([request("alpha"), request("bravo")]);
      expect(a.headers.get("cache-control")).toBe("private, no-store");
      expect(
        new URL(a.body.streams[0].url).searchParams.get("api_password"),
      ).toBe("alpha");
      expect(
        new URL(b.body.streams[0].url).searchParams.get("api_password"),
      ).toBe("bravo");
    });

    it("retries a missing provider without repeating successful work or caching a partial response", async () => {
      const enc = makeEncodedConfig({
        stream: [Provider.KISSBAE, Provider.ASIANTV],
        info: false,
      });
      const path = `/${enc}/stream/series/tt10919420:1:1.json`;
      const fixture = mockAxiosGet.getMockImplementation()!;
      let broken = true;
      mockAxiosGet.mockImplementation(async (url: string) =>
        broken && url.includes("asiantv1.lol/api/ep/") ? null : fixture(url),
      );
      const first = await stremioJson(path);
      expect(first.body.streams).toHaveLength(1);
      expect(first.headers.get("cache-control")).toBe("no-store");
      broken = false;
      const next = await stremioJson(path);
      expect(next.body.streams).toHaveLength(2);
      expect(next.headers.get("cache-control")).toContain("max-age=");
      expect(mockVidboltGet).toHaveBeenCalledTimes(2);
    });

    it("uses TVDB series find results and falls back when TMDB has no matching series", async () => {
      const enc = makeEncodedConfig({
        stream: [Provider.ASIANTV],
        info: false,
      });
      const fallback = vi.spyOn(tvdb, "getDetailTvdb").mockResolvedValue({
        title: "Squid Game",
        year: 2021,
        tvdbId: 9999,
        type: "series",
        id: "9999",
      });
      const found = await stremioJson(
        `/${enc}/stream/series/tvdb:383275:1:1.json`,
      );
      expect(found.body.streams).toHaveLength(1);
      expect(fallback).not.toHaveBeenCalled();
      const missing = await stremioJson(
        `/${enc}/stream/series/tvdb:9999:1:1.json`,
      );
      expect(missing.body.streams).toHaveLength(1);
      expect(fallback).toHaveBeenCalledWith("9999", "series");
      expect(urls("external_source=tvdb_id")).toHaveLength(2);
    });
  });

  describe("Cross-Provider Resolution & Isolation", () => {
    it("fans out IMDb requests across all enabled stream providers in parallel", async () => {
      const enc = makeEncodedConfig({
        catalog: [],
        stream: [
          Provider.KISSKH,
          Provider.ONETOUCHTV,
          Provider.ASIANTV,
          Provider.KISSBAE,
          Provider.KKPHIM,
        ],
        info: false,
      });

      const stream = await stremioJson(
        `/${enc}/stream/series/tt10919420:1:1.json`,
      );
      expect(stream.status).toBe(200);
      const urls = stream.body.streams.map((s: { url?: string }) => s.url);
      expect(urls).toContain("https://cdn.kisskh.example/squid-ep1.m3u8");
      expect(urls).toContain("https://cdn.onetouchtv.example/ep1/master.mpd");
      expect(urls).toContain("https://cdn.asiantv.example/squid-ep1.m3u8");
      expect(urls).toContain("https://proxy.vidbolt.xyz/m/mock-stream.m3u8");
      expect(urls).toContain("https://cdn.kkphim.example/sub/ep1.m3u8");
    });

    it("resolves tmdb: and tvdb: prefixed requests", async () => {
      const enc = makeEncodedConfig({
        catalog: [],
        stream: [Provider.ASIANTV],
        info: false,
      });

      const fromTmdb = await stremioJson(
        `/${enc}/stream/series/tmdb:93405:1:1.json`,
      );
      expect(fromTmdb.status).toBe(200);
      expect(fromTmdb.body.streams[0].url).toBe(
        "https://cdn.asiantv.example/squid-ep1.m3u8",
      );

      const fromTvdb = await stremioJson(
        `/${enc}/stream/series/tvdb:383275:1:1.json`,
      );
      expect(fromTvdb.status).toBe(200);
      expect(fromTvdb.body.streams[0].url).toBe(
        "https://cdn.asiantv.example/squid-ep1.m3u8",
      );
    });

    it("only returns results from configured providers", async () => {
      const enc = makeEncodedConfig({
        catalog: [Provider.ASIANTV],
        stream: [Provider.ASIANTV],
        info: false,
      });

      // KissKH catalog is not in config.catalog -> 404 or empty metas (never leaked from warm cache)
      const warmKisskh = makeEncodedConfig({
        catalog: [Provider.KISSKH],
        stream: [Provider.KISSKH],
        info: false,
      });
      const warmed = await stremioJson(
        `/${warmKisskh}/catalog/series/kisskh.series.Korean.json`,
      );
      expect(warmed.status).toBe(200);
      expect(warmed.body.metas.length).toBeGreaterThan(0);

      const warmedMeta = await stremioJson(
        `/${warmKisskh}/meta/series/kisskh:9001.json`,
      );
      expect(warmedMeta.status).toBe(200);

      const res = await stremio.request(
        `/${enc}/catalog/series/kisskh.series.Korean.json`,
        undefined,
        { remoteIp: "10.99.8.1" },
      );
      if (res.status === 200) {
        const body = await res.json();
        expect(body.metas).toEqual([]);
      } else {
        expect(res.status).toBe(404);
      }

      const disabledMetaRes = await stremio.request(
        `/${enc}/meta/series/kisskh:9001.json`,
        undefined,
        { remoteIp: "10.99.8.2" },
      );
      if (disabledMetaRes.status === 200) {
        const body = await disabledMetaRes.json();
        expect(body.meta.name).toContain("Error getting meta");
      } else {
        expect(disabledMetaRes.status).toBe(404);
      }
    });
  });
});
