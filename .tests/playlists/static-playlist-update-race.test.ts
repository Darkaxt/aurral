import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { downloadTracker },
  { flowPlaylistConfig, invalidateFlowPlaylistConfigCache },
  { processPlaylistOperation, updateStaticPlaylist },
] = await setupIsolatedBackend(
  "static-playlist-update-race",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/playlists/flowPlaylistConfig.ts"),
  () => import("../../backend/services/playlists/playlistOperations.ts"),
);

beforeEach(async () => {
  await resetDatabase(db);
  downloadTracker.clearAll();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupIsolatedState(state);
});

test("a track update reports a playlist deleted while it waited for the lock as missing", async () => {
  const playlistId = "deleted-while-waiting";
  flowPlaylistConfig.createStaticPlaylist({ id: playlistId, name: "Gone Soon", tracks: [] });
  const getPlaylist = flowPlaylistConfig.getStaticPlaylist.bind(flowPlaylistConfig);
  vi.spyOn(flowPlaylistConfig, "getStaticPlaylist").mockImplementationOnce((id) => {
    const playlist = getPlaylist(id);
    flowPlaylistConfig.deleteStaticPlaylist(playlistId);
    return playlist;
  });

  const result = await updateStaticPlaylist({ playlistId, hasTracksUpdate: true, tracks: [] });

  assert.deepEqual(result, { missing: true });
});

test("an edit does not bring back a track another process removed since the last read", async () => {
  const names = ["Kept", "Edited Away", "Removed Elsewhere"];
  const tracks = names.map((trackName) => ({
    artistName: "Artist",
    trackName,
    membershipId: trackName,
  }));
  const stored = (id: string) => {
    invalidateFlowPlaylistConfigCache();
    return flowPlaylistConfig.getStaticPlaylist(id)?.tracks.map((track) => track.trackName);
  };
  const edits = [
    (playlistId: string) =>
      processPlaylistOperation({
        kind: "static-playlist-delete-track",
        playlistId,
        jobId: "Edited Away",
      }),
    (playlistId: string) =>
      updateStaticPlaylist({
        playlistId,
        hasTracksUpdate: true,
        keepMissingTracks: true,
        tracks: tracks.slice(0, 1),
      }),
  ];
  for (const [index, edit] of edits.entries()) {
    const id = `shared-${index}`;
    flowPlaylistConfig.createStaticPlaylist({ id, name: id, tracks });
    assert.deepEqual(stored(id), names);
    flowPlaylistConfig.getStaticPlaylists();
    // Stands for the other process: this one still has all three tracks cached.
    db.prepare("DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_name = ?").run(
      id,
      "Removed Elsewhere",
    );
    await edit(id);
    assert.equal(stored(id)?.includes("Removed Elsewhere"), false);
  }
});
