# The Score

An activation kiosk for **HOOD Summit 2027**. An attendee answers four taps about how
they invest, and walks away with an original two-minute track written for them.

> Just as Robinhood disrupted Wall Street by giving retail investors the tools to control
> their financial destiny, Suno disrupted the music industry by giving everyday users the
> tools to compose high-quality music without a studio, a label, or formal training. In
> both cases the barrier to entry is obliterated, turning passive consumers into active
> creators.

Full creative rationale lives in [SPEC.md](./SPEC.md).
The October 2026 deck-derived visual direction, alternative treatments, and styling
QA notes live in [docs/deck-styling.md](./docs/deck-styling.md).

---

## The three surfaces

| Route      | Who uses it        | What it does                                                        |
| ---------- | ------------------ | ------------------------------------------------------------------- |
| `/`        | Booth touchscreen  | Attract loop → 4-step flow → QR handoff                             |
| `/#/t/:code` | Attendee's phone | Live render progress, then player, lyrics, save and share           |
| `/#/ops`   | Floor host         | Live queue, render times, failures with reasons, one-tap retry      |

### Why the QR handoff

Generation takes roughly 90–150 seconds. If an attendee waits at the terminal for that,
the booth becomes the bottleneck and the line stops moving. Instead the kiosk hands off
immediately: a QR code plus a six-character claim code, and the booth is free for the next
guest in about twenty seconds. The attendee follows their track on their own phone and
listens at a headphone station when it lands — which also means they leave with the track
on their device rather than a memory of a booth.

### Why polling, not webhooks

The provider recommends `callBackUrl` for production, but a kiosk on venue wifi sits behind
NAT with no inbound route. A single shared poller (`server/poller.ts`) watches every
in-flight job every six seconds, so request volume stays flat regardless of queue depth and
nothing depends on the venue's network accepting inbound traffic.

The poller only queries while it has something to watch. A submit puts it on that six-second
cadence, a check that finds nothing pending takes it off, and in between it looks once every
fifteen minutes in case a restart or another process left a row behind. An idle kiosk now costs
its database one query a quarter-hour instead of ten a minute. See [Health checks](#health-checks).

---

## Running it

```bash
npm install
cp .env.example .env   # then fill in DATABASE_URL
npm run dev          # Express + Vite on http://localhost:5000
npm test             # builds, then boots that build against a database nothing listens on
```

### The API key

Generation calls [kie.ai](https://docs.kie.ai/) — `POST /api/v1/jobs/createTask` to submit,
`GET /api/v1/jobs/recordInfo` to poll.

The key is **never stored in this repo or in the process**. Outbound calls are made through
`curl` (`server/kie.ts`), and credentials are injected by an authenticating HTTPS proxy at
the environment level. Node's global `fetch` ignores `HTTPS_PROXY` and would send the
request unauthenticated, which is why `curl` is the transport.

Running outside that environment: export the key and add
`-H "Authorization: Bearer $KIE_API_KEY"` in `server/kie.ts`, or keep the proxy pattern.

Without a key the whole app still runs — submissions land in the queue and surface as
`Unauthorized` on the ops dashboard, which is the same failure path a bad key produces at
the show.

---

## Health checks

| Route | What one request proves | Talks to the database | Meant for |
| --- | --- | --- | --- |
| `GET /api/livez` | That this process answers. Nothing else. | Never | The container platform's probe, as often as it likes. |
| `GET /api/health` | That this process can reach the database. The bucket and the provider route are reported, and never fail it. | Every request is one query. | On demand, and a slow external check. |

`/api/livez` answers `200` with `ok`, `service` and `uptimeSec`. `/api/health` is unchanged: it
answers `503` the moment the database is out of reach.

**Once the platform's probe points at `/api/livez`, a green probe no longer proves the database
is reachable.** A container that is listening but cannot reach Postgres stays up, answers
`/api/livez`, and fails every guest. That is the trade, and it is made because the database only
sleeps after five minutes without a query, which a probe that queries it every few seconds never
allows. What covers the gap instead:

- **A slow external check of `/api/health`, every thirty minutes** (never under five). It answers
  `503` as soon as the database is out of reach.
- **The container log.** A submit that cannot reach the database is refused with a `500` and
  logged, as before. The poller's fifteen-minute check writes an error-level line when it cannot
  reach the database, then keeps looking every six seconds until it can.

To confirm a deployment carries `/api/livez`, read the body, not the status:
`{"ok":true,"service":"the-studio","uptimeSec":123}`. A `200` on its own proves nothing, because
the web app's catch-all already answers unknown paths with a page.

One thing still queries the database on a timer, and is left that way:

- The ops dashboard (`/#/ops`) polls every five seconds while it is open. An open dashboard keeps
  the database awake, which is what a live queue is for. Close the tab and it sleeps.

The image's own `HEALTHCHECK` (in the `Dockerfile`) probes `/api/livez` as well. Keep it there,
and keep the platform's health check pointed at `/api/livez` rather than removed: a probe on
`/api/health` every few seconds is the leak this section exists to close.

---

## Creative changes

**Everything creative lives in [`shared/presets.ts`](./shared/presets.ts).** The four styles,
their vibe and lyric modifiers, goal chips, accent colors, and the prompt composition all
come from that one file. The kiosk UI renders whatever is there — adding a fifth style or
rewording a lyric theme requires no UI work.

`composePrompt()` is a pure function shared by the server and the ops view, so the exact
style and lyric direction sent to the model is always inspectable per track.

### Prompt guardrails

Composed lyric direction explicitly instructs the model not to mention Robinhood, tickers,
brand names, or anything resembling financial advice. Each preset also carries
`negativeTags` to keep a style from drifting.

---

## Show-floor notes

- **Claim codes** use a 29-character alphabet with `0/O`, `1/I` and `5/S` removed, so a code
  read off the screen can't be mistyped into a different track.
- **Idle reset**: any step returns to the attract loop after 75 seconds of no input, and the
  handoff screen clears after 45 seconds. No guest ever sees the previous guest's name.
- **Retry keeps the claim code**, so a host can re-run a failed track and the QR the attendee
  already scanned still works.
- **Audio is proxied** through `/api/tracks/:code/audio` with byte-range support. Provider
  URLs expire in about 24 hours and mobile Safari refuses non-range audio sources.
- **Storage and retention**: finished tracks are copied into our own S3 bucket the moment
  they are ready, because the provider's URLs expire in about 24 hours. Tracks are kept for
  a year and then purged automatically. See [docs/storage.md](./docs/storage.md).

## Stack

Express 5 · Vite · React 18 · Tailwind 3 · shadcn/ui · Neon Postgres (Drizzle) · AWS S3 · TypeScript
