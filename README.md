# 2gather — Watch Netflix Together

Watch Netflix in sync with friends in different places. The **host** controls play,
pause and seek, and everyone else's player automatically follows the host's timeline.

Everyone keeps using **their own Netflix account** — this is the only way that works,
because Netflix has no public playback API and its video is DRM-protected (so it can't
be re-streamed). 2gather only synchronizes *control signals* (play / pause / position)
between each viewer's own browser, the same approach used by tools like Teleparty.

```
 ┌────────────┐  play/pause/seek   ┌──────────────┐   sync state   ┌────────────┐
 │  Host's    │ ─────────────────▶ │  Sync server │ ─────────────▶ │  Members'  │
 │  Netflix   │     (control)      │  (WebSocket) │   (broadcast)  │  Netflix   │
 │  player    │ ◀───── state ───── │   rooms      │                │  players   │
 └────────────┘    (heartbeat)     └──────────────┘                └────────────┘
```

## Project layout

```
2gather/
├── server/                 # WebSocket sync server (Node.js)
│   ├── server.js           # rooms, host logic, state broadcast
│   ├── test-protocol.mjs   # end-to-end protocol test
│   └── package.json
└── extension/              # Chrome extension (Manifest V3)
    ├── manifest.json
    ├── inject.js           # MAIN world: drives Netflix's internal player API
    ├── content.js          # ISOLATED world: WebSocket client + sync logic
    ├── background.js        # service worker: default settings
    ├── popup.html / .css / .js   # room UI
    └── icons/
```

## How it works

- **inject.js** runs inside the Netflix page and reaches Netflix's internal player
  (`netflix.appContext...videoPlayer`) to read the current time and to play / pause / seek.
- **content.js** holds the WebSocket connection and the room state. When you're the
  **host**, your local play/pause/seek actions are relayed to the room; when you're a
  **member**, your player follows the host with drift correction (it re-seeks only when
  it drifts more than ~1.5s, accounting for network latency).
- **server.js** keeps rooms in memory. The first person to join a room becomes the host;
  if the host leaves, the next member is promoted automatically.

## 1. Run the sync server

Requires Node.js 18+.

```bash
cd server
npm install
npm start            # listens on ws://localhost:8080  (override with PORT=9000 npm start)
```

Run the protocol test (optional):

```bash
npm test 2>/dev/null || node test-protocol.mjs
```

For friends on other networks to connect, host the server on a public host and expose it
over `wss://` (e.g. behind a reverse proxy with TLS), or tunnel it (ngrok, Cloudflare
Tunnel, etc.). Then everyone sets that URL in the popup's **Advanced → Sync server** field.

## 2. Load the extension (Chrome / Edge)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension/` folder.

## 3. Watch together

1. Everyone opens **the same Netflix title** (same `netflix.com/watch/...` page) on their
   own account.
2. Each person clicks the **2gather** toolbar icon, enters a name and a shared **room code**,
   and clicks **Join room**.
3. The first to join is the **Host**. The host presses play — everyone else follows.
4. The host can pause and seek at any time; members re-sync automatically.
5. Need to hand over control? Any member can press **Take host control**.

## Notes & limitations

- Everyone must have an active Netflix subscription and play the title themselves; no video
  is shared between users.
- Sync targets the host's position within ~1–1.5s; exact frame-accuracy isn't guaranteed.
- The default server URL is `ws://localhost:8080`, which only works when everyone runs the
  server locally. For real remote sessions use a shared `wss://` server (see step 1).
- Netflix's web player internals can change; the player bridge falls back to the HTML5
  `<video>` element if the internal API isn't found.

## License

MIT
