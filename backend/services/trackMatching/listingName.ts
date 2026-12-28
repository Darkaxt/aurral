// Reads a listed file name once: its title and its place on the release, together. Every later
// step uses this result; none reads the name again for one half of it.

import { spelledOut, titleMatchText } from "./nativeMatcher.ts";
import { discFolderNumber } from "./titleText.ts";

type Titles = readonly (string | null | undefined)[];

function listingDisc(segments: string[], encoded: number | null, album: string | null | undefined) {
  const disc = encoded ?? discFolderNumber(segments.at(-2), { album });
  return typeof disc === "number" && Number.isInteger(disc) && disc > 0 ? { discNumber: disc } : {};
}

const LISTING_TITLE_PATTERNS = [
  /^(\d{1,2})-(\d{1,3})(?:\s*[-.]\s*|\s+)(.+)$/u,
  /^.+?\s+-\s+CD(\d{1,2})\s+-\s+(\d{1,3})\s+(.+)$/iu,
  /^\[(\d{1,2})\.(\d{1,3})\]\s*(.+)$/u,
  /^.+?\s+-\s+(\d{1,3})\s+-\s+(.+)$/u,
  /^(\d{1,3})[. -]+(.+)$/u,
  /^(.+?)\s+\((\d{1,3})\)$/u,
];

function matchListingTitlePattern(base: string) {
  for (const [index, pattern] of LISTING_TITLE_PATTERNS.entries()) {
    const match = pattern.exec(base);
    if (!match) continue;
    const title = (index === 5 ? match[1] : match.at(-1)) ?? "";
    const rawTrackNumber = index < 3 || index === 5 ? match[2] : match[1];
    const trackNumber = Number(rawTrackNumber);
    return {
      title: title.trim(),
      trackNumber: Number.isFinite(trackNumber) ? trackNumber : null,
      discNumber: index < 3 ? Number(match[1]) : null,
    };
  }
  return null;
}

// Where a wanted title starts in a name that ends with it, the longest title first.
function wantedTitleStart(name: string, titles: Titles) {
  const key = (title: string | null | undefined) => titleMatchText(spelledOut(title));
  const wanted = new Set(titles.map(key).filter(Boolean));
  if (!wanted.size) return -1;
  if (wanted.has(key(name))) return 0;
  for (const { index } of name.matchAll(/(?<=[\s\-._)\]])[^\s\-._)\]]/gu))
    if (wanted.has(key(name.slice(index)))) return index;
  return -1;
}

export const isWantedTitle = (title: string | null | undefined, titles: Titles) =>
  wantedTitleStart(String(title || "").trim(), titles) === 0;

const LEADING_NUMBER = /^(?:\[?(\d{1,2})[-.](?=\d\d))?(\d{1,3})[\s\-._)\]]+$/u;

// minipc fork: a name that ends with a wanted title keeps that title whole, with any dash or
// number in it. The patterns read only what stands before it.
function readWantedName(base: string, titles: Titles) {
  const start = wantedTitleStart(base, titles);
  if (start < 0) return null;
  const title = base.slice(start);
  const front = base.slice(0, start);
  const number = LEADING_NUMBER.exec(front);
  if (!front || number) {
    return {
      title,
      trackNumber: number ? Number(number[2]) : null,
      discNumber: number?.[1] ? Number(number[1]) : null,
      wanted: true,
      titleOnly: true,
    };
  }
  const matched = matchListingTitlePattern(`${front}\0`);
  if (!matched) return { title: base, trackNumber: null, discNumber: null, wanted: false };
  return {
    ...matched,
    title: matched.title.replace("\0", () => title),
    wanted: matched.title === "\0",
  };
}

type ListedName = {
  title: string | null;
  trackNumber: number | null;
  discNumber?: number;
  // The title is one of `titles`, whole.
  wanted: boolean;
  // Nothing but a number stands before that title, so the name credits no artist.
  titleOnly: boolean;
};

// The album, when known, keeps a folder named for it from reading as a disc.
export function parseListingTitle(
  path: string | null | undefined,
  { album = null, titles = [] }: { album?: string | null; titles?: Titles } = {},
): ListedName {
  const segments = String(path || "").split(/[\\/]/);
  const base = (segments.at(-1) ?? "").replace(/\.[^.]+$/, "").trim();
  const unread = { wanted: false, titleOnly: false };
  if (/^\d{1,3}$/u.test(base)) {
    return {
      ...unread,
      title: null,
      trackNumber: Number(base),
      ...listingDisc(segments, null, album),
    };
  }
  const placeholder = /^(?:audio\s*)?track\s*(\d{1,3})$/iu.exec(base);
  if (placeholder) {
    return {
      ...unread,
      title: base,
      trackNumber: Number(placeholder[1]),
      ...listingDisc(segments, null, album),
    };
  }
  const { discNumber, ...read } = readWantedName(base, titles) ??
    matchListingTitlePattern(base) ?? { title: base, trackNumber: null, discNumber: null };
  return { ...unread, ...read, ...listingDisc(segments, discNumber, album) };
}

// "Night (2)" is as often a second copy as track 2, so for a single song it is no position.
export function listedPosition(listed: ListedName, name: string) {
  const copy = !listed.wanted && /\(\d{1,3}\)$/u.test(name.replace(/\.[^.]+$/, "").trim());
  return {
    trackNumber: copy ? null : listed.trackNumber,
    discNumber: listed.discNumber ?? null,
  };
}
