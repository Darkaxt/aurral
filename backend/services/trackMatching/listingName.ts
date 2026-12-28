// Reads a listed file name once: its title, its artist and its place on the release, together.
// Every later step uses this result, and adds it to the tags with combineEvidence.

import { spelledOut, titleMatchText } from "./nativeMatcher.ts";
import { discFolderNumber } from "./titleText.ts";
import { getNormalizedText } from "../providers/metadataRanking.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";

type Names = readonly (string | null | undefined)[];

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
      copyNumber: index === 5,
    };
  }
  return null;
}

// Where a wanted title starts in a name that ends with it, the longest title first.
function wantedTitleStart(name: string, titles: Names) {
  const key = (title: string | null | undefined) => titleMatchText(spelledOut(title));
  const wanted = new Set(titles.map(key).filter(Boolean));
  if (!wanted.size) return -1;
  if (wanted.has(key(name))) return 0;
  for (const { index } of name.matchAll(/(?<=[\s\-._)\]])[^\s\-._)\]]/gu))
    if (wanted.has(key(name.slice(index)))) return index;
  return -1;
}

export const isWantedTitle = (title: string | null | undefined, titles: Names) =>
  wantedTitleStart(String(title || "").trim(), titles) === 0;

const LEADING_NUMBER = /^(?:\[?(\d{1,2})[-.](?=\d\d))?(\d{1,3})[\s\-._)\]]+/u;

// Takes the artist out of what stands before the title, so that "Archive - 03 - " and
// "03 - Archive - " both leave "03 - ". "2 Chainz" is tried whole before "2" counts as a number.
function takeArtist(front: string, artists: Names) {
  const key = (name: string | null | undefined) =>
    getNormalizedText(name) || String(name || "").trim();
  const known = new Set(artists.map(key).filter(Boolean));
  const parts = front.split(/(\s+[-–—]\s+)/u);
  const named = parts.slice(0, -1).filter((_, index) => index % 2 === 0);
  for (const [index, part] of named.entries())
    for (const number of ["", LEADING_NUMBER.exec(part)?.[0] ?? ""]) {
      const artist = part.slice(number.length).trim();
      if (!artist || !known.has(key(artist))) continue;
      const rest = [...parts];
      rest.splice(index * 2, number ? 1 : 2, ...(number ? [number] : []));
      const credited = isVariousArtistsCredit(artist) ? null : artist;
      return { artist: credited, matched: true, rest: rest.join("") };
    }
  const artist = named.find((part) => part.trim() && !/^[\d\s-]+$/u.test(part))?.trim() ?? null;
  return { artist, matched: false, rest: front };
}

// minipc fork: a name that ends with a wanted title keeps that title whole, with any dash or
// number in it. The artist and the patterns are read only from what stands before it.
function readWantedName(base: string, titles: Names, artists: Names) {
  const start = wantedTitleStart(base, titles);
  if (start < 0) return null;
  const title = base.slice(start);
  const front = base.slice(0, start);
  const { artist, matched, rest } = takeArtist(front, artists);
  const number = LEADING_NUMBER.exec(rest);
  // After the artist, a bare number belongs to the title: "Archive - 7 Rings" is not "Rings".
  const inTitle = matched && /^\d{1,3}\s+$/u.test(rest);
  if (!inTitle && (!rest || number?.[0] === rest)) {
    return {
      title,
      artist,
      matched,
      trackNumber: number ? Number(number[2]) : null,
      discNumber: number?.[1] ? Number(number[1]) : null,
      wanted: true,
    };
  }
  const read = matchListingTitlePattern(`${front}\0`);
  if (!read) return { title: base, trackNumber: null, discNumber: null };
  return read.title === "\0"
    ? { ...read, title, artist, matched, wanted: true }
    : { ...read, title: read.title.replace("\0", () => title) };
}

type ListedName = {
  title: string | null;
  // Who the name credits before a wanted title, and whether that is one of `artists`. A name
  // without a wanted title keeps "Artist - Title" in its title.
  artist: string | null;
  matched: boolean;
  trackNumber: number | null;
  discNumber?: number;
  // The title is one of `titles`, whole.
  wanted: boolean;
  // The track number is the "(2)" of "Night (2)".
  copyNumber: boolean;
};

// The album, when known, keeps a folder named for it from reading as a disc.
export function parseListingTitle(
  path: string | null | undefined,
  {
    album = null,
    titles = [],
    artists = [],
  }: { album?: string | null; titles?: Names; artists?: Names } = {},
): ListedName {
  const segments = String(path || "").split(/[\\/]/);
  const base = (segments.at(-1) ?? "").replace(/\.[^.]+$/, "").trim();
  const unread = { artist: null, matched: false, wanted: false, copyNumber: false };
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
  const { discNumber, ...read } = readWantedName(base, titles, artists) ??
    matchListingTitlePattern(base) ?? { title: base, trackNumber: null, discNumber: null };
  return { ...unread, ...read, ...listingDisc(segments, discNumber, album) };
}

// Every artist a release names, for reading its files.
export const manifestArtists = (release: {
  artistNames: Names;
  tracks: readonly { artists: Names; artistAliases: Names }[];
}) => [
  ...new Set(
    [
      ...release.artistNames,
      ...release.tracks.flatMap((track) => [...track.artists, ...track.artistAliases]),
    ]
      .map((name) => String(name || "").trim())
      .filter(Boolean),
  ),
];

type NamedEvidence = Pick<ListedName, "artist" | "matched" | "trackNumber" | "copyNumber"> & {
  discNumber?: number | null;
};

// The one place where a file name is added to what the tags or the source supplied. Track, disc
// and artist each keep their supplied value; the name fills only what is missing, and `fromName`
// lists what it filled. "Night (2)" is as often a second copy as track 2, so its number counts
// only in a whole folder.
export function combineEvidence(
  supplied: {
    trackNumber?: number | null;
    discNumber?: number | null;
    artists?: (string | null)[];
  },
  named: NamedEvidence,
  { wholeFolder = false } = {},
) {
  const fromName: ("trackNumber" | "discNumber" | "artists")[] = [];
  const pick = <Value>(
    field: (typeof fromName)[number],
    given: Value | null | undefined,
    listed: Value | null | undefined,
  ) => {
    if (given) return given;
    if (listed) fromName.push(field);
    return listed || null;
  };
  const listedTrack = named.copyNumber && !wholeFolder ? null : named.trackNumber;
  const listedArtists = named.artist && named.matched ? [named.artist] : null;
  return {
    trackNumber: pick("trackNumber", supplied.trackNumber, listedTrack),
    discNumber: pick("discNumber", supplied.discNumber, named.discNumber),
    artists:
      pick("artists", supplied.artists?.length ? supplied.artists : null, listedArtists) ?? [],
    fromName,
  };
}
