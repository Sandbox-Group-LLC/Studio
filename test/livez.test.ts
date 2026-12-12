import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Boots what production runs, `node dist/index.cjs`, against a database
 * address nothing listens on, and asks it the two questions that matter:
 * does /api/livez answer without the database, and does the database really
 * stay out of it. `npm run build` runs first ("npm test" does both).
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUNDLE = path.join(ROOT, "dist", "index.cjs");

/** Loopback port 1: a connection is refused the moment it is made, so no check here waits on a timeout. */
const DEAD_DATABASE_URL = "postgresql://nobody:nobody@127.0.0.1:1/nodb";

/** A valid kiosk submission. Against the dead database it never gets as far as the music provider. */
const KIOSK_SUBMIT = { preset: "moonshot", vibe: "Cybernetic", angle: "Cosmos" };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once `needle` is in `read()`, or fails with everything the server printed. */
async function waitFor(read: () => string, needle: string, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!read().includes(needle)) {
    if (Date.now() > deadline) {
      throw new Error(`${what} never appeared in the server's output. It printed:\n${read()}`);
    }
    await sleep(50);
  }
}

async function bootServer(t: TestContext): Promise<{ base: string; stdout: () => string; stderr: () => string }> {
  assert.ok(
    existsSync(BUNDLE),
    `${path.relative(ROOT, BUNDLE)} is missing: run "npm run build" first ("npm test" does)`,
  );

  const port = await freePort();
  // An empty working directory, so no developer's .env file joins this boot.
  const cwd = await mkdtemp(path.join(tmpdir(), "studio-test-"));
  const child = spawn(process.execPath, [BUNDLE], {
    cwd,
    env: {
      NODE_ENV: "production",
      PORT: String(port),
      DATABASE_URL: DEAD_DATABASE_URL,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  t.after(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    const forceKill = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 5_000);
    await closed;
    clearTimeout(forceKill);
    await rm(cwd, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`the server exited (code ${child.exitCode}) before it listened. It printed:\n${err}`);
    }
    try {
      const res = await fetch(`${base}/api/presets`); // static JSON: proves listening, touches nothing
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      throw new Error(`the server did not start within 30 seconds. It printed:\n${err}`);
    }
    await sleep(100);
  }

  return { base, stdout: () => out, stderr: () => err };
}

test("the built server, started against a database nothing listens on", async (t) => {
  const server = await bootServer(t);

  await t.test("GET /api/livez answers 200 from the process alone, with no database field", async () => {
    const res = await fetch(`${server.base}/api/livez`);
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get("content-type") ?? "",
      /^application\/json/,
      "the route's JSON, not the web page the catch-all hands to unknown paths",
    );

    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(typeof body.service, "string");
    assert.ok(body.service, "and it names the service");
    assert.equal(typeof body.uptimeSec, "number");

    // What /api/health reports, /api/livez must never have a reason to ask about.
    for (const field of ["db", "storage", "musicApi"]) {
      assert.equal(field in body, false, `/api/livez must not report "${field}"`);
    }
  });

  await t.test("the database really is out of reach in this boot: GET /api/health answers 503", async () => {
    const res = await fetch(`${server.base}/api/health`);
    assert.equal(res.status, 503, "or the 200 above would prove nothing");
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(typeof body.db, "string");
    assert.notEqual(body.db, "ok");
  });

  await t.test("it is noticed: the poller's check at boot writes an error to stderr", async () => {
    await waitFor(server.stderr, "could not reach the database", "the poller's error line");
    assert.doesNotMatch(
      server.stdout(),
      /could not reach the database/,
      "an error belongs on stderr, not among the info lines",
    );
  });

  await t.test("a submit that cannot reach the database answers 500 and is logged on stderr", async () => {
    const res = await fetch(`${server.base}/api/tracks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(KIOSK_SUBMIT),
    });
    assert.equal(res.status, 500);
    await waitFor(server.stderr, "Internal Server Error", "the error handler's line");
  });
});
