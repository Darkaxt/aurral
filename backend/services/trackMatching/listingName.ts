// Reads a listed file name once: its title, its artist and its place on the release, together.
// Every later step uses this result, and adds it to the tags with combineEvidence.

import { spelledOut, titleMatchText } from "./nativeMatcher.ts";
import { coreAlbumTitle, discFolderNumber } from "./titleText.ts";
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

const DISC_LABEL = /^(?:cd|dis[ck])\s*\d{1,2}$/iu;
// What names no performer on its own: numbers, "CD1", and a name still behind its number.
const NO_PERFORMER = /^(?:[\d\s.-]+$|(?:cd|dis[ck])\s*\d{1,2}$|0\d\s|\d{1,3}\s*[-._)\]])/iu;
const LEADING_NUMBER = /^(?:\[?(\d{1,2})[-.](?=\d\d))?(\d{1,3})[\s\-._)\]]+/u;

// Who a file name credits: nobody, a requested artist, or somebody else.
type Credit = "none" | "known" | "other";

const nameKey = (name: string | null | undefined) =>
  getNormalizedText(name) || String(name || "").trim();

// The credit of an artist that a caller split off itself. "CD1" is a disc, unless a requested
// artist has that name.
export function creditOf(
  artist: string | null | undefined,
  matched: boolean,
  artists: Names,
): Credit {
  if (!artist || isVariousArtistsCredit(artist)) return "none";
  const requested = artists.some((name) => nameKey(name) === nameKey(artist));
  if (!requested && DISC_LABEL.test(artist.trim())) return "none";
  return matched ? "known" : "other";
}

// Takes out of what stands before the title every part that `drop` names, and keeps the number
// written before it. A part is tried whole first, so "2 Chainz" is not track 2.
function takePart(front: string, drop: (part: string) => boolean) {
  const parts = front.split(/(\s+[-–—]\s+)/u);
  for (let index = 0; index < parts.length - 1; index += 2) {
    const part = parts[index] ?? "";
    for (const number of ["", LEADING_NUMBER.exec(part)?.[0] ?? ""]) {
      const name = part.slice(number.length).trim();
      if (!name || !drop(name)) continue;
      parts.splice(index, number ? 1 : 2, ...(number ? [number] : []));
      return { name, rest: parts.join("") };
    }
  }
  return null;
}

// Decides the credit once for all callers. "Various Artists" and the album's own title name
// nobody. Without a requested performer, as on a compilation, any performer is a known one.
function takeCredit(front: string, artists: Names | null, album: string | null | undefined) {
  if (!artists) return { artist: null, credit: "none" as Credit, rest: front };
  const known = new Set(
    artists
      .filter((name) => !isVariousArtistsCredit(name))
      .map(nameKey)
      .filter(Boolean),
  );
  const requested = takePart(front, (part) => known.has(nameKey(part)));
  let rest = requested?.rest ?? front;
  const albumKey = nameKey(coreAlbumTitle(album));
  const isLabel = (part: string) =>
    isVariousArtistsCredit(part) ||
    (/\D/u.test(part) && nameKey(coreAlbumTitle(part)) === albumKey);
  for (let label = takePart(rest, isLabel); label; label = takePart(rest, isLabel))
    rest = label.rest;
  if (requested) return { artist: requested.name, credit: "known" as Credit, rest };
  const performer = takePart(rest, (part) => !NO_PERFORMER.test(part));
  if (!performer) return { artist: null, credit: "none" as Credit, rest };
  const credit: Credit = known.size ? "other" : "known";
  return { artist: performer.name, credit, rest: performer.rest };
}

// minipc fork: a name that ends with a wanted title keeps that title whole, with any dash or
// number in it. The artist and the patterns are read only from what stands before it.
function readWantedName(
  base: string,
  titles: Names,
  artists: Names | null,
  album: string | null | undefined,
) {
  const start = wantedTitleStart(base, titles);
  if (start < 0) return null;
  const title = base.slice(start);
  const front = base.slice(0, start);
  const { rest, ...credited } = takeCredit(front, artists, album);
  const number = LEADING_NUMBER.exec(rest);
  // After the artist, a bare number belongs to the title: "Archive - 7 Rings" is not "Rings".
  const inTitle = rest !== front && /^\d{1,3}\s+$/u.test(rest);
  if (!inTitle && (!rest || number?.[0] === rest)) {
    return {
      title,
      ...credited,
      trackNumber: number ? Number(number[2]) : null,
      discNumber: number?.[1] ? Number(number[1]) : null,
      wanted: true,
    };
  }
  const read = matchListingTitlePattern(`${front}\0`);
  if (!read) return { title: base, trackNumber: null, discNumber: null };
  return read.title === "\0"
    ? { ...read, title, ...credited, wanted: true }
    : { ...read, title: read.title.replace("\0", () => title) };
}

type ListedName = {
  title: string | null;
  // Who the name credits before a wanted title. A name without a wanted title keeps
  // "Artist - Title" in its title.
  artist: string | null;
  credit: Credit;
  trackNumber: number | null;
  discNumber?: number;
  // The title is one of `titles`, whole.
  wanted: boolean;
  // The track number is the "(2)" of "Night (2)".
  copyNumber: boolean;
};

// The album, when known, keeps a folder named for it from reading as a disc. Without `artists` the
// name's credit is not read.
export function parseListingTitle(
  path: string | null | undefined,
  {
    album = null,
    titles = [],
    artists = null,
  }: { album?: string | null; titles?: Names; artists?: Names | null } = {},
): ListedName {
  const segments = String(path || "").split(/[\\/]/);
  const base = (segments.at(-1) ?? "").replace(/\.[^.]+$/, "").trim();
  const unread = {
    artist: null,
    credit: "none" as Credit,
    wanted: false,
    copyNumber: false,
  };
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
  const { discNumber, ...read } = readWantedName(base, titles, artists, album) ??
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

const creditedArtists = (
  { artist, credit }: Pick<ListedName, "artist" | "credit">,
  others: boolean,
) => (artist && (credit === "known" || (others && credit === "other")) ? [artist] : null);

type NamedEvidence = Pick<ListedName, "artist" | "credit" | "trackNumber" | "copyNumber"> & {
  discNumber?: number | null;
};

// The one place where a file name is added to what the tags or the source supplied. Track, disc
// and artist each keep their supplied value; the name fills only what is missing, and `fromName`
// lists what it filled. "Night (2)" is as often a second copy as track 2, so its number counts
// only in a whole folder. Another artist than the requested one is credited where `others` is set,
// so that it conflicts instead of counting as no artist.
export function combineEvidence(
  supplied: {
    trackNumber?: number | null;
    discNumber?: number | null;
    artists?: (string | null)[];
  },
  named: NamedEvidence,
  { wholeFolder = false, others = false } = {},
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
  const listedArtists = creditedArtists(named, others);
  return {
    trackNumber: pick("trackNumber", supplied.trackNumber, listedTrack),
    discNumber: pick("discNumber", supplied.discNumber, named.discNumber),
    artists:
      pick("artists", supplied.artists?.length ? supplied.artists : null, listedArtists) ?? [],
    fromName,
  };
}
