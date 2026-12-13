import { test, mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  BACKSTOP_MS,
  INTERVAL_MS,
  TIMEOUT_MS,
  createPoller,
  type Poller,
  type PollerDeps,
} from "../server/poller";
import type { TaskResult } from "../server/kie";
import type { Track } from "../shared/schema";

/**
 * The poller's gate, with no database: a fake table that answers the two
 * queries the poller makes, the clock under node:test's mock timers (so the
 * real six-second and thirty-minute constants are what gets exercised), and
 * a fake music provider.
 */

/** Neon suspends a database after this long without a query. */
const NEON_IDLE_MS = 5 * 60 * 1000;

const SECOND = 1000;
const MINUTE = 60 * SECOND;

let nextId = 0;

function track(over: Partial<Track> = {}): Track {
  nextId += 1;
  return {
    id: nextId,
    claimCode: `T${String(nextId).padStart(5, "0")}`,
    preset: "moonshot",
    vibe: "Cybernetic",
    angle: "Cosmos",
    firstName: null,
    goal: null,
    spin: null,
    title: "Moonshot",
    style: "synthwave",
    prompt: "a song about compounding",
    status: "queued",
    taskId: null,
    audioUrl: null,
    streamUrl: null,
    imageUrl: null,
    lyrics: null,
    durationSec: null,
    errorMessage: null,
    kioskId: "booth-1",
    audioKey: null,
    imageKey: null,
    storedAt: null,
    purgeAfter: null,
    createdAt: Date.now(),
    readyAt: null,
    ...over,
  };
}

/** An in-memory tracks table that filters the way DatabaseStorage.listPending does. */
function fakeDatabase() {
  const rows: Track[] = [];
  const calls = { listPending: 0 };
  let outage: Error | null = null;

  const storage: PollerDeps["storage"] = {
    async listPending() {
      calls.listPending += 1;
      if (outage) throw outage;
      return rows.filter((r) => r.status === "queued" || r.status === "generating");
    },
    async updateTrack(id, patch) {
      const row = rows.find((r) => r.id === id);
      if (!row) return undefined;
      Object.assign(row, patch);
      return { ...row };
    },
  };

  return {
    calls,
    rows,
    storage,
    /** What POST /api/tracks does first: writes a queued row. */
    submit(over: Partial<Track> = {}) {
      const row = track(over);
      rows.push(row);
      return row;
    },
    cutOff(error: Error) {
      outage = error;
    },
    repair() {
      outage = null;
    },
  };
}

function start(db: ReturnType<typeof fakeDatabase>) {
  const ingested: Track[] = [];
  const provider = mock.fn<PollerDeps["getTaskResult"]>(async (): Promise<TaskResult> => ({
    state: "generating",
  }));
  const poller = createPoller({
    storage: db.storage,
    getTaskResult: provider,
    ingestTrack: async (ready) => {
      ingested.push(ready);
    },
  });
  return { poller, provider, ingested };
}

/** One event-loop turn: the poller's tick is async and finishes in the microtasks this drains. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Advances the clock in six-second steps, the grid the ungated poller fired on. */
async function pass(t: TestContext, ms: number) {
  let left = ms;
  while (left > 0) {
    const step = Math.min(INTERVAL_MS, left);
    t.mock.timers.tick(step);
    await settle();
    left -= step;
  }
}

function useFakeClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The poller logs; keep the test output to the test runner's own lines.
  t.mock.method(console, "log", () => {});
}

test("the backstop outlasts Neon's idle window", () => {
  assert.ok(
    BACKSTOP_MS > NEON_IDLE_MS,
    `the backstop is ${BACKSTOP_MS}ms, which must be longer than the ${NEON_IDLE_MS}ms after which Neon suspends`,
  );
  assert.equal(INTERVAL_MS, 6 * SECOND, "a job in flight is still polled every six seconds");
  // The owner's decision of 2026-12-12: thirty minutes. Each wake holds the compute for about
  // six minutes, so a shorter backstop keeps the database awake a larger share of every hour.
  assert.equal(BACKSTOP_MS, 30 * MINUTE, "the backstop is thirty minutes");
});

test("while nothing is pending: one query at boot, then none until the backstop", async (t) => {
  useFakeClock(t);
  const db = fakeDatabase();
  const { poller, provider } = start(db);
  t.after(() => poller.stop());

  poller.start();
  await settle();
  assert.equal(db.calls.listPending, 1, "one query at boot to learn what a restart left behind");

  await pass(t, BACKSTOP_MS - 1);
  assert.equal(db.calls.listPending, 1, "nothing more for almost thirty minutes");
  assert.equal(provider.mock.callCount(), 0, "and no call to the music provider");

  await pass(t, 1);
  assert.equal(db.calls.listPending, 2, "the backstop tick lands at thirty minutes");

  await pass(t, BACKSTOP_MS - 1);
  assert.equal(db.calls.listPending, 2, "and then quiet again");
  await pass(t, 1);
  assert.equal(db.calls.listPending, 3);
});

test("a submit resumes it: six-second cadence while a track is pending, asleep once the queue is empty", async (t) => {
  useFakeClock(t);
  const db = fakeDatabase();
  const { poller, provider, ingested } = start(db);
  t.after(() => poller.stop());

  poller.start();
  await settle();
  assert.equal(db.calls.listPending, 1);

  // What the kiosk route does: write the queued row, then tell the poller.
  db.submit();
  poller.noteInFlight();

  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 2, "the first check comes six seconds after the submit, not thirty minutes");
  assert.equal(provider.mock.callCount(), 0, "a queued row with no task id yet is left alone, as before");

  // The provider accepted the job: the route records the task id and tells the poller again.
  Object.assign(db.rows[0], { taskId: "task-1", status: "generating" });
  poller.noteInFlight();

  await pass(t, INTERVAL_MS);
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 4, "a query every six seconds for as long as a track is pending");
  assert.equal(provider.mock.callCount(), 2, "each one asks the provider about that track");

  provider.mock.mockImplementation(async () => ({ state: "success", audioUrl: "https://example.test/a.mp3" }));
  await pass(t, INTERVAL_MS);
  assert.equal(db.rows[0].status, "ready", "the finished track is marked ready");
  assert.equal(ingested.length, 1, "and handed to ingest");

  await pass(t, INTERVAL_MS);
  const drained = db.calls.listPending;
  assert.equal(drained, 6, "one more check confirms the queue is empty");

  await pass(t, BACKSTOP_MS - INTERVAL_MS);
  assert.equal(db.calls.listPending, drained, "then it sleeps: no query for thirty minutes");
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, drained + 1, "until the backstop");
});

test("a row that never got a task id does not hold the database open", async (t) => {
  useFakeClock(t);
  const db = fakeDatabase();
  const { poller } = start(db);
  t.after(() => poller.stop());

  // Left behind by a crash between writing the row and recording the provider's
  // task id, and now older than the job timeout: the poller can never act on it.
  db.rows.push(track({ taskId: null, createdAt: Date.now() - TIMEOUT_MS - 1 }));

  poller.start();
  await settle();
  await pass(t, BACKSTOP_MS - 1);
  assert.equal(db.calls.listPending, 1, "one query at boot sees it, and the poller goes straight back to sleep");

  await pass(t, 1);
  assert.equal(db.calls.listPending, 2, "the backstop still looks every thirty minutes");
});

test("a submit still waiting for its task id is watched until it is older than the job timeout", async (t) => {
  useFakeClock(t);
  const db = fakeDatabase();
  const { poller } = start(db);
  t.after(() => poller.stop());

  // Written a moment ago; the provider call has not answered yet.
  db.submit();
  poller.start();
  await settle();

  await pass(t, TIMEOUT_MS);
  assert.equal(
    db.calls.listPending,
    1 + TIMEOUT_MS / INTERVAL_MS,
    "twelve minutes of six-second checks, as if a task id were already there",
  );

  await pass(t, INTERVAL_MS);
  const gaveUp = db.calls.listPending;
  assert.equal(gaveUp, 2 + TIMEOUT_MS / INTERVAL_MS, "one more check finds the row too old");

  await pass(t, BACKSTOP_MS - INTERVAL_MS);
  assert.equal(db.calls.listPending, gaveUp, "and that is the end of the six-second cadence");
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, gaveUp + 1, "only the backstop is left");
});

test("a submit that lands while a tick is querying is not lost", async (t) => {
  useFakeClock(t);
  let calls = 0;
  let submitArrives = () => {};
  const poller = createPoller({
    storage: {
      // Yields before answering, so the submit can land inside the tick, after
      // the query has been read but before the tick decides what it saw.
      async listPending() {
        calls += 1;
        await Promise.resolve();
        submitArrives();
        return [];
      },
      async updateTrack() {
        return undefined;
      },
    },
    getTaskResult: async () => ({ state: "generating" }),
    ingestTrack: async () => {},
  });
  t.after(() => poller.stop());
  submitArrives = () => poller.noteInFlight();

  poller.start();
  await settle();
  assert.equal(calls, 1);

  await pass(t, INTERVAL_MS);
  assert.equal(calls, 2, "picked up six seconds later, not at the thirty-minute backstop");
});

test("a dead database is noticed: a backstop tick that cannot reach it logs an error, and the poller keeps looking", async (t) => {
  useFakeClock(t);
  const errors = t.mock.method(console, "error", () => {});
  const db = fakeDatabase();
  const { poller } = start(db);
  t.after(() => poller.stop());

  poller.start();
  await settle();
  await pass(t, BACKSTOP_MS - 1);

  db.cutOff(new Error("connect ECONNREFUSED 127.0.0.1:1"));
  await pass(t, 1);
  assert.equal(db.calls.listPending, 2);
  assert.equal(errors.mock.callCount(), 1, "one error-level line");
  assert.match(String(errors.mock.calls[0].arguments[0]), /could not reach the database/);

  await pass(t, INTERVAL_MS);
  assert.equal(
    db.calls.listPending,
    3,
    "an unreachable database is not an empty queue: retried in six seconds, not thirty minutes",
  );
  assert.equal(errors.mock.callCount(), 1, "and the error is not repeated on every retry");

  db.repair();
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 4, "the next check reaches the database and finds nothing pending");

  await pass(t, BACKSTOP_MS - INTERVAL_MS);
  assert.equal(db.calls.listPending, 4, "so it sleeps again");
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 5);
});

test("a query that fails while a job is in flight is retried on the next six-second tick", async (t) => {
  useFakeClock(t);
  const errors = t.mock.method(console, "error", () => {});
  const db = fakeDatabase();
  const { poller, provider } = start(db);
  t.after(() => poller.stop());

  db.submit({ taskId: "task-1", status: "generating" });
  poller.noteInFlight();
  poller.start();
  await settle();
  assert.equal(db.calls.listPending, 1);
  assert.equal(provider.mock.callCount(), 1);

  db.cutOff(new Error("connection terminated"));
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 2, "the failed tick does not put the poller to sleep");
  assert.equal(errors.mock.callCount(), 0, "a blip mid-job is the tick's own log line, as before");

  db.repair();
  await pass(t, INTERVAL_MS);
  assert.equal(db.calls.listPending, 3);
  assert.equal(provider.mock.callCount(), 2, "and the job is being watched again");
});

test("stop ends the cadence", async (t) => {
  useFakeClock(t);
  const db = fakeDatabase();
  const { poller } = start(db);

  poller.start();
  await settle();
  poller.stop();
  poller.noteInFlight();

  await pass(t, BACKSTOP_MS + 10 * MINUTE);
  assert.equal(db.calls.listPending, 1);
});

test("the poller takes its dependencies, so nothing here needs a database", () => {
  // Guards the seam the tests above rely on: a poller built from parts, with no
  // module-level storage import to satisfy first.
  const deps: PollerDeps = {
    storage: {
      listPending: async () => [],
      updateTrack: async () => undefined,
    },
    getTaskResult: async () => ({ state: "generating" }),
    ingestTrack: async () => {},
  };
  const poller: Poller = createPoller(deps);
  poller.stop();
});
