import Fuse, { FuseResult, IFuseOptions } from "fuse.js";
import { token_sort_ratio } from "fuzzball";
import { ENV } from "./env.js";
import { FuseError, MatchingError } from "./error.js";
import { extractTitle, normalize } from "./format.js";
import { Logger } from "./logger.js";

interface SearchItem<T> {
  original: T;
  normalizedTitle: string;
}
interface BestMatch<T> {
  queryUsed: string;
  fuseResult: FuseResult<SearchItem<T>>;
}

const logger = new Logger("FUSE");

export interface Search {
  title: string;
  altTitle?: string;
}

const FUSE_OPTIONS: IFuseOptions<SearchItem<any>> = {
  keys: ["normalizedTitle"],
  includeScore: true,
  threshold: 0.2, // 0 is perfect match, 1 is all
  isCaseSensitive: false,
  location: 0,
  ignoreLocation: false,
  ignoreFieldNorm: true,
  includeMatches: false,
  distance: 100,
  shouldSort: true,
  findAllMatches: false,
};

/**
 * Loop through all search terms and find the best fit
 */
export function matchTitle<T extends Search>(
  results: T[],
  title: string,
  year?: number,
  season?: number,
  altTitle?: string,
): T[] {
  if (results.length === 0) {
    throw new FuseError(
      `FUSE filtered all results | ${title} ${year} Season ${season}`,
    );
  }

  const searchList: SearchItem<T>[] = results.flatMap((original) => {
    const titles = new Set([normalize(original.title)]);
    if (original.altTitle) titles.add(normalize(original.altTitle));
    return [...titles]
      .filter(Boolean)
      .map((normalizedTitle) => ({ original, normalizedTitle }));
  });

  const searchTitles = createSearchList(title, season, year);
  if (altTitle) {
    searchTitles.push(...createSearchList(altTitle, season, year));
  }
  const normalizedQueries = Array.from(
    new Set(searchTitles.map((q) => normalize(q)).filter(Boolean)),
  );
  if (normalizedQueries.length === 0) {
    throw new FuseError(
      `FUSE filtered all results | ${title} ${year} Season ${season}`,
    );
  }

  // Fast-path exact normalized match before building Fuse index
  for (const query of normalizedQueries) {
    const exact = searchList.find((item) => item.normalizedTitle === query);
    if (exact) {
      logger.debug(`Match (exact) | ${exact.original.title}`);
      return [exact.original];
    }
  }

  const fuse = new Fuse(
    searchList,
    FUSE_OPTIONS as IFuseOptions<SearchItem<T>>,
  );
  const candidates: BestMatch<T>[] = [];

  for (const normalizedQuery of normalizedQueries) {
    const searchResults = fuse.search(normalizedQuery);
    for (const candidate of searchResults.slice(0, 5)) {
      candidates.push({ fuseResult: candidate, queryUsed: normalizedQuery });
    }
  }

  if (candidates.length === 0) {
    throw new FuseError(
      `FUSE filtered all results | ${title} ${year} Season ${season}`,
    );
  }

  candidates.sort(
    (a, b) => (a.fuseResult.score ?? 1) - (b.fuseResult.score ?? 1),
  );

  let bestRejected: {
    queryUsed: string;
    candidateTitle: string;
    tokenScore: number;
  } | null = null;
  for (const candidate of candidates) {
    const candidateTitle = candidate.fuseResult.item.normalizedTitle;
    const tokenScore = token_sort_ratio(candidate.queryUsed, candidateTitle);
    if (tokenScore >= ENV.MIN_MATCHING_SCORE) {
      logger.debug(
        `Match | ${candidate.fuseResult.item.original.title}, Fuse ${candidate.fuseResult.score?.toFixed(3)}, Fuzz ${tokenScore}`,
      );
      return [candidate.fuseResult.item.original];
    }
    if (!bestRejected || tokenScore > bestRejected.tokenScore) {
      bestRejected = {
        queryUsed: candidate.queryUsed,
        candidateTitle,
        tokenScore,
      };
    }
  }

  throw new MatchingError(
    `Token-set score too low (${bestRejected?.tokenScore ?? 0}) | "${bestRejected?.queryUsed ?? ""}" -> "${bestRejected?.candidateTitle ?? ""}"`,
  );
}

function createSearchList(rawTitle: string, season?: number, year?: number) {
  const extractedTitle = extractTitle(rawTitle);
  const title = extractedTitle.title.trim();
  if (!title) return [];
  const searchTitles = [title];
  if (season) {
    searchTitles.push(
      `${title} ${season}`,
      `${title} Season ${season}`,
      `${title} ${season} Season`,
    );
  }
  if (year) {
    searchTitles.push(`${title} ${year}`);
  }
  if (season && year) {
    searchTitles.push(
      `${title} ${season} ${year}`,
      `${title} Season ${season} ${year}`,
    );
  }
  return searchTitles;
}
