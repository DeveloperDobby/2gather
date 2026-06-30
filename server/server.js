// 2gather sync server
// Relays Netflix playback state (play / pause / seek / current time) from a room's
// host to all members. The host is the single source of truth; members follow.
//
// Protocol (JSON over WebSocket)
//
//   client -> server
//     { type: 'join',        room, name }            // join (or create) a room
//     { type: 'state',       isPlaying, time }       // host heartbeat: current playback state (time in ms)
//     { type: 'control',     action, time }          // host action: 'play' | 'pause' | 'seek'
//     { type: 'requestSync' }                        // member asks the server for the latest host state
//     { type: 'claimHost' }                          // member requests to become host
//     { type: 'ping',        t }                     // latency probe
//
//   server -> client
//     { type: 'joined',      room, clientId, isHost, members }
//     { type: 'sync',        isPlaying, time, serverTime }   // authoritative state to apply
//     { type: 'members',     members, hostId }
//     { type: 'hostChanged', isHost, hostId }
//     { type: 'error',       message }
//     { type: 'pong',        t, serverTime }

import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';

const PORT = process.env.PORT || 8080;
const HEARTBEAT_INTERVAL = 30_000; // ms — detect dead connections

/**
 * @typedef {Object} Room
 * @property {string} id
 * @property {string|null} hostId
 * @property {Map<string, Client>} clients
 * @property {{ isPlaying: boolean, time: number, serverTime: number }} lastState
 */

/** @type {Map<string, Room>} */
const rooms = new Map();

function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      id: roomId,
      hostId: null,
      clients: new Map(),
      lastState: { isPlaying: false, time: 0, serverTime: Date.now() },
    };
    rooms.set(roomId, room);
    log(`room created: ${roomId}`);
  }
  return room;
}

function send(client, payload) {
  if (client.ws.readyState === client.ws.OPEN) {
    client.ws.send(JSON.stringify(payload));
  }
}

function broadcast(room, payload, { except } = {}) {
  for (const client of room.clients.values()) {
    if (except && client.id === except) continue;
    send(client, payload);
  }
}

function membersList(room) {
  return [...room.clients.values()].map((c) => ({
    id: c.id,
    name: c.name,
    isHost: c.id === room.hostId,
  }));
}

function broadcastMembers(room) {
  broadcast(room, { type: 'members', members: membersList(room), hostId: room.hostId });
}

function assignHost(room, clientId) {
  room.hostId = clientId;
  for (const c of room.clients.values()) {
    send(c, { type: 'hostChanged', isHost: c.id === clientId, hostId: clientId });
  }
  broadcastMembers(room);
  log(`room ${room.id}: host -> ${clientId}`);
}

function leaveRoom(client) {
  const room = client.room ? rooms.get(client.room) : null;
  if (!room) return;
  room.clients.delete(client.id);
  log(`room ${room.id}: ${client.name} (${client.id}) left — ${room.clients.size} remaining`);

  if (room.clients.size === 0) {
    rooms.delete(room.id);
    log(`room deleted: ${room.id}`);
    return;
  }

  // If the host left, promote the oldest remaining member.
  if (room.hostId === client.id) {
    const next = room.clients.values().next().value;
    assignHost(room, next.id);
  } else {
    broadcastMembers(room);
  }
}

/**
 * @typedef {Object} Client
 * @property {string} id
 * @property {string} name
 * @property {string|null} room
 * @property {import('ws').WebSocket} ws
 * @property {boolean} isAlive
 */

const wss = new WebSocketServer({ port: PORT });

wss.on('connection', (ws) => {
  /** @type {Client} */
  const client = {
    id: randomUUID(),
    name: 'Guest',
    room: null,
    ws,
    isAlive: true,
  };

  ws.on('pong', () => {
    client.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(client, { type: 'error', message: 'invalid JSON' });
    }
    handleMessage(client, msg);
  });

  ws.on('close', () => leaveRoom(client));
  ws.on('error', () => leaveRoom(client));
});

function handleMessage(client, msg) {
  switch (msg.type) {
    case 'join': {
      if (!msg.room || typeof msg.room !== 'string') {
        return send(client, { type: 'error', message: 'room code required' });
      }
      // Leave any previous room first.
      if (client.room) leaveRoom(client);

      const room = getOrCreateRoom(msg.room.trim().toUpperCase());
      client.name = (msg.name || 'Guest').toString().slice(0, 40);
      client.room = room.id;
      room.clients.set(client.id, client);

      // First person in the room becomes the host.
      const becameHost = room.hostId === null;
      if (becameHost) room.hostId = client.id;

      send(client, {
        type: 'joined',
        room: room.id,
        clientId: client.id,
        isHost: client.id === room.hostId,
        members: membersList(room),
      });

      // Newcomers immediately receive the current host state so they line up.
      if (!becameHost) {
        send(client, { type: 'sync', ...room.lastState });
      }
      broadcastMembers(room);
      log(`room ${room.id}: ${client.name} joined (host=${client.id === room.hostId})`);
      break;
    }

    case 'state': {
      const room = rooms.get(client.room);
      if (!room || room.hostId !== client.id) return; // only the host drives state
      room.lastState = {
        isPlaying: !!msg.isPlaying,
        time: Number(msg.time) || 0,
        serverTime: Date.now(),
      };
      broadcast(room, { type: 'sync', ...room.lastState }, { except: client.id });
      break;
    }

    case 'control': {
      const room = rooms.get(client.room);
      if (!room || room.hostId !== client.id) return;
      const isPlaying = msg.action === 'play' ? true : msg.action === 'pause' ? false : room.lastState.isPlaying;
      room.lastState = {
        isPlaying,
        time: Number(msg.time) || room.lastState.time,
        serverTime: Date.now(),
      };
      broadcast(room, { type: 'sync', ...room.lastState }, { except: client.id });
      break;
    }

    case 'requestSync': {
      const room = rooms.get(client.room);
      if (!room) return;
      send(client, { type: 'sync', ...room.lastState });
      break;
    }

    case 'claimHost': {
      const room = rooms.get(client.room);
      if (!room) return;
      assignHost(room, client.id);
      break;
    }

    case 'ping': {
      send(client, { type: 'pong', t: msg.t, serverTime: Date.now() });
      break;
    }

    default:
      send(client, { type: 'error', message: `unknown message type: ${msg.type}` });
  }
}

// Heartbeat: terminate connections that stop responding.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    // @ts-ignore — we tag clients via the connection handler
    const c = [...rooms.values()].flatMap((r) => [...r.clients.values()]).find((x) => x.ws === ws);
    if (c && c.isAlive === false) {
      ws.terminate();
      continue;
    }
    if (c) c.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL);

wss.on('close', () => clearInterval(heartbeat));

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

log(`2gather sync server listening on ws://localhost:${PORT}`);
