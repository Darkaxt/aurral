import "../helpers/unpacedMetadata.ts";
import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [, { refreshFreshReleases, getFreshReleasesByArtists }, { http }] =
  await setupIsolatedBackend(
    "fresh-releases-failure",
    () => import("../../backend/services/discovery/freshReleases.ts"),
    () => import("../../lib/http.ts"),
  );

test("a refresh tells whether the release feed answered", async () => {
  const artist = "11111111-1111-4111-8111-111111111111";
  const get = vi.spyOn(http, "get").mockRejectedValue(new Error("offline"));
  assert.equal(await refreshFreshReleases(), false);
  assert.deepEqual(getFreshReleasesByArtists([artist]), []);

  get.mockResolvedValue({ status: 200, statusText: "OK", headers: {}, data: { releases: [] } });
  assert.equal(await refreshFreshReleases(), true);
});
