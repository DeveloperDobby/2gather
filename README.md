# 2gather — Watch Together (serverless, any site)

Watch video in sync with friends in different places — on **any website**, not just one
service. The **host** controls play, pause and seek, and everyone else's player
automatically follows the host's timeline. 2gather detects **HLS / DASH / HTML5** streams
on the page and keeps everyone at the same moment, including aligning **live** streams to
the same wall-clock position.

**No backend to run.** The extension connects directly to a public **MQTT broker** over
WebSocket and uses it purely as a message relay — there's no server code to deploy or
maintain. Everyone keeps using **their own account** on whatever site they're watching;
2gather only synchronizes *control signals* — play / pause / position — between each
viewer's own browser. No video is ever shared or re-streamed.

```
 ┌────────────┐  play/pause/seek   ┌──────────────┐   state/control  ┌────────────┐
 │  Host's    │ ─────────────────▶ │  Public MQTT │ ───────────────▶ │  Members'  │
 │  video     │   publish topic    │  broker      │   subscribe      │  video     │
 │  player    │ ◀───────────────── │  (relay only)│ ◀─────────────── │  players   │
 └────────────┘                    └──────────────┘                  └────────────┘
       every client connects directly to the broker; no 2gather server exists
```

## Project layout

```
2gather/
└── extension/                  # Chrome extension (Manifest V3) — this is the whole app
    ├── manifest.json
    ├── inject.js               # MAIN world: universal media controller (any <video>)
    ├── content.js              # ISOLATED world: MQTT client + sync + host election
    ├── background.js           # service worker: default settings
    ├── popup.html / .css / .js # room UI
    ├── lib/mqtt.min.js         # bundled MQTT.js client (no remote code at runtime)
    └── icons/
```

## How it works

- **inject.js** runs inside the page and drives the underlying HTML5 `<video>` element, so
  it works on any site. It automatically:
  - picks the main video when a page has several (prefers the one that's playing / largest /
    longest);
  - **detects the stream kind** — `hls` (`.m3u8`), `dash` (`.mpd`), `progressive`, or plain
    `native` — including library-driven playback via `hls.js`, `dash.js`, `shaka` or
    `video.js`;
  - detects **live** streams and, when the stream carries wall-clock timing, reads the
    absolute **playback epoch** (`hls.js` `playingDate`, `dash.js` `timeAsUTC()`, or the
    native `video.getStartDate()`), so live viewers can be aligned to the *same moment*
    rather than to each client's own buffer offset.
  - Sites with a richer native API (e.g. Netflix) are still used when available, as an
    enhancement on top of the generic path.
- **content.js** opens an MQTT connection to the broker and joins a *room*, which is just
  a set of topics under `2gather/<ROOM>`:

  | Topic | Retained | Direction | Payload |
  |-------|----------|-----------|---------|
  | `…/state` | yes | host → all (1s heartbeat) | `{ isPlaying, time, kind, live, epoch, ts }` |
  | `…/control` | no | host → all (instant) | `{ action, time, epoch, live, kind, ts }` |
  | `…/host` | yes | anyone | designated host's id |
  | `…/hostreq` | no | member → host | `{ from, name }` (ask for control) |
  | `…/hostresp` | no | host → member | `{ to, accepted }` (approve / deny) |
  | `…/presence/<id>` | yes | each client | display name (cleared on leave) |

- **Host election is client-side and deterministic:** if the designated host
  (`…/host`) is online, they're the host; otherwise the present member with the smallest
  client id wins. The first person in a room therefore becomes host automatically, and if
  the host leaves, the next member takes over — no coordination needed.
- **Handing over control is request/approve, not a silent takeover.** A member presses
  **Request host control**, which sends a request to the current host; the host sees a prompt
  and chooses **Accept** or **Deny**. Only on acceptance is the requester designated as the
  new host (via the retained `…/host` topic). Requests time out if the host doesn't respond.
- **Members follow the host** by matching play/pause and re-seeking only when they drift
  more than ~1.5s (with a small allowance for relay latency). For **VOD** the timeline
  position is used directly; for **live** streams 2gather aligns by the absolute epoch when
  both sides expose one, falling back to the timeline otherwise. The retained `…/state`
  message means anyone who joins late immediately lines up with the current position.

## 1. Load the extension (Chrome / Edge)

You can either download a packaged build or use the source folder directly.

**Option A — download from Releases (easiest):**

1. Open the repo's **Releases** page and download the latest
   `2gather-extension-<version>.zip`.
2. Unzip it.
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and
   select the unzipped folder.

**Option B — from source:**

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension/` folder.

That's it — there's nothing else to install or start.

### Cutting a release (maintainers)

Releases are produced by `.github/workflows/release.yml`, which zips `extension/` and
attaches it to a GitHub Release. The zip is uploaded **only as a Release asset** — the
workflow does not use `actions/upload-artifact`, so it consumes no Actions storage. Trigger
it by pushing a tag (e.g. `git tag v1.1.0 && git push origin v1.1.0`) or by running the
**Release extension** workflow manually from the Actions tab.

## 2. Watch together

1. Everyone opens **the same video page** (same title / stream) on their own account.
2. Each person clicks the **2gather** toolbar icon, enters a name and the same **room code**
   (the popup suggests a random one — share it with your friends), and clicks **Join room**.
   The popup shows the detected stream type (HLS / DASH / live) for the current tab.
3. The first to join is the **Host**. The host presses play — everyone else follows.
4. The host can pause and seek at any time; members re-sync automatically.
5. To take over, a member presses **Request host control**; the current host gets a prompt
   and can **Accept** or **Deny**. Control only moves when the host accepts.

## Privacy & the public broker

By default 2gather uses the public test broker `wss://broker.emqx.io:8084/mqtt`. Public
brokers are **shared and unauthenticated**, so anyone who knows (or guesses) your room code
could join or observe the room. For a movie night that's low-risk, but:

- Use a **hard-to-guess room code** (the popup generates one for you).
- For private or more reliable sessions, point everyone at your own broker via the popup's
  **Advanced → MQTT broker** field. Good options:
  - A free hosted broker (e.g. **HiveMQ Cloud** free tier) with `wss://` credentials.
  - **HiveMQ public broker**: `wss://broker.hivemq.com:8884/mqtt`
  - Your own [Mosquitto](https://mosquitto.org/) / [EMQX](https://www.emqx.io/) instance
    with WebSocket + TLS enabled.

## Notes & limitations

- Everyone must be able to play the title themselves on their own account/site; no video is
  shared between users.
- Sync targets the host's position within ~1–1.5s; exact frame accuracy isn't guaranteed.
- Video that lives inside a cross-origin `<iframe>` (some embedded players) isn't reachable;
  open the video's own page when possible.
- Live alignment by absolute time needs the player to expose program timing; when it
  doesn't, 2gather falls back to timeline-based sync.
- Public brokers can rate-limit or drop connections; switch brokers if sync feels flaky.

## License

MIT
