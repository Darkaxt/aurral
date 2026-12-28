import { lookupFailures, type FailureListener } from "../lookupFailures.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import {
  deezerGetArtistTopTrackList,
  deezerGetRelatedArtists,
  getDeezerArtist,
  musicbrainzSearchArtistsByTag,
} from "../apiClients/index.ts";
import createCache from "../apiClients/simpleCache.ts";
import { cachedArtistGuess, guessArtistMbid } from "../artistMatch.ts";
import { mapWithConcurrency } from "../discovery/helpers.ts";
import type { SourceHealth } from "../discovery/tasteProfile.ts";
import {
  getArtistByMbid,
  getCachedArtistByMbid,
  getGenreBySlug,
  isMetadataNotFoundError,
} from "../providers/metadataProvider.ts";
import {
  genreSlug,
  getLinkedDeezerArtistId,
  similarScoreToMatch,
  type NormalizedArtist,
} from "../providers/metadataMappers.ts";

export type MusicArtistRef = { name?: string | null; mbid?: string | number | null };

export const MUSIC_DATA_SOURCE = "listenbrainz";

const TAG_SEARCH_PAGE_SIZE = 100;
const RESOLVE_CONCURRENCY = 4;
const METADATA_GENRE_ARTISTS_CAP = 200;
const LISTED_GENRES_TTL_SECONDS = 60 * 60;
const LISTED_GENRES_MAX = 5000;

// A similar list names each artist's genres. Recommendations ask for the tags
// of artists a similar list just named, so those answers need no file of their own.
const listedGenres = createCache<string[]>(LISTED_GENRES_TTL_SECONDS, LISTED_GENRES_MAX);

type TagSearchArtist = Awaited<ReturnType<typeof musicbrainzSearchArtistsByTag>>["artists"][number];

const text = (value: unknown) => String(value ?? "").trim();

const normalizeMbid = (value: unknown) => {
  const mbid = text(value).toLowerCase();
  return UUID_REGEX.test(mbid) ? mbid : null;
};

const recordHealth = (health: SourceHealth | undefined, ok: boolean) => {
  if (!health) return;
  if (ok) health.success += 1;
  else health.failure += 1;
};

const resolveArtistMbid = async (artist: MusicArtistRef, onFailure?: (error: unknown) => void) => {
  const mbid = normalizeMbid(artist.mbid);
  if (mbid) return mbid;
  const name = text(artist.name);
  return name ? guessArtistMbid(name, { onFailure }) : null;
};

const searchTagArtists = async (
  tag: string,
  { limit = 50, offset = 0 }: { limit?: number; offset?: number } = {},
) => {
  const artists = [];
  let nextOffset = offset;
  let total = Infinity;
  while (artists.length < limit && nextOffset < total) {
    const page = await musicbrainzSearchArtistsByTag(tag, {
      limit: Math.min(TAG_SEARCH_PAGE_SIZE, limit - artists.length),
      offset: nextOffset,
    });
    total = page.total;
    if (page.nextOffset <= nextOffset) break;
    nextOffset = page.nextOffset;
    artists.push(...page.artists.map((artist: TagSearchArtist) => ({ ...artist, image: null })));
  }
  return { artists: artists.slice(0, limit), hasMore: nextOffset < total };
};

export const getTagArtists = async (
  tag: string,
  options?: Parameters<typeof searchTagArtists>[1] & FailureListener,
) => {
  const lookups = lookupFailures();
  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;
  const slug = genreSlug(tag);
  if (slug && offset < METADATA_GENRE_ARTISTS_CAP) {
    const genre = await getGenreBySlug(slug).catch(lookups.note);
    if (genre && genre.artists.length > 0) {
      const slice = genre.artists.slice(offset, offset + limit);
      return {
        artists: slice.map((artist) => ({
          mbid: artist.id,
          name: artist.name,
          image: artist.image,
        })),
        hasMore: offset + slice.length < genre.artists.length,
      };
    }
  }
  const searched = await searchTagArtists(tag, options).catch(lookups.note);
  lookups.tell(options?.onFailure, !searched?.artists.length);
  return searched ?? { artists: [], hasMore: false };
};

const resolveKnownArtistForSimilar = async (
  mbid: string | null,
  name: string,
  knownArtist?: NormalizedArtist | null,
) => {
  if (knownArtist !== undefined) return knownArtist;
  if (!mbid) return null;
  return (name ? getCachedArtistByMbid(mbid) : getArtistByMbid(mbid)).catch(() => null);
};

const getDeezerSimilarArtists = async (
  artist: MusicArtistRef,
  limit: number,
  knownArtist?: NormalizedArtist | null,
  noteFailure: (error: unknown) => null = () => null,
) => {
  const mbid = normalizeMbid(artist.mbid);
  const name = text(artist.name);
  const known = await resolveKnownArtistForSimilar(mbid, name, knownArtist);
  const deezerId =
    getLinkedDeezerArtistId(known?.links) ||
    (await getDeezerArtist(name || text(known?.name), { throwOnError: true }).catch(noteFailure))
      ?.id;
  const related =
    (await deezerGetRelatedArtists(deezerId ?? null, { limit }).catch(noteFailure)) ?? [];
  return related.map((entry, index) => ({
    mbid: cachedArtistGuess(entry.name),
    name: entry.name,
    match: 1 - index / related.length,
    image: entry.image,
  }));
};

export async function getSimilarArtists(
  artist: MusicArtistRef,
  {
    limit = 50,
    health,
    onFailure,
  }: { limit?: number; health?: SourceHealth } & FailureListener = {},
) {
  const lookups = lookupFailures();
  const mbid = normalizeMbid(artist.mbid) ?? cachedArtistGuess(text(artist.name));
  let known: NormalizedArtist | null | undefined;
  if (mbid) {
    known = await getArtistByMbid(mbid).catch(lookups.note);
    if (known?.similar.length) {
      recordHealth(health, true);
      for (const { id, genres } of known.similar) if (genres) listedGenres.set(id, genres);
      return known.similar.slice(0, limit).map((entry) => ({
        mbid: normalizeMbid(entry.id),
        name: entry.name,
        match: similarScoreToMatch(entry.score),
        image: entry.image,
      }));
    }
  }
  const related = await getDeezerSimilarArtists(artist, limit, known, lookups.note);
  lookups.tell(onFailure, related.length === 0);
  recordHealth(health, related.length > 0 || known != null);
  return related;
}

export async function getArtistTagLists(
  artists: MusicArtistRef[],
  {
    health,
    onFailure,
  }: { health?: SourceHealth; onFailure?: (error: unknown, index: number) => void } = {},
) {
  const mbids = await mapWithConcurrency(artists, RESOLVE_CONCURRENCY, (artist, index) =>
    resolveArtistMbid(artist, (error) => onFailure?.(error, index)),
  );
  const unique = [...new Set(mbids.flatMap((mbid) => (mbid ? [mbid] : [])))];
  const fetched = new Map<string, { name: string; count: number }[]>();
  await mapWithConcurrency(unique, RESOLVE_CONCURRENCY, async (mbid) => {
    try {
      const genres = listedGenres.get(mbid) ?? (await getArtistByMbid(mbid)).genres;
      recordHealth(health, true);
      fetched.set(
        mbid,
        genres.map((name) => ({ name: name.toLowerCase(), count: 100 })),
      );
    } catch (error) {
      recordHealth(health, false);
      fetched.set(mbid, []);
      if (!isMetadataNotFoundError(error))
        mbids.forEach((entry, index) => entry === mbid && onFailure?.(error, index));
    }
  });
  return mbids.map((mbid) => (mbid && fetched.get(mbid)) || []);
}

export const getArtistTopTracks = async (
  artist: MusicArtistRef,
  { limit = 25, onFailure }: { limit?: number } & FailureListener = {},
) => {
  const lookups = lookupFailures();
  const mbid = normalizeMbid(artist.mbid);
  const known = mbid ? await getArtistByMbid(mbid).catch(lookups.note) : null;
  if (known?.topTracks.length) {
    const albumsById = new Map(known.albums.map((album) => [album.id, album.title]));
    return known.topTracks.slice(0, limit).map((track) => ({
      name: track.title,
      albumName: (track.albumId && albumsById.get(track.albumId)) || null,
      albumMbid: track.albumId || null,
      mbid: track.recordingId || null,
      durationMs: track.durationMs,
      popularity: track.listeners,
    }));
  }
  const name = text(artist.name) || text(known?.name);
  const deezerArtistId = getLinkedDeezerArtistId(known?.links);
  const tracks = name
    ? await deezerGetArtistTopTrackList(name, { limit, deezerArtistId }).catch(lookups.note)
    : null;
  lookups.tell(onFailure, !tracks?.length);
  return tracks ?? [];
};
