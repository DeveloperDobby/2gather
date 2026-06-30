// Quick end-to-end check of the sync protocol.
// Spawns the server, connects two clients, and verifies host designation + sync relay.
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const PORT = 8099;
const URL = `ws://localhost:${PORT}`;
const server = spawn('node', ['server.js'], { env: { ...process.env, PORT }, stdio: 'ignore' });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = (ws) => new Promise((r) => ws.on('open', r));
const next = (ws, type, predicate) =>
  new Promise((resolve) => {
    const h = (raw) => {
      const m = JSON.parse(raw.toString());
      if ((!type || m.type === type) && (!predicate || predicate(m))) {
        ws.off('message', h);
        resolve(m);
      }
    };
    ws.on('message', h);
  });

let failures = 0;
const assert = (cond, label) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failures++;
};

try {
  await wait(700);

  const host = new WebSocket(URL);
  await open(host);
  host.send(JSON.stringify({ type: 'join', room: 'movie1', name: 'Alice' }));
  const hostJoined = await next(host, 'joined');
  assert(hostJoined.isHost === true, 'first joiner becomes host');

  const guest = new WebSocket(URL);
  await open(guest);
  guest.send(JSON.stringify({ type: 'join', room: 'movie1', name: 'Bob' }));
  const guestJoined = await next(guest, 'joined');
  assert(guestJoined.isHost === false, 'second joiner is not host');
  assert(guestJoined.members.length === 2, 'room has 2 members');

  // Host plays at 42s — guest should receive a sync.
  const syncP = next(guest, 'sync', (m) => m.time === 42000);
  host.send(JSON.stringify({ type: 'control', action: 'play', time: 42000 }));
  const sync = await syncP;
  assert(sync.isPlaying === true && sync.time === 42000, 'guest receives host play@42s');

  // Guest's own state should be ignored (guest is not host).
  host.send(JSON.stringify({ type: 'requestSync' }));
  guest.send(JSON.stringify({ type: 'state', isPlaying: false, time: 999000 }));
  await wait(150);
  host.send(JSON.stringify({ type: 'requestSync' }));
  const stillHostState = await next(host, 'sync');
  assert(stillHostState.time === 42000, 'non-host state is ignored');

  // Host leaves -> guest is promoted.
  const promoted = next(guest, 'hostChanged');
  host.close();
  const p = await promoted;
  assert(p.isHost === true, 'guest promoted to host when host leaves');

  guest.close();
} catch (e) {
  console.error('ERROR', e);
  failures++;
} finally {
  server.kill();
  await wait(100);
  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
