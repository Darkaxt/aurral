import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeEach, test, vi } from "vite-plus/test";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { createTrackedJob } from "../download/fixtures.ts";

const [
  state,
  { db },
  admission,
  { SlskdClient },
  { downloadTracker },
  pipeline,
  { resolveDownloadRoot },
] = await setupIsolatedBackend(
  "lifecycle-admission",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/lifecycleAdmission.ts"),
  () => import("../../backend/services/slskdClient.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadPipeline.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
);

const LIFECYCLE_ENV = [
  "AURRAL_LIFECYCLE_ENABLED",
  "AURRAL_LIFECYCLE_CONFIG",
  "AURRAL_LIFECYCLE_STATE",
];
const config = {
  ssd_uuid: "uuid",
  resume_bytes: 200,
  reserve_bytes: 100,
  max_inflight_acquisitions: 3,
  max_inflight_bytes: 10_000,
  transfer_reservation_factor: 1,
};

function lifecycleState() {
  const ledger = new Database(":memory:");
  ledger.exec(`CREATE TABLE reservations(identity TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK(bytes>0),
    phase TEXT NOT NULL, external_ids TEXT, created REAL NOT NULL);
    CREATE TABLE policy_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE evictions(mbid TEXT PRIMARY KEY, retirement TEXT NOT NULL, occurred REAL NOT NULL);`);
  return ledger;
}

async function enableWithStateFile() {
  const file = path.join(state.baseDir, "lifecycle-state.db");
  const ledger = new Database(file);
  ledger.exec(`CREATE TABLE IF NOT EXISTS reservations(identity TEXT PRIMARY KEY, bytes INTEGER NOT NULL,
    phase TEXT NOT NULL, external_ids TEXT, created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS policy_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS evictions(mbid TEXT PRIMARY KEY, retirement TEXT NOT NULL, occurred REAL NOT NULL);
    DELETE FROM reservations; DELETE FROM policy_state; DELETE FROM evictions;`);
  const configFile = path.join(state.baseDir, "lifecycle-config.json");
  await writeFile(configFile, JSON.stringify(config));
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  process.env.AURRAL_LIFECYCLE_CONFIG = configFile;
  process.env.AURRAL_LIFECYCLE_STATE = file;
  return ledger;
}

beforeEach(() => resetDatabase(db));
afterEach(() => {
  for (const key of LIFECYCLE_ENV) delete process.env[key];
});
afterAll(() => cleanupIsolatedState(state));

const observed = { available: 1_000_000, external: 0 };
const request = (jobId: string) => ({
  username: "peer",
  files: [{ filename: "a.flac", size: 10 }],
  owner: { jobId, jobIds: [jobId], attempt: 0, albumGroupId: "album" },
});

test("admission is off unless AURRAL_LIFECYCLE_ENABLED=true", async () => {
  let ran = 0;
  const result = await admission.withLifecycleJob(
    { jobId: "j", phase: "search" },
    null,
    async () => ++ran,
  );
  assert.equal(result, 1);
  assert.equal(admission.isLifecycleSourceAllowed("ytdlp", "search"), true);
});

test("an unreadable lifecycle state holds the step instead of downloading", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  process.env.AURRAL_LIFECYCLE_CONFIG = path.join(state.baseDir, "missing.json");
  process.env.AURRAL_LIFECYCLE_STATE = path.join(state.baseDir, "missing.db");
  for (const phase of ["search", "download"]) {
    let ran = false;
    const result = await admission.withLifecycleJob({ jobId: "j", phase }, null, async () => {
      ran = true;
    });
    assert.equal(ran, false);
    assert.deepEqual(result, {
      jobId: "j",
      phase,
      delaySeconds: 60,
      lifecycleHold: "Lifecycle state unavailable; preserve the original queued job",
    });
  }
  // Steps after dispatch keep running so a started transfer is still imported.
  assert.equal(
    await admission.withLifecycleJob({ jobId: "j", phase: "poll" }, null, async () => "polled"),
    "polled",
  );
});

test("missing SSD observations and retired albums hold the search", async () => {
  const ledger = await enableWithStateFile();
  try {
    const search = await admission.withLifecycleJob(
      { jobId: "j", phase: "search" },
      null,
      async () => "searched",
    );
    assert.match(
      String((search as { lifecycleHold?: string }).lifecycleHold),
      /observation unavailable/,
    );
    ledger.prepare("INSERT INTO evictions VALUES('retired-album','r',0)").run();
    const download = await admission.withLifecycleJob(
      { jobId: "j", phase: "download" },
      { albumMbid: "retired-album" },
      async () => "downloaded",
    );
    assert.match(String((download as { lifecycleHold?: string }).lifecycleHold), /retired/);
  } finally {
    ledger.close();
  }
});

test("only slskd may search or download while admission is on", () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  assert.equal(admission.isLifecycleSourceAllowed("slskd", "search"), true);
  assert.equal(admission.isLifecycleSourceAllowed("ytdlp", "search"), false);
  assert.equal(admission.isLifecycleSourceAllowed("deemix", "download"), false);
  assert.equal(admission.isLifecycleSourceAllowed("ytdlp", "finalize"), true);
});

test("reservations are bounded by slot count and the SSD reserve", () => {
  const ledger = lifecycleState();
  for (const id of ["1", "2", "3"])
    assert.equal(admission.reserveBatch(ledger, id, 10, observed, config, request(id)), true);
  assert.equal(admission.reserveBatch(ledger, "4", 10, observed, config, request("4")), false);
  assert.equal(admission.reserveBatch(ledger, "1", 10, observed, config, request("1")), false);

  const tight = lifecycleState();
  assert.equal(
    admission.reserveBatch(tight, "x", 50, { available: 120, external: 0 }, config, request("x")),
    false,
  );
  const stopped = tight.prepare("SELECT value FROM policy_state WHERE key='space_stopped'").get();
  assert.deepEqual(stopped, { value: "true" });
  // Once stopped, admission waits for the larger resume margin.
  assert.equal(
    admission.reserveBatch(tight, "y", 1, { available: 150, external: 0 }, config, request("y")),
    false,
  );
});

test("active reservations are released only when every owned job is done", () => {
  const ledger = lifecycleState();
  const add = (id: string, jobIds: string[]) =>
    ledger
      .prepare("INSERT INTO reservations VALUES(?,10,'active',?,0)")
      .run(id, JSON.stringify({ request: { owner: { jobId: jobIds[0], jobIds } } }));
  add("a", ["1", "2"]);
  add("b", ["3"]);
  const status = new Map([
    ["1", "done"],
    ["2", "downloading"],
    ["3", "done"],
  ]);
  admission.releaseCompletedInDatabase(ledger, (id) => status.get(id));
  assert.deepEqual(
    ledger.prepare("SELECT identity,phase FROM reservations ORDER BY identity").all(),
    [
      { identity: "a", phase: "active" },
      { identity: "b", phase: "released" },
    ],
  );
});

test("slskd enqueue never POSTs without its job identity and a readable budget", async () => {
  const posts: string[] = [];
  const mock = await createMockHttpServer((req, res) => {
    req.resume();
    if (req.method === "POST") posts.push(String(req.url));
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ enqueued: [{ id: "t1", filename: "a.flac", size: 10 }], failed: [] }));
  });
  const slskdClient = new SlskdClient({ url: mock.url, apiKey: "key" });
  const ledger = await enableWithStateFile();
  try {
    await assert.rejects(
      () =>
        slskdClient.enqueueBatch({ username: "peer", files: [{ filename: "a.flac", size: 10 }] }),
      (error) => admission.isLifecycleHold(error),
    );
    // With its job identity but no fresh SSD observation, the dispatch is held.
    await assert.rejects(
      () =>
        admission.withLifecycleJob({ jobId: "j", phase: "poll" }, { albumMbid: "album" }, () =>
          slskdClient.enqueueBatch({ username: "peer", files: [{ filename: "a.flac", size: 10 }] }),
        ),
      /observation unavailable/,
    );
    assert.deepEqual(posts, []);
    assert.equal(
      ledger.prepare<[], { n: number }>("SELECT count(*) n FROM reservations").get()?.n,
      0,
    );
  } finally {
    ledger.close();
    await mock.close();
  }
});

test("the pipeline keeps a queued job unchanged while admission is unavailable", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const jobId = createTrackedJob(
    downloadTracker,
    { artistName: "Artist", trackName: "Track" },
    "lifecycle-flow",
  );
  const next = await pipeline.processPipelinePayload({ jobId, phase: "search", source: "ytdlp" });
  assert.equal(next?.delaySeconds, 60);
  assert.equal(next?.phase, "search");
  assert.equal(next?.source, "ytdlp");
  assert.equal(downloadTracker.getJob(jobId)?.status, "pending");
});

test("a released identical request is never replayed or held forever", async () => {
  const { createHash } = await import("node:crypto");
  const ledger = await enableWithStateFile();
  const identity =
    "aurral:" +
    createHash("sha256")
      .update(JSON.stringify(request("j")))
      .digest("hex");
  ledger
    .prepare("INSERT INTO reservations VALUES(?,?,'released',?,?)")
    .run(identity, 10, JSON.stringify({ request: request("j") }), Date.now() / 1000);
  const files = [{ filename: "a.flac", size: 10 }];
  const run = (transfers: unknown[]) => {
    const posts: unknown[] = [];
    const result = admission.withLifecycleJob(
      { jobId: "j", phase: "poll" },
      { albumMbid: "album" },
      () =>
        admission.lifecycleBatch(
          "peer",
          files,
          async () => {
            posts.push(files);
            return { transfers: [] };
          },
          async () => [{ username: "peer", directories: [{ files: transfers }] }],
        ),
    );
    return { posts, result };
  };
  try {
    // Nothing left in slskd: give up on this candidate (not a hold), so the pipeline moves on.
    const gone = run([]);
    await assert.rejects(gone.result, (error: { lifecycleDefiniteReject?: boolean }) => {
      assert.equal(admission.isLifecycleHold(error), false);
      assert.equal(error.lifecycleDefiniteReject, true);
      return true;
    });
    const failed = run([{ id: "t0", filename: "a.flac", size: 10, state: "Completed, Errored" }]);
    await assert.rejects(failed.result, (error) => !admission.isLifecycleHold(error));
    // A transfer that is still running keeps the job waiting.
    const running = run([{ id: "t1", filename: "a.flac", size: 10, state: "InProgress" }]);
    await assert.rejects(running.result, (error) => admission.isLifecycleHold(error));
    // A finished transfer is reused instead of being downloaded again.
    const done = run([{ id: "t2", filename: "a.flac", size: 10, state: "Completed, Succeeded" }]);
    const receipt = (await done.result) as { transferId?: string };
    assert.equal(receipt.transferId, "t2");
    for (const attempt of [gone, failed, running, done]) assert.deepEqual(attempt.posts, []);
    assert.equal(
      ledger.prepare<[], { phase: string }>("SELECT phase FROM reservations").get()?.phase,
      "released",
    );
  } finally {
    ledger.close();
  }
});

test("qbittorrent may also search and download while admission is on", () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  assert.equal(admission.isLifecycleSourceAllowed("qbittorrent", "search"), true);
  assert.equal(admission.isLifecycleSourceAllowed("qbittorrent", "download"), true);
  assert.equal(admission.isLifecycleSourceAllowed("usenet", "download"), false);
});

const underOwner = <T>(jobId: string, run: () => Promise<T>) =>
  admission.withLifecycleJob({ jobId, phase: "poll" }, { albumMbid: "album" }, run) as Promise<T>;
const reservations = (ledger: Database.Database) =>
  ledger
    .prepare<[], { bytes: number; phase: string; external_ids: string }>(
      "SELECT bytes,phase,external_ids FROM reservations",
    )
    .all();
const torrentConfig = { ...config, transfer_reservation_factor: 1.5 };

test("a torrent reserves its size under its owner and is active once added", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const added = await underOwner("t1", () =>
    admission.admitTorrent(
      ledger,
      torrentConfig,
      () => observed,
      1001,
      "aurral-x",
      async () => {
        assert.equal(reservations(ledger)[0]?.phase, "dispatching");
        return true;
      },
    ),
  );
  assert.equal(added, true);
  const [row] = reservations(ledger);
  assert.equal(row?.bytes, 1502);
  assert.equal(row?.phase, "active");
  const { request } = JSON.parse(String(row?.external_ids));
  assert.deepEqual(request, {
    source: "qbittorrent",
    size: 1001,
    tag: "aurral-x",
    owner: { jobId: "t1", jobIds: ["t1"], attempt: 0, albumGroupId: "album" },
  });
  assert.equal("username" in request || "files" in request, false);
});

test("a Soulseek batch reserves whole bytes, as the lifecycle takes no others", async () => {
  const ledger = await enableWithStateFile();
  await writeFile(process.env.AURRAL_LIFECYCLE_CONFIG!, JSON.stringify(torrentConfig));
  const root = resolveDownloadRoot();
  await mkdir(root, { recursive: true });
  const observedAt = Date.now() / 1000;
  const save = ledger.prepare("INSERT INTO policy_state VALUES(?,?)");
  const health = {
    uuid: "uuid",
    smart_passed: true,
    boot_id: "boot",
    device: fs.statSync(root).dev,
  };
  save.run("health", JSON.stringify({ ...health, checked_at: observedAt }));
  save.run(
    "external_work",
    JSON.stringify({ checked_at: observedAt, complete: true, bytes_remaining: 0 }),
  );
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: string, ...rest: [never]) => {
    if (file === "/proc/sys/kernel/random/boot_id") return "boot\n";
    if (file === "/proc/self/mountinfo") return `1 1 8:1 / ${root} rw - ext4 disk rw`;
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, "statfsSync").mockReturnValue({ type: 0xef53, bavail: 1e6, bsize: 1 } as never);
  try {
    const enqueued = { transfers: [{ id: "t1", filename: "a.flac" }] };
    await underOwner("odd", () =>
      admission.lifecycleBatch(
        "peer",
        [{ filename: "a.flac", size: 1001 }],
        async () => enqueued,
        async () => [],
      ),
    );
    assert.deepEqual(
      reservations(ledger).map(({ bytes, phase }) => [bytes, phase]),
      [[1502, "active"]],
    );
  } finally {
    vi.restoreAllMocks();
    ledger.close();
  }
});

test("a refused torrent add releases its reservation", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const added = await underOwner("t2", () =>
    admission.admitTorrent(
      ledger,
      config,
      () => observed,
      10,
      "aurral-y",
      async () => false,
    ),
  );
  assert.equal(added, false);
  assert.equal(reservations(ledger)[0]?.phase, "released");
});

test("a torrent reservation is released once the client no longer has the torrent", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  for (const [job, tag] of [
    ["g1", "aurral-gone"],
    ["g2", "aurral-live"],
  ] as const)
    await underOwner(job, () =>
      admission.admitTorrent(
        ledger,
        config,
        () => observed,
        10,
        tag,
        async () => true,
      ),
    );
  const slskd = request("g3");
  ledger
    .prepare("INSERT INTO reservations VALUES('slskd-key',10,'active',?,0)")
    .run(JSON.stringify({ request: slskd }));
  const phases = () =>
    ledger
      .prepare<[], { phase: string; external_ids: string }>(
        "SELECT phase,external_ids FROM reservations ORDER BY rowid",
      )
      .all()
      .map((row) => row.phase);

  // A client error releases nothing.
  await assert.rejects(
    admission.releaseGoneTorrentsInDatabase(ledger, async () => {
      throw new Error("connection refused");
    }),
  );
  assert.deepEqual(phases(), ["active", "active", "active"]);

  const asked: string[] = [];
  await admission.releaseGoneTorrentsInDatabase(ledger, async (tag) => {
    asked.push(tag);
    return tag === "aurral-live";
  });
  assert.deepEqual(asked, ["aurral-gone", "aurral-live"]);
  assert.deepEqual(phases(), ["released", "active", "active"]);
});

test("a torrent counts as abandoned only when every job that wanted it ended without it", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const statuses: Record<string, string> = {
    failed: "failed",
    cancelled: "cancelled",
    running: "downloading",
    review: "blocked",
    done: "done",
  };
  for (const job of [...Object.keys(statuses), "deleted"])
    await underOwner(job, () =>
      admission.admitTorrent(
        ledger,
        { ...config, max_inflight_acquisitions: 9 },
        () => observed,
        10,
        `aurral-${job}`,
        async () => true,
      ),
    );
  ledger
    .prepare("INSERT INTO reservations VALUES('slskd-key',10,'active',?,0)")
    .run(JSON.stringify({ request: request("failed") }));
  const discarded: string[] = [];
  const cleanUp = (present: (tag: string) => Promise<boolean>, isUsed = (_tag: string) => false) =>
    admission.discardAbandonedTorrentsInDatabase(
      ledger,
      (id) => statuses[id],
      isUsed,
      present,
      async (tag) => void discarded.push(tag),
    );
  await cleanUp(async () => true);
  assert.deepEqual(discarded, ["aurral-failed", "aurral-cancelled", "aurral-deleted"]);
  await cleanUp(
    async () => true,
    (tag) => tag !== "aurral-deleted",
  );
  assert.deepEqual(discarded.slice(3), ["aurral-deleted"]);
  // An active one is released by releaseGoneTorrentsInDatabase().
  assert.equal(
    reservations(ledger).every((row) => row.phase === "active"),
    true,
  );
});

test("a lost torrent add keeps its job from adding another until the client confirms that it is gone", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const statuses: Record<string, string> = { a: "cancelled", b: "failed", never: "failed" };
  const roomy = { ...config, max_inflight_acquisitions: 9 };
  const client = new Set(["aurral-a", "aurral-b"]);
  for (const job of Object.keys(statuses))
    await assert.rejects(
      underOwner(job, () =>
        admission.admitTorrent(
          ledger,
          roomy,
          () => observed,
          10,
          `aurral-${job}`,
          async () => {
            throw new Error("socket hang up");
          },
        ),
      ),
      /not confirmed/,
    );
  const addAgain = async (tag: string) => {
    let submitted = false;
    const added = underOwner("a", () =>
      admission.admitTorrent(
        ledger,
        roomy,
        () => observed,
        10,
        tag,
        async () => (submitted = true),
      ),
    );
    return added.then(
      () => submitted,
      (error: Error) => {
        assert.match(error.message, /no duplicate add/);
        return submitted;
      },
    );
  };
  const cleanUp = (
    present: (tag: string) => Promise<boolean>,
    discard = async (tag: string) => void client.delete(tag),
  ) =>
    admission.discardAbandonedTorrentsInDatabase(
      ledger,
      (id) => statuses[id],
      () => false,
      present,
      discard,
    );
  const phases = () => reservations(ledger).map((row) => row.phase);
  const waiting = ["dispatching", "dispatching", "dispatching"];

  // The client does not answer, or refuses the deletion.
  await assert.rejects(
    cleanUp(async () => {
      throw new Error("connection refused");
    }),
  );
  await assert.rejects(
    cleanUp(
      async (tag) => client.has(tag),
      async () => {
        throw new Error("connection refused");
      },
    ),
  );
  assert.deepEqual(phases(), waiting);
  assert.equal(await addAgain("aurral-a2"), false);

  // The deletion was answered, but the torrent is still there.
  await cleanUp(
    async (tag) => client.has(tag),
    async () => {},
  );
  assert.deepEqual(phases(), waiting);

  // A is retried while the client is asked about it: it keeps its torrent and its guard.
  await cleanUp(async (tag) => {
    if (tag === "aurral-a") statuses.a = "pending";
    return client.has(tag);
  });
  assert.deepEqual([...client], ["aurral-a"]);
  assert.deepEqual(phases(), ["dispatching", "released", "dispatching"]);
  assert.equal(await addAgain("aurral-a2"), false);

  // Ended for good, it goes and the next add gets through; the one never seen may still arrive.
  statuses.a = "cancelled";
  await cleanUp(async (tag) => client.has(tag));
  assert.equal(client.size, 0);
  assert.deepEqual(phases(), ["released", "released", "dispatching"]);
  assert.equal(await addAgain("aurral-a2"), true);
});

test("a job retried while another lost add is looked up keeps its torrent and its guard", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const statuses: Record<string, string> = { a: "cancelled", b: "failed" };
  const insert = ledger.prepare("INSERT INTO reservations VALUES(?,10,'dispatching',?,0)");
  for (const jobId of ["b", "a"])
    insert.run(
      jobId,
      JSON.stringify({
        request: { source: "qbittorrent", size: 10, tag: `aurral-${jobId}`, owner: { jobId } },
      }),
    );
  const discarded: string[] = [];
  await admission.discardAbandonedTorrentsInDatabase(
    ledger,
    (id) => statuses[id],
    () => false,
    async (tag) => {
      if (tag === "aurral-b") statuses.a = "pending";
      return !discarded.includes(tag);
    },
    async (tag) => void discarded.push(tag),
  );
  assert.deepEqual(discarded, ["aurral-b"]);
  assert.deepEqual(
    reservations(ledger).map((row) => row.phase),
    ["released", "dispatching"],
  );
  const submit = vi.fn(async () => true);
  await assert.rejects(
    underOwner("a", () =>
      admission.admitTorrent(ledger, config, () => observed, 10, "aurral-a2", submit),
    ),
    /no duplicate add/,
  );
  assert.equal(submit.mock.calls.length, 0);
});

test("an slskd answer that is no transfer list releases nothing", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const saved = {
    request: request("s1"),
    response: { username: "peer", transfers: [{ id: "t1", filename: "a.flac" }] },
  };
  ledger
    .prepare("INSERT INTO reservations VALUES('live',10,'active',?,0)")
    .run(JSON.stringify(saved));
  for (const answer of [null, "", { message: "starting" }])
    await assert.rejects(
      admission.releaseGoneTransfersInDatabase(ledger, async () => answer),
      /transfer list/,
    );
  assert.equal(reservations(ledger)[0]?.phase, "active");
});

test("an incomplete slskd list releases nothing, not even a stale dispatch, and an empty one does", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const insert = ledger.prepare("INSERT INTO reservations VALUES(?,10,?,?,0)");
  insert.run(
    "live",
    "active",
    JSON.stringify({
      request: request("s1"),
      response: { username: "peer", transfers: [{ id: "t1", filename: "a.flac" }] },
    }),
  );
  insert.run("lost", "dispatching", JSON.stringify({ request: request("s2") }));
  const whole = { id: "t9", filename: "z.flac", state: "InProgress" };
  const peer = (...files: unknown[]) => [{ username: "peer", directories: [{ files }] }];
  for (const answer of [
    peer({ id: "t1", state: "InProgress" }),
    peer(whole, { filename: "a.flac", state: "InProgress" }),
    peer(whole, null),
    peer(whole, {}),
    [{ username: "peer" }],
    [{ directories: [{ files: [whole] }] }],
  ]) {
    await assert.rejects(
      admission.releaseGoneTransfersInDatabase(ledger, async () => answer),
      /incomplete/,
    );
    assert.deepEqual(
      reservations(ledger).map((row) => row.phase),
      ["active", "dispatching"],
    );
  }
  await admission.releaseGoneTransfersInDatabase(ledger, async () => []);
  assert.deepEqual(
    reservations(ledger).map((row) => row.phase),
    ["released", "released"],
  );
});

test("an slskd reservation is released once slskd lists none of its transfers", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  const insert = (key: string, saved: unknown, phase = "active") =>
    ledger
      .prepare("INSERT INTO reservations VALUES(?,10,?,?,0)")
      .run(key, phase, JSON.stringify(saved));
  const receipt = (id: string) => ({ username: "peer", transfers: [{ id, filename: "a.flac" }] });
  insert("gone", { request: request("s1"), response: receipt("t-gone") });
  insert("live", { request: request("s2"), response: receipt("t-live") });
  insert("dispatching", { request: request("s3") }, "dispatching");
  insert("torrent", { request: { source: "qbittorrent", size: 10, tag: "x", owner: {} } });
  const phases = () =>
    ledger
      .prepare<[], { phase: string }>("SELECT phase FROM reservations ORDER BY rowid")
      .all()
      .map((row) => row.phase);

  // An observation error releases nothing.
  await assert.rejects(
    admission.releaseGoneTransfersInDatabase(ledger, async () => {
      throw new Error("connection refused");
    }),
  );
  assert.deepEqual(phases(), ["active", "active", "dispatching", "active"]);

  await admission.releaseGoneTransfersInDatabase(ledger, async () => [
    { username: "peer", directories: [{ files: [{ id: "t-live", filename: "a.flac" }] }] },
  ]);
  assert.deepEqual(phases(), ["released", "active", "dispatching", "active"]);
});

test("a stale ambiguous slskd dispatch is resolved by observing slskd", async () => {
  const ledger = lifecycleState();
  const now = 10_000;
  const stale = now - admission.STALE_DISPATCH_SECONDS;
  const two = (jobId: string) => ({
    ...request(jobId),
    files: [
      { filename: "a.flac", size: 10 },
      { filename: "b.flac", size: 20 },
    ],
  });
  const insert = (key: string, saved: unknown, created: number) =>
    ledger
      .prepare("INSERT INTO reservations VALUES(?,10,'dispatching',?,?)")
      .run(key, JSON.stringify(saved), created);
  insert("fresh", { request: request("d1") }, now - 60);
  insert("refused", { request: request("d2") }, stale);
  insert("listed", { request: { ...request("d3"), username: "other" } }, stale);
  insert("partial", { request: { ...two("d4"), username: "third" } }, stale);
  const rows = () =>
    ledger
      .prepare<[], { identity: string; phase: string; external_ids: string }>(
        "SELECT identity,phase,external_ids FROM reservations ORDER BY rowid",
      )
      .all();
  const listing = async () => [
    { username: "other", directories: [{ files: [{ id: "t-o", filename: "a.flac", size: 10 }] }] },
    { username: "third", directories: [{ files: [{ id: "t-p", filename: "b.flac", size: 20 }] }] },
  ];

  // An observation error releases nothing.
  await assert.rejects(
    admission.releaseGoneTransfersInDatabase(
      ledger,
      async () => {
        throw new Error("connection refused");
      },
      now,
    ),
  );
  assert.deepEqual(
    rows().map((row) => row.phase),
    ["dispatching", "dispatching", "dispatching", "dispatching"],
  );

  await admission.releaseGoneTransfersInDatabase(ledger, listing, now);
  const after = rows();
  // Too young to judge; nothing listed for that peer; fully listed; partly listed.
  assert.deepEqual(
    after.map((row) => row.phase),
    ["dispatching", "released", "active", "dispatching"],
  );
  const receipt = JSON.parse(after[2]!.external_ids).response;
  assert.equal(receipt.transferId, "t-o");
  ledger.close();
});

test("a full budget holds a torrent and an unconfirmed add is never repeated", async () => {
  process.env.AURRAL_LIFECYCLE_ENABLED = "true";
  const ledger = lifecycleState();
  let adds = 0;
  const submit = async () => {
    adds += 1;
    return true;
  };
  await assert.rejects(
    underOwner("t3", () =>
      admission.admitTorrent(ledger, config, () => observed, 20_000, "aurral-z", submit),
    ),
    (error) => admission.isLifecycleHold(error),
  );
  assert.equal(adds, 0);
  assert.deepEqual(reservations(ledger), []);

  await assert.rejects(
    underOwner("t3", () =>
      admission.admitTorrent(
        ledger,
        config,
        () => observed,
        10,
        "aurral-a",
        async () => {
          throw new Error("socket hang up");
        },
      ),
    ),
    (error) => admission.isLifecycleHold(error),
  );
  assert.equal(reservations(ledger)[0]?.phase, "dispatching");
  await assert.rejects(
    underOwner("t3", () =>
      admission.admitTorrent(ledger, config, () => observed, 10, "aurral-b", submit),
    ),
    /unconfirmed/,
  );
  assert.equal(adds, 0);
  assert.equal(reservations(ledger).length, 1);
});

test("a torrent without a size fails over; admission off adds as before", async () => {
  const { qbittorrentSource } = await import("../../backend/services/qbittorrentSource.ts");
  const { qbittorrentClient } = await import("../../backend/services/qbittorrentClient.ts");
  const { DownloadSourceError } = await import("../../backend/services/download/downloadSource.ts");
  const added: string[] = [];
  const original = qbittorrentClient.addTorrent;
  qbittorrentClient.addTorrent = async (_torrent, tag) => {
    added.push(tag);
    return true;
  };
  const download = (size?: number) =>
    qbittorrentSource.albums.download({
      result: { id: "r", title: "T", artist: "A", data: { magnetUrl: "magnet:?xt=1", size } },
    } as never);
  try {
    process.env.AURRAL_LIFECYCLE_ENABLED = "true";
    for (const size of [undefined, 0, 1.5])
      await assert.rejects(download(size), (error) => error instanceof DownloadSourceError);
    assert.deepEqual(added, []);
    delete process.env.AURRAL_LIFECYCLE_ENABLED;
    const started = await download();
    assert.equal(added.length, 1);
    assert.deepEqual(started, { pending: added[0] });
  } finally {
    qbittorrentClient.addTorrent = original;
  }
});
