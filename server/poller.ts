import { log, logError } from "./log";
import type { IStorage } from "./storage";
import type { TaskResult } from "./kie";
import type { Track } from "@shared/schema";

/**
 * Single background poller for every in-flight job.
 *
 * Deliberately not a webhook: the kiosk runs on venue wifi behind NAT with no
 * inbound route, so polling is the only delivery path that survives the floor.
 * One shared timer keeps request volume flat regardless of queue depth.
 *
 * It queries only while it has something to watch. It used to call
 * `listPending()` every six seconds whether or not a single job existed: ten
 * queries a minute, around the clock, for an idle kiosk. Neon suspends a
 * database only after five minutes without a query, so the database behind
 * this app never slept.
 *
 * Two cadences:
 * - Fast (`INTERVAL_MS`). A track is pending, or may be. Unchanged from before,
 *   so a guest's phone sees progress exactly as it did.
 * - Backstop (`BACKSTOP_MS`). Nothing is pending. Deliberately longer than
 *   Neon's idle window, so this is one wake every half-hour rather than a lease
 *   on the database. It catches a row this process was never told about: left
 *   pending by a crash, or written by another instance sharing the database.
 */
export const INTERVAL_MS = 6000;
export const BACKSTOP_MS = 30 * 60 * 1000;
export const TIMEOUT_MS = 12 * 60 * 1000;

/** What the poller needs from the rest of the app. Passed in, so the gate can be tested without a database. */
export interface PollerDeps {
  storage: Pick<IStorage, "listPending" | "updateTrack">;
  getTaskResult(taskId: string): Promise<TaskResult>;
  ingestTrack(track: Track): Promise<void>;
}

export interface Poller {
  /** Checks at once for whatever a restart left in flight, then idles on the backstop. */
  start(): void;
  /**
   * A track is waiting on the provider. Called by both submit routes the moment
   * the row exists, and again once its task id is recorded; puts the poller on
   * the fast cadence if it is not there already.
   */
  noteInFlight(): void;
  stop(): void;
}

/**
 * Whether a pending row is worth another query. One with a task id is being
 * polled. One without is a submit still in progress — the route writes the row
 * first and the provider's task id a moment later — so it counts until it is
 * older than the job timeout. Past that it is a row this poller will never act
 * on (a crash between those two writes leaves exactly this shape): it stays on
 * the ops dashboard for the host, and must not hold the database open forever.
 */
function needsPolling(track: Track): boolean {
  return Boolean(track.taskId) || Date.now() - track.createdAt <= TIMEOUT_MS;
}

export function createPoller(deps: PollerDeps): Poller {
  let timer: NodeJS.Timeout | null = null;
  /** That a track needs polling: proven by the last query, assumed when one fails. */
  let watching = false;
  /** Bumped by every submit, so a tick can tell whether one landed while it was querying. */
  let noted = 0;
  let stopped = false;

  function schedule(delay: number) {
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delay);
  }

  async function tick() {
    const notedAtStart = noted;
    const wasWatching = watching;

    try {
      const pending = await deps.storage.listPending();
      for (const track of pending) {
        // Nothing submitted yet, or submission failed — leave it for the operator.
        if (!track.taskId) continue;

        if (Date.now() - track.createdAt > TIMEOUT_MS) {
          await deps.storage.updateTrack(track.id, {
            status: "failed",
            errorMessage: "Timed out waiting for the music API (over 12 minutes)",
          });
          log(`track ${track.claimCode} timed out`, "poller");
          continue;
        }

        try {
          const result = await deps.getTaskResult(track.taskId);

          if (result.state === "success") {
            const ready = await deps.storage.updateTrack(track.id, {
              status: "ready",
              audioUrl: result.audioUrl ?? null,
              streamUrl: result.streamUrl ?? null,
              imageUrl: result.imageUrl ?? null,
              lyrics: result.lyrics ?? null,
              durationSec: result.durationSec ?? null,
              readyAt: Date.now(),
            });
            log(`track ${track.claimCode} ready`, "poller");

            // Copy the bytes into our own bucket immediately. Provider URLs expire
            // in ~24h, so waiting for the attendee's first request can be too late.
            // Not awaited: the guest's page must not wait on an upload.
            if (ready) void deps.ingestTrack(ready);
          } else if (result.state === "fail") {
            await deps.storage.updateTrack(track.id, {
              status: "failed",
              errorMessage: result.failMessage ?? "Generation failed",
            });
            log(`track ${track.claimCode} failed: ${result.failMessage}`, "poller");
          } else if (track.status !== "generating") {
            await deps.storage.updateTrack(track.id, { status: "generating" });
          }
        } catch (err: any) {
          // Transient network errors are expected on venue wifi; keep polling and
          // let the timeout above be the only terminal condition.
          log(`poll error for ${track.claimCode}: ${err?.message}`, "poller");
        }
      }

      // The queue this query saw, plus any submit that landed since it began.
      watching = pending.some(needsPolling) || noted !== notedAtStart;
    } catch (err: any) {
      if (wasWatching) {
        // The whole tick, not just one track. `listPending()` reaching a database
        // that is briefly unreachable used to reject straight out of the timer
        // callback, which Node treats as an unhandled rejection and kills the
        // process. A kiosk mid-show must survive a database blip, so the tick logs
        // and the next one retries.
        log(`tick failed: ${err?.message}`, "poller");
      } else {
        // This was the quiet check, the one that runs while nothing is in flight,
        // and it could not run. With /api/livez as the container's probe nothing
        // else in this process will notice a database nobody can reach, so this
        // line goes to stderr, next to a slow external check of /api/health.
        logError(
          `could not reach the database to check for pending tracks; ` +
            `retrying every ${INTERVAL_MS / 1000} seconds: ` +
            `${err?.cause?.message ?? err?.message ?? "unreachable"}`,
          "poller",
        );
      }
      // A failed query is not an empty queue. Assume there is work, so anything
      // in flight is picked up the moment the database answers again.
      watching = true;
    }

    if (!stopped) schedule(watching ? INTERVAL_MS : BACKSTOP_MS);
  }

  return {
    start() {
      log("generation poller started", "poller");
      void tick();
    },

    noteInFlight() {
      if (stopped) return;
      noted += 1;
      if (watching) return;
      watching = true;
      // Asleep on the backstop: bring the next check forward. If a check is
      // running instead there is no timer to replace; it reads `noted` when it
      // finishes and stays on the fast cadence.
      if (timer) {
        clearTimeout(timer);
        schedule(INTERVAL_MS);
      }
    },

    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
