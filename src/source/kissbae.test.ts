import { describe, expect, it } from "vitest";
import {
  parseBrowseItems,
  parseJsonLd,
  parseWatchEpisodes,
  slugTmdbId,
  tsdbUrl,
  vidboltResolve,
} from "./kissbae.js";

describe("Kissbae helpers", () => {
  it("extracts the tmdb id from a slug", () => {
    expect(slugTmdbId("bloody-smart-300259")).toBe("300259");
    expect(slugTmdbId("boa-vs-sports-school-movie-1817028")).toBe("1817028");
    expect(slugTmdbId("no-id-here")).toBe(null);
  });

  it("parses browse catalog cards", () => {
    const html = `
      <div class="sw-item">
        <a class="v-thumbnail" href="/movie/alchemy-of-souls-135157">
          <div>
            <img alt="Alchemy of Souls" loading="lazy" src="/images/posters/2026/11/alchemy-of-souls-135157.webp"/>
          </div>
        </a>
      </div>
      <div class="sw-item">
        <a class="v-thumbnail" href="/movie/alchemy-of-souls-135157">
          <div>
            <img alt="Alchemy of Souls" src="/images/posters/2026/11/alchemy-of-souls-135157.webp"/>
          </div>
        </a>
      </div>
      <div class="sw-item">
        <a class="v-thumbnail" href="/movie/bloody-smart-300259">
          <div>
            <img alt="Bloody Smart" src="/images/posters/2026/11/bloody-smart-300259.webp"/>
          </div>
        </a>
      </div>`;
    const items = parseBrowseItems(html);
    expect(items).toEqual([
      {
        slug: "alchemy-of-souls-135157",
        title: "Alchemy of Souls",
        poster: "/images/posters/2026/11/alchemy-of-souls-135157.webp",
      },
      {
        slug: "bloody-smart-300259",
        title: "Bloody Smart",
        poster: "/images/posters/2026/11/bloody-smart-300259.webp",
      },
    ]);
  });

  it("parses browse catalog cards with kb-card-link markup", () => {
    const html = `
      <div class="cards-grid-wrapper">
        <div class="sw-item">
          <div class="v-thumbnail">
            <div><img alt="To the Moon" loading="lazy" src="/images/posters/2026/11/to-the-moon-275177.webp"/></div>
          </div>
          <div class="info">
            <h4 class="item-title lim-1">
              <a class="kb-card-link" title="To the Moon" href="/movie/to-the-moon-275177">To the Moon</a>
            </h4>
          </div>
        </div>
        <div class="sw-item">
          <div class="v-thumbnail">
            <div><img alt="Ms. Incognito" src="/images/posters/2026/11/ms-incognito-275593.webp"/></div>
          </div>
          <div class="info">
            <h4 class="item-title lim-1">
              <a class="kb-card-link" title="Ms. Incognito" href="/movie/ms-incognito-275593">Ms. Incognito</a>
            </h4>
          </div>
        </div>
      </div>`;
    expect(parseBrowseItems(html)).toEqual([
      {
        slug: "to-the-moon-275177",
        title: "To the Moon",
        poster: "/images/posters/2026/11/to-the-moon-275177.webp",
      },
      {
        slug: "ms-incognito-275593",
        title: "Ms. Incognito",
        poster: "/images/posters/2026/11/ms-incognito-275593.webp",
      },
    ]);
  });

  it("parses watch page episodes ascending and deduped", () => {
    const html = `
      <a href="/watch/bloody-smart-300259?ep=10" class="item"><div class="ep-name">Episode 10</div></a>
      <a href="/watch/bloody-smart-300259?ep=2" class="item"><div class="ep-name">Episode 2</div></a>
      <a href="/watch/bloody-smart-300259" class="item on-air"><div class="ep-name">Episode 1</div></a>
      <a href="/watch/other-title-1?ep=5" class="item"></a>`;
    expect(parseWatchEpisodes(html, "bloody-smart-300259")).toEqual([1, 2, 10]);
  });

  it("parses JSON-LD from a movie page", () => {
    const html = `<script type="application/ld+json">{"@graph":[{"@type":"TVSeries","name":"Bloody Smart","description":"A town","image":["https://kissbae.com/images/posters/x.webp","https://kissbae.com/images/backdrops/x.webp"],"datePublished":"2026-01-01","genre":["Mystery"]}]}</script>`;
    const jsonLd = parseJsonLd(html);
    expect(jsonLd?.name).toBe("Bloody Smart");
    expect(jsonLd?.genre).toEqual(["Mystery"]);
    expect(parseJsonLd("<html></html>")).toBe(null);
  });

  it("builds vidbolt resolve targets for tv and movie embeds", () => {
    expect(
      vidboltResolve("https://vidbolt.pro/embed/tv/300259/1/5?autoPlay=true"),
    ).toEqual({
      embedPage: "https://vidbolt.pro/embed/tv/300259/1/5?autoPlay=true",
      query: "type=tv&id=300259&season=1&episode=5&hevc=0",
    });
    expect(
      vidboltResolve("https://vidbolt.pro/embed/movie/1817028?autoPlay=true"),
    ).toEqual({
      embedPage: "https://vidbolt.pro/embed/movie/1817028?autoPlay=true",
      query: "type=movie&id=1817028&hevc=0",
    });
    expect(vidboltResolve("https://vidlink.pro/tv/300259/1/1")).toBe(null);
  });

  it("builds thesubtitledb urls for tv and movie", () => {
    expect(tsdbUrl("300259", "series", 1, 5)).toBe(
      "https://api.thesubtitledb.org/v1/by-tmdb/tv/300259/season/1/episode/5?limit=100",
    );
    expect(tsdbUrl("1817028", "movie")).toBe(
      "https://api.thesubtitledb.org/v1/by-tmdb/movie/1817028?limit=100",
    );
  });
});
