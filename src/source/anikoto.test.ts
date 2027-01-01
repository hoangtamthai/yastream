import { createCipheriv } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cache } from "../utils/cache.js";
import { CountryCode, findCountryCodes } from "../utils/language.js";
import {
  AnikotoScraper,
  createAnikotoSubtitleUrl,
  decryptMegaPlaySources,
  matchAnikotoCard,
  megaPlayBestVariant,
  megaPlayManifestCanPlay,
  megaPlayRenditionUrl,
  megaPlaySubtitleOnStreamHost,
  parseAnikotoCards,
  parseAnikotoEpisodes,
  parseAnikotoServerLink,
  parseAnikotoWatchPage,
  parseMegaPlayFileId,
  parseMegaPlayIframe,
  parseMegaPlayRoutes,
  parseMegaPlaySourceFile,
  parseMegaPlayTracks,
  selectAnikotoEpisode,
  verifyAnikotoSubtitleToken,
  type AnikotoCard,
  type AnikotoEpisode,
} from "./anikoto.js";
import { Provider } from "./provider.js";

function encryptMegaPlayPayload(plaintext: string): string {
  const key = Buffer.alloc(32);
  key.write("i?LMTAx0Q6,:}50U");
  const iv = Buffer.from("W0;27ToaUpl_P%'c");
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]).toString("base64url");
}

const HASH_A = "71a3cb155f8dc89bf3d0365288219936";
const HASH_B = "86fef3660e9f19a15eb6948b7dad8499";
const MASTER_URL = `https://fetch1.nexabloom.top/anime/${HASH_A}/${HASH_B}/master.m3u8`;
const SUB_URL = `https://ow13u.mysubsplay.com/anime/${HASH_A}/${HASH_B}/subtitles/eng-2.vtt`;
const SAME_HOST_SUB = `https://fetch1.nexabloom.top/anime/${HASH_A}/${HASH_B}/subtitles/eng-2.vtt`;
const FALLBACK_MASTER = `https://wlzr8.lootbeforehomework.site/anime/${HASH_A}/${HASH_B}/master.m3u8`;

describe("Anikoto & MegaPlay helpers", () => {
  it("decrypts MegaPlay enc payloads and parses source files", () => {
    const payload = JSON.stringify({ file: MASTER_URL });
    const enc = encryptMegaPlayPayload(payload);

    expect(decryptMegaPlaySources(enc)).toBe(payload);
    expect(decryptMegaPlaySources("")).toBeNull();
    expect(decryptMegaPlaySources("not-valid-cipher")).toBeNull();

    expect(parseMegaPlaySourceFile({ sources: [{ file: MASTER_URL }] })).toBe(
      MASTER_URL,
    );
    expect(parseMegaPlaySourceFile({ sources: { file: MASTER_URL } })).toBe(
      MASTER_URL,
    );
    expect(parseMegaPlaySourceFile({ enc })).toBe(MASTER_URL);
    expect(parseMegaPlaySourceFile({})).toBeNull();
  });

  it("extracts and sorts MegaPlay getSources routes", () => {
    const js = `
      const a = "stream/getSources";
      const b = 'stream/getSourcesNew';
      const c = "stream/getSources";
    `;
    expect(parseMegaPlayRoutes(js)).toEqual([
      "stream/getSourcesNew",
      "stream/getSources",
    ]);
  });

  it("checks playlist playability, rendition URLs, and best variant selection", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=500000,RESOLUTION=640x360',
      "low.m3u8",
      '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=1200000,RESOLUTION=1280x720',
      "high.m3u8",
    ].join("\n");

    expect(megaPlayManifestCanPlay(master)).toBe(true);
    expect(megaPlayManifestCanPlay("#EXTM3U\n#EXT-X-ENDLIST")).toBe(false);
    expect(megaPlayManifestCanPlay("")).toBe(false);

    expect(megaPlayRenditionUrl(MASTER_URL)).toBe(
      `https://fetch1.nexabloom.top/anime/${HASH_A}/${HASH_B}/index-f1-v1-a1.m3u8`,
    );
    expect(megaPlayRenditionUrl(MASTER_URL, "index-f1.m3u8")).toBe(
      `https://fetch1.nexabloom.top/anime/${HASH_A}/${HASH_B}/index-f1.m3u8`,
    );
    expect(
      megaPlayRenditionUrl("https://cdn.example/video/other.m3u8"),
    ).toBeNull();

    expect(megaPlayBestVariant(MASTER_URL, master)).toBe(
      `https://fetch1.nexabloom.top/anime/${HASH_A}/${HASH_B}/high.m3u8`,
    );
  });

  it("preserves dedicated subtitle hosts and rewrites failed or swapped hosts", () => {
    // Dedicated host (mysubsplay.com) must NOT be rewritten onto fetch1.nexabloom.top
    expect(
      megaPlaySubtitleOnStreamHost(SUB_URL, MASTER_URL, MASTER_URL, []),
    ).toBe(SUB_URL);

    // Host marked failed in check_domain.json IS rewritten
    expect(
      megaPlaySubtitleOnStreamHost(SUB_URL, FALLBACK_MASTER, MASTER_URL, [
        "ow13u.mysubsplay.com",
      ]),
    ).toBe(
      `https://wlzr8.lootbeforehomework.site/anime/${HASH_A}/${HASH_B}/subtitles/eng-2.vtt`,
    );

    // Subtitle matching original stream host IS rewritten when video swapped to fallback
    expect(
      megaPlaySubtitleOnStreamHost(SAME_HOST_SUB, FALLBACK_MASTER, MASTER_URL, []),
    ).toBe(
      `https://wlzr8.lootbeforehomework.site/anime/${HASH_A}/${HASH_B}/subtitles/eng-2.vtt`,
    );

    const parsed = parseMegaPlayTracks(
      {
        tracks: [
          {
            file: SUB_URL,
            label: "English",
            kind: "captions",
            default: true,
          },
          {
            file: "https://yaf6t.emeralddrift.world/preview/thumbnails.vtt",
            kind: "thumbnails",
          },
          {
            file: SUB_URL,
            label: "English duplicate",
            kind: "subtitles",
          },
        ],
      },
      MASTER_URL,
      MASTER_URL,
      [],
    );
    expect(parsed).toEqual([
      {
        file: SUB_URL,
        label: "English",
        kind: "captions",
        default: true,
      },
    ]);
  });

  it("parses MegaPlay file id and iframe src", () => {
    expect(
      parseMegaPlayFileId('<div id="megaplay-player" data-id="104103"></div>'),
    ).toBe("104103");
    expect(
      parseMegaPlayFileId('<div data-id="99999"></div>'),
    ).toBe("99999");
    expect(
      parseMegaPlayIframe('<iframe src="https://megaplay.buzz/embed/1"></iframe>'),
    ).toBe("https://megaplay.buzz/embed/1");
    expect(parseMegaPlayIframe("<div>none</div>")).toBeNull();
  });

  it("parses live .item > .inner cards and compact anchor-wrapped cards", () => {
    const liveHtml = `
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
              <a class="name d-title" href="https://anikototv.bz/watch/naruto-eybxz/ep-1" data-jp="NARUTO -ナルト-">Naruto</a>
            </div>
            <div class="meta">
              <div class="m-item"><span>220</span><label>TV</label></div>
            </div>
          </div>
        </div>
      </div>
      <div class="item">
        <div class="inner">
          <div class="ani poster">
            <a href="/watch/dreamland-e1c9b/ep-1">
              <img data-src="/thumbs/dreamland.jpg" alt="Dreamland">
              <div class="meta"><div class="inner"><div class="right">Movie</div></div></div>
            </a>
          </div>
          <div class="info">
            <div class="b1">
              <a class="name d-title" href="/watch/dreamland-e1c9b/ep-1" data-jp="Dreamland JP">Dreamland</a>
            </div>
          </div>
        </div>
      </div>
    `;
    expect(parseAnikotoCards(liveHtml, "https://anikototv.bz")).toEqual([
      {
        slug: "naruto-eybxz",
        title: "Naruto",
        altTitle: "NARUTO -ナルト-",
        poster: "https://cdn.anipixcdn.co/thumbnail/naruto.jpg",
        type: "series",
      },
      {
        slug: "dreamland-e1c9b",
        title: "Dreamland",
        altTitle: "Dreamland JP",
        poster: "https://anikototv.bz/thumbs/dreamland.jpg",
        type: "movie",
      },
    ]);

    const compactHtml = `
      <a href="/watch/compact-show-123/ep-1">
        <img src="https://img.example/compact.jpg" alt="Compact Show">
        <span class="name d-title" data-jp="Compact JP">Compact Show</span>
        <div class="meta"><span class="dot">TV</span><span class="dot">2025</span></div>
      </a>
    `;
    expect(parseAnikotoCards(compactHtml, "https://anikototv.bz")).toEqual([
      {
        slug: "compact-show-123",
        title: "Compact Show",
        altTitle: "Compact JP",
        poster: "https://img.example/compact.jpg",
        type: "series",
        year: 2025,
      },
    ]);
  });

  it("parses Anikoto watch pages for series and movies", () => {
    const seriesHtml = `
      <html>
        <head><meta property="og:image" content="https://cdn.anipixcdn.co/thumbnail/naruto.jpg"></head>
        <body>
          <div data-anime-id="958"></div>
          <h1 class="title" data-jp="NARUTO -ナルト-">Naruto</h1>
          <div class="bmeta"><div class="meta">
            <div>Type: TV</div>
            <div>Premiered: FALL 2002</div>
            <div>Aired: Oct 3, 2002 to Feb 8, 2007</div>
            <div>Episodes: 220</div>
            <div>Genres: Action, Adventure, Comedy</div>
          </div></div>
          <div class="synopsis"><div class="shorting"><div class="content">A young ninja. [more]</div></div></div>
        </body>
      </html>
    `;
    const series = parseAnikotoWatchPage(seriesHtml, "naruto-eybxz");
    expect(series).toEqual({
      slug: "naruto-eybxz",
      animeId: "958",
      title: "Naruto",
      altTitle: "NARUTO -ナルト-",
      description: "A young ninja.",
      poster: "https://cdn.anipixcdn.co/thumbnail/naruto.jpg",
      year: 2002,
      type: "series",
      episodeCount: 220,
      released: new Date("Oct 3, 2002").toISOString(),
      genres: ["Action", "Adventure", "Comedy"],
    });

    const movieHtml = `
      <h1 class="title">Dreamland</h1>
      <div class="bmeta"><div class="meta">
        <div>Type: Movie</div>
        <div>Premiered: FALL 2026</div>
        <div>Aired: 2026-10-17</div>
      </div></div>
    `;
    const movie = parseAnikotoWatchPage(movieHtml, "dreamland-e1c9b");
    expect(movie?.type).toBe("movie");
    expect(movie?.year).toBe(2026);
    expect(movie?.released).toBe(new Date("2026-10-17").toISOString());
  });

  it("parses episodes sorted ascending and selects preferred server links", () => {
    const epHtml = `
      <a href="#" data-num="2" data-ids="id2" data-sub="1" data-dub="0" data-timestamp="1700000100" data-mal="20">2</a>
      <a href="#" data-num="1" data-ids="id1" data-sub="1" data-dub="1" data-timestamp="1700000000" data-mal="20">1</a>
      <a href="#" data-num="1" data-ids="dup" data-sub="1" data-dub="1">1</a>
    `;
    expect(parseAnikotoEpisodes(epHtml)).toEqual([
      {
        number: 1,
        ids: "id1",
        sub: true,
        dub: true,
        timestamp: 1700000000,
        malId: 20,
      },
      {
        number: 2,
        ids: "id2",
        sub: true,
        dub: false,
        timestamp: 1700000100,
        malId: 20,
      },
    ]);

    const serverHtml = `
      <div class="servers">
        <div class="type" data-type="sub">
          <ul>
            <li data-sv-id="323" data-link-id="sub-hd2">HD-2</li>
            <li data-sv-id="e54" data-link-id="sub-vidstream">Vidstream-2</li>
          </ul>
        </div>
        <div class="type" data-type="dub">
          <ul>
            <li data-sv-id="8e4" data-link-id="dub-vidplay">VidPlay</li>
            <li data-sv-id="1a7" data-link-id="dub-vidstream1">Vidstream-1</li>
          </ul>
        </div>
      </div>
    `;
    expect(parseAnikotoServerLink(serverHtml, "sub")).toBe("sub-vidstream");
    expect(parseAnikotoServerLink(serverHtml, "dub")).toBe("dub-vidstream1");
  });

  it("signs, verifies, and enforces SSRF safety on subtitle proxy tokens", () => {
    const signedUrl = createAnikotoSubtitleUrl(SUB_URL);
    const token = new URL(signedUrl).searchParams.get("token");
    expect(token).toBeTruthy();
    expect(verifyAnikotoSubtitleToken(token!)).toBe(SUB_URL);

    // Tampered signature
    expect(verifyAnikotoSubtitleToken(`${token}x`)).toBeNull();
    // Malformed token
    expect(verifyAnikotoSubtitleToken("a.b.c")).toBeNull();

    // Private IP must be rejected even if validly signed
    const privateSigned = createAnikotoSubtitleUrl(
      "https://127.0.0.1/secret.vtt",
    );
    const privateToken = new URL(privateSigned).searchParams.get("token");
    expect(verifyAnikotoSubtitleToken(privateToken!)).toBeNull();
  });

  it("matches language labels accurately using findCountryCodes", () => {
    expect(findCountryCodes("English (Forced)")).toEqual([CountryCode.en]);
    expect(findCountryCodes("Spanish (Latin America)")).toEqual([
      CountryCode.es,
    ]);
    expect(findCountryCodes("Malayalam")).toEqual([CountryCode.ml]);
    expect(findCountryCodes("Malay")).toEqual([CountryCode.ms]);
    expect(findCountryCodes("Danish")).toEqual([CountryCode.da]);
    expect(findCountryCodes("Finnish")).toEqual([CountryCode.fi]);
    expect(findCountryCodes("Swedish")).toEqual([CountryCode.sv]);
  });

  it("matches Season 2+ anime accurately without falling back to Season 1", () => {
    const frierenCards: AnikotoCard[] = [
      {
        slug: "frieren-s1",
        title: "Frieren: Beyond Journey's End",
        altTitle: "Sousou no Frieren",
        type: "series",
      },
      {
        slug: "frieren-s2",
        title: "Frieren: Beyond Journey's End Season 2",
        altTitle: "Sousou no Frieren 2nd Season",
        type: "series",
      },
    ];
    expect(
      matchAnikotoCard(frierenCards, "Frieren: Beyond Journey's End", 2023, 2)
        ?.slug,
    ).toBe("frieren-s2");
    expect(
      matchAnikotoCard(frierenCards, "Frieren: Beyond Journey's End", 2023, 1)
        ?.slug,
    ).toBe("frieren-s1");
    expect(
      matchAnikotoCard(frierenCards, "Frieren: Beyond Journey's End", 2023, 3),
    ).toBeNull();

    const soloCards: AnikotoCard[] = [
      { slug: "solo-s1", title: "Solo Leveling", type: "series" },
      {
        slug: "solo-specials",
        title: "Solo Leveling: Specials",
        type: "series",
      },
      {
        slug: "solo-s2",
        title: "Solo Leveling Season 2: Arise from the Shadow",
        type: "series",
      },
    ];
    expect(matchAnikotoCard(soloCards, "Solo Leveling", 2024, 2)?.slug).toBe(
      "solo-s2",
    );

    const opmCards: AnikotoCard[] = [
      { slug: "opm-s1", title: "One Punch Man", type: "series" },
      {
        slug: "opm-s2-specials",
        title: "One Punch Man 2nd Season Specials",
        type: "series",
      },
      { slug: "opm-s2", title: "One Punch Man 2nd Season", type: "series" },
    ];
    expect(matchAnikotoCard(opmCards, "One Punch Man", 2015, 2)?.slug).toBe(
      "opm-s2",
    );

    const jjkCards: AnikotoCard[] = [
      { slug: "jjk-s1", title: "Jujutsu Kaisen (TV)", type: "series" },
      { slug: "jjk-s2", title: "Jujutsu Kaisen 2nd Season", type: "series" },
      {
        slug: "jjk-s3",
        title: "Jujutsu Kaisen 3rd Season: The Culling Game Part 1",
        type: "series",
      },
    ];
    expect(matchAnikotoCard(jjkCards, "Jujutsu Kaisen", 2020, 2)?.slug).toBe(
      "jjk-s2",
    );
    expect(matchAnikotoCard(jjkCards, "Jujutsu Kaisen", 2020, 3)?.slug).toBe(
      "jjk-s3",
    );

    const mobCards: AnikotoCard[] = [
      { slug: "mob-s1", title: "Mob Psycho 100", type: "series" },
      { slug: "mob-s2", title: "Mob Psycho 100 II", type: "series" },
      { slug: "mob-s3", title: "Mob Psycho 100 III", type: "series" },
    ];
    expect(matchAnikotoCard(mobCards, "Mob Psycho 100", 2016, 2)?.slug).toBe(
      "mob-s2",
    );
    expect(matchAnikotoCard(mobCards, "Mob Psycho 100", 2016, 3)?.slug).toBe(
      "mob-s3",
    );

    // Season 1 must not match a Season 2 entry when Season 1 is also present
    const dddCards: AnikotoCard[] = [
      {
        slug: "ddd-s2",
        title: "Dan Da Dan Season 2",
        altTitle: "Dandadan 2nd Season",
        type: "series",
      },
      {
        slug: "ddd-s1",
        title: "Dandadan",
        altTitle: "Dan Da Dan",
        type: "series",
      },
    ];
    expect(matchAnikotoCard(dddCards, "Dan Da Dan", 2024, 1)?.slug).toBe(
      "ddd-s1",
    );
    expect(matchAnikotoCard(dddCards, "Dan Da Dan", 2024, 2)?.slug).toBe(
      "ddd-s2",
    );
  });

  it("selects episodes safely without mis-indexing gaps or zero-based lists", () => {
    const gapped: AnikotoEpisode[] = [
      { number: 1, ids: "a", sub: true, dub: false },
      { number: 2, ids: "b", sub: true, dub: false },
      { number: 4, ids: "d", sub: true, dub: false },
    ];
    expect(selectAnikotoEpisode(gapped, 2)?.ids).toBe("b");
    expect(selectAnikotoEpisode(gapped, 3)).toBeUndefined();

    const zeroBased: AnikotoEpisode[] = [
      { number: 0, ids: "ep0", sub: true, dub: false },
      { number: 1, ids: "ep1", sub: true, dub: false },
      { number: 2, ids: "ep2", sub: true, dub: false },
    ];
    expect(selectAnikotoEpisode(zeroBased, 1)?.ids).toBe("ep1");
    expect(selectAnikotoEpisode(zeroBased, 3)).toBeUndefined();

    const splitCour: AnikotoEpisode[] = [
      { number: 13, ids: "ep13", sub: true, dub: false },
      { number: 14, ids: "ep14", sub: true, dub: false },
    ];
    expect(selectAnikotoEpisode(splitCour, 1)?.ids).toBe("ep13");
    expect(selectAnikotoEpisode(splitCour, 14)?.ids).toBe("ep14");
    expect(selectAnikotoEpisode(splitCour, 3)).toBeUndefined();
  });
});

describe("AnikotoScraper MegaPlay caching and SSRF guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cache.clearAll();
  });

  it("does not cache transient MegaPlay failures, sends AJAX headers, and uses a single id param", async () => {
    const scraper = new AnikotoScraper(Provider.ANIKOTO);
    const enc = encryptMegaPlayPayload(JSON.stringify({ file: MASTER_URL }));
    let getSourcesCalls = 0;
    const seenSourceUrls: string[] = [];
    const seenXhrHeaders: Array<string | undefined> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === "https://megaplay.buzz/stream/s-2/999/sub") {
          return new Response(
            `<html><div id="megaplay-player" data-id="555"></div><script src="https://megaplay.buzz/lib/newclient.min.js"></script></html>`,
            { status: 200 },
          );
        }
        if (url === "https://megaplay.buzz/lib/newclient.min.js") {
          return new Response(`const r = "stream/getSources";`, { status: 200 });
        }
        if (url.includes("/stream/getSources")) {
          getSourcesCalls++;
          seenSourceUrls.push(url);
          const headers = init?.headers as Record<string, string> | undefined;
          seenXhrHeaders.push(headers?.["X-Requested-With"]);
          if (getSourcesCalls === 1) {
            return new Response("upstream error", { status: 503 });
          }
          return new Response(JSON.stringify({ enc, tracks: [] }), {
            status: 200,
          });
        }
        if (url.includes("/lib/check_domain.json")) {
          return new Response(JSON.stringify({ failed: [] }), { status: 200 });
        }
        if (url === MASTER_URL) {
          return new Response(
            `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nindex-f1-v1-a1.m3u8\n`,
            { status: 200 },
          );
        }
        if (url.endsWith("/index-f1-v1-a1.m3u8")) {
          return new Response(
            `#EXTM3U\n#EXTINF:4.0,\nhttps://cdn.example/seg1.ts\n`,
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    );

    const resolveMegaPlay = (
      scraper as unknown as {
        resolveMegaPlay: (
          embedUrl: string,
          referer: string,
        ) => Promise<{ masterUrl?: string } | null>;
      }
    ).resolveMegaPlay.bind(scraper);

    const first = await resolveMegaPlay(
      "https://megaplay.buzz/stream/s-2/999/sub",
      "https://anikototv.bz/",
    );
    expect(first?.masterUrl).toBeUndefined();

    // Retry must hit MegaPlay again instead of returning a cached failed result
    const second = await resolveMegaPlay(
      "https://megaplay.buzz/stream/s-2/999/sub",
      "https://anikototv.bz/",
    );
    expect(second?.masterUrl).toContain("index-f1-v1-a1.m3u8");
    expect(getSourcesCalls).toBe(2);
    expect(seenSourceUrls[0]).toBe(
      "https://megaplay.buzz/stream/getSources?id=555",
    );
    expect(seenXhrHeaders).toEqual(["XMLHttpRequest", "XMLHttpRequest"]);
  });

  it("blocks MegaPlay redirects to private/internal targets", async () => {
    const scraper = new AnikotoScraper(Provider.ANIKOTO);
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(url);
        if (url === "https://megaplay.buzz/redirect-ssrf") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:8080/internal" },
          });
        }
        return new Response("secret", { status: 200 });
      },
    );

    const getMegaPlayText = (
      scraper as unknown as {
        getMegaPlayText: (url: string, referer: string) => Promise<string | null>;
      }
    ).getMegaPlayText.bind(scraper);

    const result = await getMegaPlayText(
      "https://megaplay.buzz/redirect-ssrf",
      "https://anikototv.bz/",
    );
    expect(result).toBeNull();
    expect(requestedUrls).toEqual(["https://megaplay.buzz/redirect-ssrf"]);
  });
});
