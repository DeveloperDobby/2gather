# 2gather — Watch Netflix Together (serverless)

Watch Netflix in sync with friends in different places. The **host** controls play,
pause and seek, and everyone else's player automatically follows the host's timeline.

**No backend to run.** The extension connects directly to a public **MQTT broker** over
WebSocket and uses it purely as a message relay — there's no server code to deploy or
maintain. Everyone keeps using **their own Netflix account** (the only way that works,
since Netflix has no public playback API and its DRM-protected video can't be
re-streamed). 2gather only synchronizes *control signals* — play / pause / position —
between each viewer's own browser.

```
 ┌────────────┐  play/pause/seek   ┌──────────────┐   state/control  ┌────────────┐
 │  Host's    │ ─────────────────▶ │  Public MQTT │ ───────────────▶ │  Members'  │
 │  Netflix   │   publish topic    │  broker      │   subscribe      │  Netflix   │
 │  player    │ ◀───────────────── │  (relay only)│ ◀─────────────── │  players   │
 └────────────┘                    └──────────────┘                  └────────────┘
       every client connects directly to the broker; no 2gather server exists
```

## Project layout

```
2gather/
└── extension/                  # Chrome extension (Manifest V3) — this is the whole app
    ├── manifest.json
    ├── inject.js               # MAIN world: drives Netflix's internal player API
    ├── content.js              # ISOLATED world: MQTT client + sync + host election
    ├── background.js           # service worker: default settings
    ├── popup.html / .css / .js # room UI
    ├── lib/mqtt.min.js         # bundled MQTT.js client (no remote code at runtime)
    └── icons/
```

## How it works

- **inject.js** runs inside the Netflix page and reaches Netflix's internal player
  (`netflix.appContext...videoPlayer`) to read the current time and to play / pause / seek.
- **content.js** opens an MQTT connection to the broker and joins a *room*, which is just
  a set of topics under `2gather/<ROOM>`:

  | Topic | Retained | Direction | Payload |
  |-------|----------|-----------|---------|
  | `…/state` | yes | host → all (1s heartbeat) | `{ isPlaying, time, ts }` |
  | `…/control` | no | host → all (instant) | `{ action, time, ts }` |
  | `…/host` | yes | anyone | designated host's id |
  | `…/presence/<id>` | yes | each client | display name (cleared on leave) |

- **Host election is client-side and deterministic:** if the designated host
  (`…/host`) is online, they're the host; otherwise the present member with the smallest
  client id wins. The first person in a room therefore becomes host automatically, and if
  the host leaves, the next member takes over — no coordination needed. Any member can press
  **Take host control** to grab it.
- **Members follow the host** by matching play/pause and re-seeking only when they drift
  more than ~1.5s (with a small allowance for relay latency). The retained `…/state`
  message means anyone who joins late immediately lines up with the current position.

## 1. Load the extension (Chrome / Edge)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension/` folder.

That's it — there's nothing else to install or start.

## 2. Watch together

1. Everyone opens **the same Netflix title** (same `netflix.com/watch/...` page) on their
   own account.
2. Each person clicks the **2gather** toolbar icon, enters a name and the same **room code**
   (the popup suggests a random one — share it with your friends), and clicks **Join room**.
3. The first to join is the **Host**. The host presses play — everyone else follows.
4. The host can pause and seek at any time; members re-sync automatically.
5. To hand over control, any member can press **Take host control**.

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

- Everyone must have an active Netflix subscription and play the title themselves; no video
  is shared between users.
- Sync targets the host's position within ~1–1.5s; exact frame accuracy isn't guaranteed.
- Public brokers can rate-limit or drop connections; switch brokers if sync feels flaky.
- Netflix's web player internals can change; the player bridge falls back to the HTML5
  `<video>` element if the internal API isn't found.

## License

MIT
