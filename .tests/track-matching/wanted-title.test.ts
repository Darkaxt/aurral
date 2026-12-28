// A wanted title that holds a dash and a number is read whole at every place that takes the
// artist off a name; the ordinary "Artist - Title" names go on splitting.

import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { audioMetadata } from "../download/fixtures.ts";
import { requireFixture } from "../playlists/fixtures.ts";
import { selectSoulseekAlbumFolder } from "../../backend/services/albumReleaseSearch.ts";
import {
  buildSourceCandidates,
  evaluateTrackCandidates,
  POST_DOWNLOAD_DECISIONS,
  usableEvaluationEntries,
  validateDownloadedTrackFile,
} from "../../backend/services/trackMatching/index.ts";
import {
  combineEvidence,
  isWantedTitle,
  parseListingTitle,
} from "../../backend/services/trackMatching/listingName.ts";
import { hasSoulseekMatches } from "../../backend/services/trackMatching/decisionEngine.ts";
import { downloadedFileEvidence } from "../../backend/services/trackMatching/postDownloadValidator.ts";
import { soulseekEntries } from "../../backend/services/trackMatching/providers/soulseekProvider.ts";
import {
  parseYoutubeTitle,
  readYoutubeFile,
} from "../../backend/services/trackMatching/youtubeEvidence.ts";

const LONG = "Archive - 12 - Night";
const ARTISTS = ["Archive", "Composer"];
const PREFIXES = [
  ["", null, null],
  ["03 - ", 3, null],
  ["03. ", 3, null],
  ["03 ", 3, null],
  ["1-03 ", 3, 1],
] as const;

const namesOnlyTitle = (name: string) => PREFIXES.some(([prefix]) => name === `${prefix}${LONG}`);

// [artist, wanted title, file name, track number]
const NAMES: [string, string, string, number | null][] = [
  ...ARTISTS.flatMap((artist) =>
    PREFIXES.map(([prefix, number]): [string, string, string, number | null] => [
      artist,
      LONG,
      `${prefix}${LONG}`,
      number,
    ]),
  ),
  ["Composer", LONG, `Composer - ${LONG}`, null],
  ["Composer", LONG, `03 - Composer - ${LONG}`, 3],
  ["Archive", LONG, `Archive - 03 - ${LONG}`, 3],
  ["Archive", "Night", "Archive - 03 - Night", 3],
  ["Archive", "Night", "Archive - Night", null],
  ["Archive", "Night", "03 - Archive - Night", 3],
  ["Archive", "Night", "12 - Night", 12],
  ["Archive", "12 - Night", "12 - Night", null],
  ["Archive", "99 Problems", "04-99 Problems", 4],
];

test("the shared rule reads a wanted title whole, and nothing else", () => {
  for (const [prefix, trackNumber, discNumber] of PREFIXES) {
    const listed = parseListingTitle(`${prefix}${LONG}.flac`, { titles: [LONG] });
    assert.deepEqual(
      { discNumber: null, ...listed },
      {
        title: LONG,
        artist: null,
        credit: "none",
        trackNumber,
        discNumber,
        wanted: true,
        copyNumber: false,
      },
    );
  }
  const read = (name: string, ...titles: (string | null)[]) => parseListingTitle(name, { titles });
  for (const name of ["Archive - Night", "Composer - Night", "Silent Night", ""])
    assert.equal(read(name, "Night").wanted, false, name);
  assert.equal(read(LONG, null, "").wanted, false);
  assert.equal(read("03 Day and 12 - Night", "Day & 12 - Night").trackNumber, 3);
});

type Validation = NonNullable<Parameters<typeof validateDownloadedTrackFile>[0]>;

type Tags = NonNullable<NonNullable<Parameters<typeof audioMetadata>[0]>["common"]>;

const validate = (
  request: Validation["request"],
  name: string,
  title?: string,
  album?: string,
  tags: Tags = {},
) =>
  validateDownloadedTrackFile({
    request,
    filePath: `/staging/${name}.flac`,
    source: "soulseek",
    options: {
      parseFile: async () =>
        audioMetadata({
          common: { title, album, artist: String(request?.artistName), ...tags },
          format: {
            duration: 200,
            lossless: true,
            bitrate: 900000,
            sampleRate: 44100,
            bitsPerSample: 16,
          },
        }),
    },
  });

const collected = (artist: string, titles: string[]) => ({
  releaseMbid: "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11",
  releaseGroupMbid: "1e0eee38-a9f6-49bf-84d0-45d0b2a5a4d1",
  title: "Collected",
  artistNames: [artist],
  compilation: false,
  secondaryTypes: [],
  tracks: titles.map((title, index) => ({
    title,
    artists: [artist],
    artistAliases: [],
    durationMs: 200000 + index * 10000,
    trackNumber: index === 0 ? 3 : index,
    discNumber: 1,
    recordingMbid: null,
    recordingMbidAliases: [],
    pressingDurationsMs: [],
  })),
});

const pickFolder = (
  artist: string,
  manifest: ReturnType<typeof collected>,
  names: string[],
  directory = `Music\\${artist}\\Collected`,
) =>
  selectSoulseekAlbumFolder(
    names.map((name, index) => ({
      user: "peer",
      file: `${directory}\\${name}.flac`,
      length: 200 + index * 10,
      size: 3e7,
      bitRate: 1000,
      slots: 1,
    })),
    manifest.tracks.map((track, index) => ({ id: `job-${index}`, trackName: track.title })),
    { manifest },
  ).selected;

// [file name, whether it is "Rings", whether it is "7 Rings", track number]
const RINGS: [string, boolean, boolean, number | null][] = [
  ["03 - 7 Rings", false, true, 3],
  ["03 7 Rings", false, true, 3],
  ["1-03 7 Rings", false, true, 3],
  ["1-03 - 7 Rings", false, true, 3],
  ["Archive - 7 Rings", false, true, null],
  ["03 - Archive - 7 Rings", false, true, 3],
  ["Archive - 03 - 7 Rings", false, true, 3],
  ["03 - Rings", true, false, 3],
  ["03 Rings", true, false, 3],
  ["1-03 Rings", true, false, 3],
  ["Archive - Rings", true, false, null],
  ["Archive - 03 - Rings", true, false, 3],
];

test("a leading number is taken once per file name, at every place", async () => {
  assert.equal(isWantedTitle("7 Rings", ["Rings"]), false);
  assert.equal(isWantedTitle("7 Rings", ["7 Rings"]), true);
  for (const [name, isRings, isSevenRings, trackNumber] of RINGS)
    for (const [trackName, fits] of [
      ["Rings", isRings],
      ["7 Rings", isSevenRings],
    ] as const) {
      const label = `${name} for ${trackName}`;
      const request = {
        artistName: "Archive",
        trackName,
        albumName: "Collected",
        artistAliases: [],
        durationMs: 200000,
      };
      const file = `Archive\\Collected\\${name}.flac`;
      const single = await buildSourceCandidates({
        source: "soulseek",
        results: [{ user: "u", file, size: 3e7, bitrate: 900, length: 200 }],
        request,
      });
      assert.equal(usableEvaluationEntries(single).length, fits ? 1 : 0, label);
      assert.equal(single.evaluations[0]?.candidate.trackNumber ?? null, trackNumber, label);
      const general = await evaluateTrackCandidates({
        source: "usenet",
        candidates: [{ file: `${name}.flac` }],
        request,
      });
      const similarity = requireFixture(general.evaluations[0]).titleSimilarity;
      assert.equal(similarity === 1, fits, `${label}: ${similarity}`);
      assert.equal(general.evaluations[0]?.candidate.trackNumber ?? null, trackNumber, label);
      const manifest = collected("Archive", [trackName, "Second Song", "Third Song"]);
      const folder = pickFolder("Archive", manifest, [name, "Second Song", "Third Song"]);
      assert.equal(folder?.files.length === 3, fits, `${label}: folder`);

      const real = isSevenRings ? "7 Rings" : "Rings";
      const verified = async (title?: string) =>
        (await validate(request, name, title)).decision === POST_DOWNLOAD_DECISIONS.VERIFIED;
      assert.equal(await verified(real), fits, `${label}: tagged`);
      if (!fits) assert.equal(await verified(), false, `${label}: untagged`);
      // A wrong tag does not cover for a file name that names the other song.
      if (!fits && name.includes(" - "))
        assert.equal(await verified(trackName), false, `${label}: wrong tag`);
    }
});

// Album: "Night", "Second Song", "Night (Reprise)". A name puts "Night" on its own track or on another.
const ON_ALBUM: [string, number | null, number | null][] = [
  ["Night", null, null],
  ["01 - Night", 1, null],
  ["01 Night", 1, null],
  ["1-01 Night", 1, 1],
  ["Archive - Night", null, null],
  ["Archive - 01 - Night", 1, null],
  ["01 - Archive - Night", 1, null],
  ["Night (3)", null, null],
  ["03 - Night", 3, null],
  ["03 Night", 3, null],
  ["1-03 Night", 3, 1],
  ["Archive - 03 - Night", 3, null],
  ["03 - Archive - Night", 3, null],
  ["1-03 - Archive - Night", 3, 1],
];

test("title and position stay together, so a name on another track of the album is rejected", async () => {
  const titles = ["Night", "Second Song", "Night (Reprise)"];
  const request = {
    artistName: "Archive",
    trackName: "Night",
    albumName: "Collected",
    artistAliases: [],
    trackNumber: 1,
    albumTrackTitles: titles,
    albumTrackCount: 3,
    durationMs: 200000,
  };
  for (const [name, trackNumber, discNumber] of ON_ALBUM) {
    const fits = trackNumber !== 3;
    const results = [name, "02 - Second Song", "Closing"].map((file) => ({
      user: "u",
      file: `Archive\\Collected\\${file}.flac`,
      size: 3e7,
      bitrate: 900,
      length: 200,
    }));
    const [entry] = soulseekEntries(results, request);
    const { candidate } = requireFixture(entry);
    assert.deepEqual(
      [candidate.filenameTitle, candidate.trackNumber, candidate.discNumber],
      ["Night", trackNumber, discNumber],
      name,
    );
    const general = await evaluateTrackCandidates({
      source: "usenet",
      candidates: [{ file: `Archive/CD2/${name}.flac` }],
      request,
    });
    const { candidate: other } = requireFixture(general.evaluations[0]);
    assert.deepEqual(
      [other.filenameTitle, other.trackNumber, other.discNumber],
      ["Night", trackNumber, discNumber ?? 2],
      `${name}: general path`,
    );
    const early = hasSoulseekMatches(request, soulseekEntries(results, request), () => true, 1);
    assert.equal(early, fits, `${name}: early search`);
    const full = await buildSourceCandidates({ source: "soulseek", results, request });
    const usable = usableEvaluationEntries(full).map((found) => found.candidate?.raw.file);
    assert.equal(
      usable.some((file) => file === results[0]?.file),
      fits,
      `${name}: full search`,
    );

    const manifest = collected("Archive", titles);
    manifest.tracks.forEach((track, index) => (track.trackNumber = index + 1));
    const folder = pickFolder("Archive", manifest, [name, "02 - Second Song", "Night (Reprise)"]);
    const forNight = folder?.files.find((file) => file.jobId === "job-0")?.file;
    // Upstream reads "(3)" as the place in a whole folder; for a single song it may be a copy.
    const placed = fits && name !== "Night (3)";
    assert.equal(Boolean(forNight?.endsWith(`\\${name}.flac`)), placed, `${name}: album folder`);

    const outcome = await validate(request, name, "Night", "Collected");
    assert.equal(
      outcome.decision === POST_DOWNLOAD_DECISIONS.VERIFIED,
      fits,
      `${name}: after the download`,
    );
  }
});

// How a name may write its number, and what each order makes of it. Every name is "Night".
const NUMBERS: Record<string, string[]> = {
  none: [""],
  "3": ["03 - ", "03. ", "03 "],
  "2-03": ["2-03 - ", "2-03 "],
};
const ORDERS: [string, (number: string) => string, string[]][] = [
  ["title only", (number) => `${number}Night`, []],
  ["number first", (number) => `${number}Archive - Night`, ["Archive"]],
  ["artist first", (number) => `Archive - ${number}Night`, ["Archive"]],
];

// [number in the name, track tag, disc tag, track, disc, whether it can be the album's track 1]
// Track 3 of the first disc is "Night (Reprise)"; a later disc counts from 1 again.
const TAGGED: [string, number | null, number | null, number | null, number | null, boolean][] = [
  ["none", null, null, null, null, true],
  ["none", null, 1, null, 1, true],
  ["none", null, 2, null, 2, true],
  ["none", 1, null, 1, null, true],
  ["none", 1, 1, 1, 1, true],
  ["none", 1, 2, 1, 2, true],
  ["none", 3, null, 3, null, false],
  ["3", null, null, 3, null, false],
  ["3", null, 1, 3, 1, false],
  ["3", null, 2, 3, 2, true],
  ["3", 1, null, 1, null, true],
  ["3", 1, 1, 1, 1, true],
  ["3", 1, 2, 1, 2, true],
  ["2-03", null, null, 3, 2, true],
  ["2-03", null, 1, 3, 1, false],
  ["2-03", null, 2, 3, 2, true],
  ["2-03", 1, null, 1, 2, true],
  ["2-03", 1, 1, 1, 1, true],
  ["2-03", 1, 2, 1, 2, true],
];

const NIGHT = {
  artistName: "Archive",
  trackName: "Night",
  albumName: "Collected",
  artistAliases: [],
  trackNumber: 1,
  albumTrackTitles: ["Night", "Second Song", "Night (Reprise)"],
  albumTrackCount: 3,
  durationMs: 200000,
};

test("tags keep their track, disc and artist, and the name fills only what is missing", async () => {
  for (const [form, trackTag, discTag, trackNumber, discNumber, fits] of TAGGED)
    for (const number of requireFixture(NUMBERS[form]))
      for (const [order, write, artists] of ORDERS) {
        const name = write(number);
        // "Archive - 03 Night" is its own case below.
        if (name === "Archive - 03 Night") continue;
        const label = `${name} (${order}), tags ${discTag}/${trackTag}`;
        const tags = { trackNumber: trackTag ?? undefined, discNumber: discTag ?? undefined };
        const expected = [trackNumber, discNumber, artists];

        const results = [{ user: "u", file: `Shared\\Archive\\Collected\\${name}.flac`, ...tags }];
        const listing = results.map((entry) => ({
          ...entry,
          size: 3e7,
          bitrate: 900,
          length: 200,
        }));
        const [entry] = soulseekEntries(listing, NIGHT);
        const early = requireFixture(entry).candidate;
        assert.deepEqual([early.trackNumber, early.discNumber, early.artists], expected, label);
        assert.equal(
          hasSoulseekMatches(NIGHT, soulseekEntries(listing, NIGHT), () => true, 1),
          fits,
          `${label}: early search`,
        );
        const full = await buildSourceCandidates({
          source: "soulseek",
          results: listing,
          request: NIGHT,
        });
        const found = requireFixture(full.evaluations[0]).candidate;
        assert.deepEqual([found.trackNumber, found.discNumber, found.artists], expected, label);
        assert.equal(usableEvaluationEntries(full).length, fits ? 1 : 0, `${label}: full search`);

        const general = await evaluateTrackCandidates({
          source: "usenet",
          candidates: [{ file: `${name}.flac`, ...tags }],
          request: NIGHT,
        });
        const { candidate } = requireFixture(general.evaluations[0]);
        assert.deepEqual(
          [candidate.trackNumber, candidate.discNumber, candidate.artists],
          expected,
          `${label}: general path`,
        );
        assert.equal(candidate.filenameTitle, "Night", `${label}: general path`);

        // The album folder after its download. Here and below the artist is the tags' alone: a
        // name must not confirm a file as if it were tagged.
        const evidence = downloadedFileEvidence(
          `/staging/${name}.flac`,
          audioMetadata({ common: tags }),
          { album: "Collected", titles: NIGHT.albumTrackTitles, artists: ["Archive"] },
        );
        assert.deepEqual(
          [evidence.title, evidence.trackNumber, evidence.discNumber, evidence.artists],
          ["Night", trackNumber, discNumber, []],
          `${label}: album folder`,
        );

        const outcome = await validate(NIGHT, name, "Night", "Collected", tags);
        assert.equal(
          outcome.decision === POST_DOWNLOAD_DECISIONS.VERIFIED,
          fits,
          `${label}: after the download`,
        );
      }
});

test("after the artist, a bare number stays in the title at every stage", async () => {
  const name = "Archive - 03 Night";
  const listed = parseListingTitle(name, { titles: ["Night"], artists: ["Archive"] });
  assert.deepEqual([listed.title, listed.trackNumber, listed.wanted], [name, null, false]);
  const results = [
    { user: "u", file: `Archive\\Collected\\${name}.flac`, size: 3e7, bitrate: 900, length: 200 },
  ];
  assert.equal(
    hasSoulseekMatches(NIGHT, soulseekEntries(results, NIGHT), () => true, 1),
    false,
  );
  const full = await buildSourceCandidates({ source: "soulseek", results, request: NIGHT });
  assert.equal(usableEvaluationEntries(full).length, 0);
  const general = await evaluateTrackCandidates({
    source: "usenet",
    candidates: [{ file: `${name}.flac` }],
    request: NIGHT,
  });
  const { candidate, decision } = requireFixture(general.evaluations[0]);
  assert.deepEqual(
    [candidate.filenameTitle, candidate.artists, decision],
    ["03 Night", ["Archive"], "reject"],
  );
  const outcome = await validate(NIGHT, name, "Night", "Collected");
  assert.notEqual(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("the result says what came from the name, and a tagged artist stays", () => {
  const listed = parseListingTitle("2-03 - Archive - Night.flac", {
    titles: ["Night"],
    artists: ["Archive"],
  });
  assert.deepEqual(combineEvidence({}, listed), {
    trackNumber: 3,
    discNumber: 2,
    artists: ["Archive"],
    fromName: ["trackNumber", "discNumber", "artists"],
  });
  assert.deepEqual(combineEvidence({ discNumber: 1, artists: ["Composer"] }, listed), {
    trackNumber: 3,
    discNumber: 1,
    artists: ["Composer"],
    fromName: ["trackNumber"],
  });
});

test("an artist is credited in either order, and one second of difference gets one verdict", async () => {
  const decisions = [];
  for (const name of ["01 - Archive - Night", "Archive - 01 - Night"]) {
    const { evaluations } = await evaluateTrackCandidates({
      source: "usenet",
      candidates: [{ file: `${name}.flac`, durationMs: 199000 }],
      request: NIGHT,
    });
    const { candidate, decision } = requireFixture(evaluations[0]);
    assert.deepEqual(candidate.artists, ["Archive"], name);
    decisions.push(decision);

    // The folder does not name the artist, so only the file names can.
    const manifest = collected("Archive", NIGHT.albumTrackTitles);
    manifest.tracks.forEach((track, index) => (track.trackNumber = index + 1));
    const others = ["02 - Archive - Second Song", "03 - Archive - Night (Reprise)"];
    const folder = pickFolder("Archive", manifest, [name, ...others], "Shared\\Collected");
    assert.equal(folder?.files.length, 3, `${name}: album folder`);
  }
  assert.deepEqual(decisions, ["verify", "verify"]);
});

test("an artist that starts with a number is no track number", () => {
  for (const [artist, name, trackNumber] of [
    ["2 Chainz", "2 Chainz - Night", null],
    ["2 Chainz", "03 - 2 Chainz - Night", 3],
    ["2 Chainz", "2 Chainz - 03 - Night", 3],
    ["311", "311 - Night", null],
    ["311", "311 - 03 - Night", 3],
    ["Archive", "2 Archive - Night", 2],
    // "Various Artists" credits nobody.
    ["Various Artists", "03 - Various Artists - Night", 3],
    ["Various Artists", "Various Artists - 03 - Night", 3],
  ] as const) {
    const listed = parseListingTitle(name, { titles: ["Night"], artists: [artist] });
    assert.deepEqual(
      [listed.title, listed.artist, listed.trackNumber],
      ["Night", artist === "Various Artists" ? null : artist, trackNumber],
      name,
    );
  }
});

// Who a name credits, for each request. "conflict" is another artist, "missing" nobody.
const CREDITS: [string, string, "named" | "missing" | "conflict"][] = [
  ["Various Artists", "Various Artists", "missing"],
  ["Various Artists", "Somebody", "named"],
  ["Various Artists", "", "missing"],
  ["Archive", "Somebody", "conflict"],
  ["Archive", "Archive", "named"],
  ["Archive", "Various Artists", "missing"],
  ["Archive", "Collected", "missing"],
  ["Archive", "", "missing"],
];

test("a name credits nobody, the requested artist or somebody else, in either order", async () => {
  for (const [artistName, credit, outcome] of CREDITS)
    for (const name of credit
      ? [
          `01 - ${credit} - Night`,
          `01. ${credit} - Night`,
          `${credit} - 01 - Night`,
          `${credit} - Night`,
        ]
      : ["01 - Night", "Night"]) {
      const label = `${name} for ${artistName}`;
      const request = {
        artistName,
        trackName: "Night",
        albumName: "Collected",
        artistAliases: [],
        durationMs: 200000,
      };
      const artists = outcome === "named" ? [credit] : [];
      const results = (folder: string) => [
        { user: "u", file: `${folder}\\${name}.flac`, size: 3e7, bitrate: 900, length: 200 },
      ];
      // An upgrade takes no candidate that nothing but its title speaks for.
      for (const upgrade of [false, true]) {
        const found = [...soulseekEntries(results("Shared"), request, { upgrade })];
        const offered = outcome !== "missing" || !upgrade;
        assert.equal(found.length, offered ? 1 : 0, `${label}: upgrade ${upgrade}`);
        if (!offered) continue;
        const { candidate, folder } = requireFixture(found[0]);
        assert.deepEqual([candidate.filenameTitle, candidate.artists], ["Night", artists], label);
        assert.equal(folder.artistContradicted, outcome === "conflict", label);
        assert.equal(folder.titleOnly, outcome === "missing", label);
      }
      // A folder that names the artist vouches for a guest's name.
      const [vouched] = soulseekEntries(results(`${artistName}\\Collected`), request);
      assert.equal(requireFixture(vouched).folder.artistContradicted, false, `${label}: vouched`);

      for (const supplied of [{}, { title: "Night" }]) {
        const general = await evaluateTrackCandidates({
          source: "usenet",
          candidates: [{ file: `${name}.flac`, durationMs: 200000, ...supplied }],
          request,
        });
        const { decision, contradictions } = requireFixture(general.evaluations[0]);
        // Without a requested performer there is no artist to agree with, so a file is checked.
        const fits = artistName === "Various Artists" ? "verify" : "accept";
        const expected = outcome === "conflict" ? ["reject", ["artist"]] : [fits, []];
        assert.deepEqual([decision, contradictions], expected, `${label}: general path`);
      }

      const evidence = (artist?: string) =>
        downloadedFileEvidence(`/staging/${name}.flac`, audioMetadata({ common: { artist } }), {
          album: "Collected",
          titles: ["Night"],
          artists: [artistName],
        });
      const conflicting = outcome === "conflict" ? [credit] : [];
      assert.deepEqual(evidence().artists, conflicting, `${label}: album file`);
      assert.deepEqual(evidence("Tagged").artists, ["Tagged"], `${label}: tagged album file`);
      if (outcome === "conflict") {
        const checked = await validate(request, name, "Night", "Collected", { artist: undefined });
        assert.notEqual(checked.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, `${label}: downloaded`);
      }
    }
});

test("a disc label credits nobody, unless a requested artist has that name", () => {
  const read = (artistName: string, name: string, upgrade = false) => {
    const request = { artistName, trackName: "Night", albumName: "Collected", durationMs: 200000 };
    const file = `Shared\\${name}.flac`;
    const results = [{ user: "u", file, size: 3e7, bitrate: 900, length: 200 }];
    const [entry] = soulseekEntries(results, { ...request, artistAliases: [] }, { upgrade });
    if (!entry) return null;
    const { candidate, folder } = entry;
    const { artistContradicted, titleOnly } = folder;
    return [
      candidate.filenameTitle,
      candidate.trackNumber,
      candidate.artists,
      artistContradicted,
      titleOnly,
    ];
  };
  for (const artistName of ["Various Artists", "Archive"])
    for (const name of [
      "01 - Night",
      "01 - CD1 - Night",
      "CD1 - 01 - Night",
      "01 - Disc 2 - Night",
    ]) {
      const label = `${name} for ${artistName}`;
      assert.deepEqual(read(artistName, name), ["Night", 1, [], false, true], label);
      assert.equal(read(artistName, name, true), null, `${label}: upgrade`);
    }
  for (const name of ["01 - CD1 - Night", "CD1 - 01 - Night"])
    assert.deepEqual(read("CD1", name, true), ["Night", 1, ["CD1"], false, false], name);

  // A compilation's folder takes any performer in front of the title, but not the disc.
  const titles = ["Night", "Second Song", "Third Song"];
  const manifest = { ...collected("Archive", titles), compilation: true };
  manifest.tracks.forEach((track, index) => (track.trackNumber = index + 1));
  const names = titles.map((title, index) => `0${index + 1} - CD1 - ${title}`);
  assert.equal(pickFolder("Archive", manifest, names, "Shared\\Collected")?.files.length, 3);
});

test("a guest beside the requested artist is no conflict in either order", async () => {
  for (const name of ["01 - Archive feat. Guest - Night", "Archive feat. Guest - 01 - Night"]) {
    const general = await evaluateTrackCandidates({
      source: "usenet",
      candidates: [{ file: `${name}.flac`, durationMs: 200000 }],
      request: NIGHT,
    });
    assert.equal(general.evaluations[0]?.decision, "accept", name);
  }
});

test("an album folder rejects another artist's name unless the folder names the artist", () => {
  const titles = ["Night", "Second Song", "Third Song"];
  const manifest = collected("Archive", titles);
  manifest.tracks.forEach((track, index) => (track.trackNumber = index + 1));
  for (const write of [
    (title: string, index: number) => `0${index + 1} - Somebody - ${title}`,
    (title: string, index: number) => `Somebody - 0${index + 1} - ${title}`,
  ]) {
    const names = titles.map(write);
    assert.equal(pickFolder("Archive", manifest, names, "Shared\\Collected"), null, names[0]);
    assert.equal(pickFolder("Archive", manifest, names)?.files.length, 3, names[0]);
  }
});

test("a file named only 7 Rings is that song when the album has it, else track 7", () => {
  const parse = (titles: string[]) => {
    const { title, trackNumber } = parseListingTitle("7 Rings.flac", { titles });
    return [title, trackNumber];
  };
  assert.deepEqual(parse(["Rings", "7 Rings"]), ["7 Rings", null]);
  assert.deepEqual(parse(["Rings"]), ["Rings", 7]);
});

test("a single-track search and the general file-name path read the title whole", async () => {
  for (const [artistName, trackName, name, trackNumber] of NAMES) {
    const request = { artistName, trackName, albumName: "Collected", artistAliases: [] };
    const results = [
      { user: "u", file: `${artistName}\\Collected\\${name}.flac`, size: 3e7, bitrate: 900 },
    ];
    const evaluation = await buildSourceCandidates({ source: "soulseek", results, request });
    const { candidate, titleSimilarity } = requireFixture(usableEvaluationEntries(evaluation)[0]);
    assert.equal(titleSimilarity, 1, name);
    assert.equal(requireFixture(candidate).trackNumber ?? null, trackNumber, name);
    // Alone or after a number, the title's own first part credits nobody.
    if (namesOnlyTitle(name)) assert.deepEqual(requireFixture(candidate).artists, [], name);

    const general = await evaluateTrackCandidates({
      source: "usenet",
      candidates: [{ file: `${name}.flac` }],
      request,
    });
    assert.equal(requireFixture(general.evaluations[0]).titleSimilarity, 1, name);
    assert.equal(general.evaluations[0]?.candidate.trackNumber ?? null, trackNumber, name);
  }
});

test("a downloaded file passes by its name and by its tag", async () => {
  for (const [artistName, trackName, name] of NAMES)
    for (const title of [trackName, null]) {
      const outcome = await validate(
        { artistName, trackName, albumName: "Collected", durationMs: 200000 },
        name,
        title ?? undefined,
      );
      const label = `${artistName}: ${name}, tag ${title}`;
      const contradictions = outcome.contradictions ?? [];
      if (title || namesOnlyTitle(name)) assert.deepEqual(contradictions, [], label);
      // Upstream holds an untagged "Artist - Title" name against the title as it stands.
      else assert.ok(!contradictions.includes("filename-title"), label);
      if (title) assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, label);
    }
});

test("an album folder is matched by names in every form", () => {
  for (const artist of ARTISTS)
    for (const [first, format] of [
      ...PREFIXES.map(([prefix]) => [LONG, (title: string) => `${prefix}${title}`] as const),
      [LONG, (title: string) => `${artist} - ${title}`] as const,
      ["Night", (title: string) => `${artist} - ${title}`] as const,
    ]) {
      const names = [format(first), "Second Song", "Third Song"];
      const manifest = collected(artist, [first, "Second Song", "Third Song"]);
      const selected = pickFolder(artist, manifest, names);
      assert.equal(selected?.files.length, 3, `${artist}: ${names[0]}`);
    }
});

test("a video title is read whole, and its first part is no artist", () => {
  assert.deepEqual(parseYoutubeTitle(`${LONG} (Official Audio)`, ["Composer"], LONG), {
    title: LONG,
    versionTitle: LONG,
    artist: null,
  });
  assert.equal(parseYoutubeTitle(`Composer - ${LONG}`, ["Composer"], LONG).artist, "Composer");
  assert.equal(parseYoutubeTitle("Archive - Night", ["Archive"], "Night").artist, "Archive");
  assert.equal(parseYoutubeTitle("7 Rings", ["Archive"], "Rings").title, "7 Rings");
  for (const artist of ARTISTS) {
    // yt-dlp tags the file by splitting the video title at its first dash.
    const split = { tagTitle: "12 - Night", tagArtists: ["Archive"], videoTitle: LONG };
    const own = readYoutubeFile({ ...split, channel: `${artist} - Topic` }, [artist], LONG);
    assert.equal(own.title, LONG);
    assert.deepEqual(own.artists, [artist]);
    const other = readYoutubeFile({ ...split, channel: "Somebody" }, [artist], LONG);
    assert.deepEqual(other.artists, []);
  }
});
