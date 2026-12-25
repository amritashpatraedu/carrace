import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MAX_ROOM_PLAYERS,
  MIN_ROOM_PLAYERS,
  NUM_GATES,
  SIM_DT,
  TRACK_LEN,
  buildTrackObstacles,
  clamp,
  computeEnvState,
  createCarState,
  generateRoomCode,
  getRaceReward,
  isValidRoomCode,
  rankCars,
  resolveCarCollisions,
  sanitizeInput,
  sanitizePlayerName,
  sanitizeUpgrades,
  stepCarPhysics,
  validateMovementIntegrity,
  type CarState,
  type EnvState,
  type InputState,
  type Obstacle,
  type UpgradeLevels,
} from './shared/sim.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ROOM_IDLE_TTL_MS = 10 * 60 * 1000;
const DISCONNECT_GRACE_MS = 20 * 1000;
const SNAPSHOT_INTERVAL_TICKS_NORMAL = 2; // 30 Hz default (60 Hz sim / 2)
const SNAPSHOT_INTERVAL_TICKS_CROWDED = 3; // 20 Hz for 10+ players to save bandwidth
const MAX_INPUT_RATE_PER_SEC = 90;
const MAX_MSGS_PER_SEC = 120;

type RoomVisibility = 'public' | 'private' | 'friends';
type RoomMode = 'race' | 'freeroam' | 'custom';
type TrackId = 'desert' | 'neon';
type RoomPhase = 'lobby' | 'countdown' | 'racing' | 'finished';

interface PlayerSession {
  id: string;
  token: string;
  name: string;
  col: number;
  archetype: CarState['archetype'];
  upgrades: UpgradeLevels;
  spectator: boolean;
  ready: boolean;
  connected: boolean;
  disconnectedAt: number;
  ws: WebSocket | null;
  roomCode: string | null;
  input: InputState;
  lastSeq: number;
  lastClientTime: number;
  pingMs: number;
  jitterMs: number;
  lastMsgWindow: number;
  msgCount: number;
  inputWindow: number;
  inputCount: number;
  violations: number;
  lastSnapJson: Record<string, string>;
  rewardEarned: number;
}

interface Room {
  code: string;
  name: string;
  visibility: RoomVisibility;
  mode: RoomMode;
  track: TrackId;
  maxPlayers: number;
  laps: number;
  hostId: string;
  phase: RoomPhase;
  seed: number;
  createdAt: number;
  lastActivityAt: number;
  countdownEnd: number;
  raceStartTime: number;
  raceTime: number;
  tickCount: number;
  rematchAt: number;
  obstacles: Record<number, Obstacle[]>;
  env: EnvState;
  players: Map<string, PlayerSession>;
  cars: Map<string, CarState>;
  finishOrder: string[];
}

function signToken(playerId: string): string {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(playerId).digest('hex').slice(0, 24);
  return `${playerId}.${sig}`;
}

function verifyToken(token: unknown): string | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [id, sig] = parts;
  if (!/^[a-f0-9]{16}$/.test(id) || !/^[a-f0-9]{24}$/.test(sig)) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(id).digest('hex').slice(0, 24);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return id;
}

const sessions = new Map<string, PlayerSession>();
const rooms = new Map<string, Room>();
const metrics = {
  totalConnections: 0,
  totalRacesFinished: 0,
  packetsIn: 0,
  packetsOut: 0,
  rejectedPackets: 0,
  startedAt: Date.now(),
};

function sendJson(ws: WebSocket | null, payload: unknown): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
    metrics.packetsOut++;
  } catch {
    // Ignore write failure on dying socket
  }
}

function broadcastRoom(room: Room, payload: unknown): void {
  const raw = JSON.stringify(payload);
  for (const p of room.players.values()) {
    if (p.connected && p.ws && p.ws.readyState === WebSocket.OPEN) {
      try {
        p.ws.send(raw);
        metrics.packetsOut++;
      } catch {
        // Ignore dead socket
      }
    }
  }
}

function publicRoomSummary(r: Room) {
  let activeCount = 0;
  let spectatorCount = 0;
  for (const p of r.players.values()) {
    if (!p.connected && Date.now() - p.disconnectedAt > DISCONNECT_GRACE_MS) continue;
    if (p.spectator) spectatorCount++;
    else activeCount++;
  }
  return {
    code: r.code,
    name: r.name,
    visibility: r.visibility,
    mode: r.mode,
    track: r.track,
    maxPlayers: r.maxPlayers,
    laps: r.laps,
    phase: r.phase,
    players: activeCount,
    spectators: spectatorCount,
  };
}

function serializeRoomState(room: Room) {
  const playerList = [];
  for (const p of room.players.values()) {
    const car = room.cars.get(p.id);
    playerList.push({
      id: p.id,
      name: p.name,
      col: p.col,
      archetype: p.archetype,
      ready: p.ready,
      spectator: p.spectator,
      connected: p.connected,
      isHost: p.id === room.hostId,
      pingMs: Math.round(p.pingMs),
      upgrades: p.upgrades,
      rewardEarned: p.rewardEarned,
      fin: car?.fin || 0,
      finTime: car?.finTime || 0,
    });
  }
  return {
    type: 'room_state',
    code: room.code,
    name: room.name,
    visibility: room.visibility,
    mode: room.mode,
    track: room.track,
    maxPlayers: room.maxPlayers,
    laps: room.laps,
    hostId: room.hostId,
    phase: room.phase,
    seed: room.seed,
    env: room.env,
    serverTime: Date.now(),
    rematchIn: room.rematchAt ? Math.max(0, Math.ceil((room.rematchAt - Date.now()) / 1000)) : 0,
    players: playerList,
  };
}

function getOnlineCount(): number {
  let c = 0;
  for (const s of sessions.values()) if (s.connected) c++;
  return c;
}

function getPublicLobbies() {
  const list = [];
  for (const r of rooms.values()) {
    if (r.visibility === 'public' && (r.phase === 'lobby' || r.mode === 'freeroam' || r.phase === 'racing')) {
      list.push(publicRoomSummary(r));
    }
  }
  return list.sort((a, b) => b.players - a.players).slice(0, 40);
}

function createRoom(host: PlayerSession, opts: Record<string, unknown>): Room {
  let code = generateRoomCode();
  while (rooms.has(code)) code = generateRoomCode();
  const vis: RoomVisibility = opts.visibility === 'private' || opts.visibility === 'friends' ? opts.visibility : 'public';
  const mode: RoomMode = opts.mode === 'freeroam' || opts.mode === 'custom' ? opts.mode : 'race';
  const track: TrackId = opts.track === 'neon' ? 'neon' : 'desert';
  const maxPlayers = clamp(Math.floor(Number(opts.maxPlayers) || 8), MIN_ROOM_PLAYERS, MAX_ROOM_PLAYERS);
  const laps = mode === 'freeroam' ? 1 : clamp(Math.floor(Number(opts.laps) || 1), 1, 5);
  const seed = Math.floor(Math.random() * 1_000_000_000);
  const rawName = typeof opts.name === 'string' ? opts.name.replace(/[^a-zA-Z0-9 _.-]/g, '').trim().slice(0, 24) : '';
  const room: Room = {
    code,
    name: rawName || `${host.name}'s Canyon`,
    visibility: vis,
    mode,
    track,
    maxPlayers,
    laps,
    hostId: host.id,
    phase: 'lobby',
    seed,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    countdownEnd: 0,
    raceStartTime: 0,
    raceTime: 0,
    tickCount: 0,
    rematchAt: 0,
    obstacles: buildTrackObstacles(seed),
    env: computeEnvState(seed, 0, track),
    players: new Map(),
    cars: new Map(),
    finishOrder: [],
  };
  rooms.set(code, room);
  addPlayerToRoom(room, host, false);
  return room;
}

function addPlayerToRoom(room: Room, player: PlayerSession, asSpectator: boolean): { ok: boolean; error?: string } {
  if (player.roomCode && player.roomCode !== room.code) {
    removePlayerFromRoom(player);
  }
  const existing = room.players.get(player.id);
  if (existing) {
    existing.connected = true;
    existing.disconnectedAt = 0;
    existing.spectator = asSpectator;
    room.lastActivityAt = Date.now();
    broadcastRoom(room, serializeRoomState(room));
    return { ok: true };
  }
  let racers = 0;
  for (const p of room.players.values()) if (!p.spectator) racers++;
  const spectate = asSpectator || racers >= room.maxPlayers || (room.phase === 'racing' && room.mode !== 'freeroam');
  player.roomCode = room.code;
  player.spectator = spectate;
  player.ready = false;
  player.rewardEarned = 0;
  player.lastSeq = 0;
  player.lastSnapJson = {};
  room.players.set(player.id, player);
  if (!spectate && (room.phase === 'lobby' || room.mode === 'freeroam' || room.phase === 'countdown')) {
    const slot = room.cars.size;
    room.cars.set(player.id, createCarState(player.id, player.name, player.col, player.archetype, slot, player.upgrades));
  }
  room.lastActivityAt = Date.now();
  broadcastRoom(room, serializeRoomState(room));
  if (room.phase === 'racing' && room.mode === 'freeroam' && !spectate) {
    // Immediate full state snapshot for late-joining free-roam players
    sendJson(player.ws, buildFullSnapshot(room, player.id));
  }
  return { ok: true };
}

function removePlayerFromRoom(player: PlayerSession): void {
  if (!player.roomCode) return;
  const room = rooms.get(player.roomCode);
  player.roomCode = null;
  player.ready = false;
  if (!room) return;
  room.players.delete(player.id);
  room.cars.delete(player.id);
  room.lastActivityAt = Date.now();
  if (room.players.size === 0) {
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === player.id) {
    // Automatic host migration to oldest connected active player
    let nextHost: PlayerSession | null = null;
    for (const p of room.players.values()) {
      if (p.connected && !p.spectator) { nextHost = p; break; }
    }
    if (!nextHost) {
      for (const p of room.players.values()) { if (p.connected) { nextHost = p; break; } }
    }
    if (!nextHost) nextHost = room.players.values().next().value || null;
    if (nextHost) room.hostId = nextHost.id;
  }
  broadcastRoom(room, serializeRoomState(room));
}

function startRoomRace(room: Room): void {
  room.cars.clear();
  room.finishOrder = [];
  room.raceTime = 0;
  room.tickCount = 0;
  room.rematchAt = 0;
  room.seed = Math.floor(Math.random() * 1_000_000_000);
  room.obstacles = buildTrackObstacles(room.seed);
  room.env = computeEnvState(room.seed, 0, room.track);
  let slot = 0;
  for (const p of room.players.values()) {
    p.lastSeq = 0;
    p.rewardEarned = 0;
    p.lastSnapJson = {};
    p.input = { seq: 0, t: Date.now(), steer: 0, g: false, b: false, n: false };
    if (!p.spectator) {
      room.cars.set(p.id, createCarState(p.id, p.name, p.col, p.archetype, slot++, p.upgrades));
    }
  }
  room.phase = room.mode === 'freeroam' ? 'racing' : 'countdown';
  room.countdownEnd = room.mode === 'freeroam' ? Date.now() : Date.now() + 3400;
  room.raceStartTime = room.countdownEnd;
  room.lastActivityAt = Date.now();
  broadcastRoom(room, serializeRoomState(room));
  if (room.phase === 'countdown') {
    broadcastRoom(room, { type: 'countdown', startAt: room.countdownEnd, serverTime: Date.now(), seed: room.seed });
  } else {
    for (const p of room.players.values()) {
      sendJson(p.ws, buildFullSnapshot(room, p.id));
    }
  }
}

function compactCar(c: CarState) {
  return [
    c.id,
    Number(c.x.toFixed(2)),
    Number(c.s.toFixed(2)),
    Number(c.y.toFixed(2)),
    Number(c.vx.toFixed(2)),
    Number(c.vs.toFixed(2)),
    Number(c.vy.toFixed(2)),
    Number(c.yaw.toFixed(3)),
    Number(c.steer.toFixed(2)),
    Number(c.v.toFixed(2)),
    Number(c.n.toFixed(2)),
    c.boost ? 1 : 0,
    c.air ? 1 : 0,
    Math.round(c.armor),
    c.maxArmor,
    c.checkpoint,
    c.lap,
    c.fin,
    Number(c.finTime.toFixed(2)),
    Number(c.suspOffset.toFixed(2)),
    Number(c.driftIntensity.toFixed(2)),
    c.damageFlash > 0.1 ? 1 : 0,
  ];
}

function buildFullSnapshot(room: Room, forPlayerId: string) {
  const me = room.players.get(forPlayerId);
  const carsArr = [];
  for (const c of room.cars.values()) carsArr.push(compactCar(c));
  return {
    type: 'snapshot',
    full: true,
    t: Date.now(),
    rt: Number(room.raceTime.toFixed(3)),
    ack: me ? me.lastSeq : 0,
    env: room.env,
    cars: carsArr,
  };
}

function broadcastRoomSnapshot(room: Room): void {
  const fullCars = new Map<string, ReturnType<typeof compactCar>>();
  const serialized = new Map<string, string>();
  for (const c of room.cars.values()) {
    const arr = compactCar(c);
    fullCars.set(c.id, arr);
    serialized.set(c.id, JSON.stringify(arr));
  }
  const forceFull = room.tickCount % 60 === 0; // Periodic keyframe every 1s for packet-loss recovery
  const now = Date.now();
  for (const p of room.players.values()) {
    if (!p.connected || !p.ws || p.ws.readyState !== WebSocket.OPEN) continue;
    const changed = [];
    for (const [cid, arr] of fullCars.entries()) {
      const s = serialized.get(cid)!;
      if (forceFull || cid === p.id || p.lastSnapJson[cid] !== s) {
        changed.push(arr);
        p.lastSnapJson[cid] = s;
      }
    }
    sendJson(p.ws, {
      type: 'snapshot',
      full: forceFull,
      t: now,
      rt: Number(room.raceTime.toFixed(3)),
      ack: p.lastSeq,
      env: room.env,
      cars: changed,
    });
  }
}

// =====================================================================
// Authoritative 60 Hz Fixed-Timestep Simulation Loop
// =====================================================================
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    // Cleanup long-disconnected players & idle rooms
    for (const p of room.players.values()) {
      if (!p.connected && now - p.disconnectedAt > DISCONNECT_GRACE_MS) {
        removePlayerFromRoom(p);
      }
    }
    if (!rooms.has(room.code)) continue;
    if (room.players.size === 0 || (now - room.lastActivityAt > ROOM_IDLE_TTL_MS && room.phase === 'lobby')) {
      rooms.delete(room.code);
      continue;
    }

    if (room.phase === 'countdown') {
      if (now >= room.countdownEnd) {
        room.phase = 'racing';
        room.raceStartTime = now;
        room.raceTime = 0;
        broadcastRoom(room, serializeRoomState(room));
      }
      continue;
    }

    if (room.phase === 'finished') {
      if (room.rematchAt && now >= room.rematchAt) {
        startRoomRace(room);
      }
      continue;
    }

    if (room.phase !== 'racing') continue;

    room.raceTime += SIM_DT;
    room.tickCount++;
    if (room.tickCount % 30 === 0) {
      room.env = computeEnvState(room.seed, room.raceTime, room.track);
    }

    const carList: CarState[] = [];
    for (const [pid, car] of room.cars.entries()) {
      const p = room.players.get(pid);
      if (!p) continue;
      carList.push(car);
      const prevS = car.s;
      const prevX = car.x;
      const inp = p.connected ? p.input : { seq: p.lastSeq, t: now, steer: 0, g: false, b: true, n: false };
      stepCarPhysics(car, inp, SIM_DT, room.obstacles, room.env, room.mode === 'freeroam', room.laps);
      if (!validateMovementIntegrity(prevS, prevX, car, SIM_DT)) {
        // Hard anti-cheat rollback on impossible displacement
        car.x = prevX;
        car.s = prevS;
        car.vx = 0;
        car.vs = 0;
        p.violations++;
      }

      // Check verified race finish
      if (room.mode !== 'freeroam' && !car.fin && car.checkpoint >= NUM_GATES * room.laps && car.s >= 0) {
        // Minimum physically plausible race time guard
        const minPossibleTime = (TRACK_LEN * room.laps) / 115;
        if (room.raceTime >= minPossibleTime) {
          car.fin = room.finishOrder.length + 1;
          car.finTime = room.raceTime;
          room.finishOrder.push(pid);
          p.rewardEarned = getRaceReward(car.fin, room.cars.size);
          broadcastRoom(room, {
            type: 'player_finish',
            id: pid,
            name: p.name,
            place: car.fin,
            time: Number(car.finTime.toFixed(2)),
            reward: p.rewardEarned,
          });
        }
      }
    }

    // Authoritative car-to-car collisions
    const collisions = resolveCarCollisions(carList);
    if (collisions.length > 0) {
      broadcastRoom(room, { type: 'collision', events: collisions });
    }

    // Complete race once all connected racers finish
    if (room.mode !== 'freeroam' && room.cars.size > 0 && room.finishOrder.length >= room.cars.size) {
      room.phase = 'finished';
      room.rematchAt = now + 12_000;
      metrics.totalRacesFinished++;
      const ranked = rankCars(carList).map((c, idx) => {
        const ps = room.players.get(c.id);
        return {
          id: c.id,
          name: c.name,
          place: c.fin || idx + 1,
          time: Number((c.finTime || room.raceTime).toFixed(2)),
          reward: ps?.rewardEarned || 0,
          col: c.col,
        };
      });
      broadcastRoom(room, {
        type: 'finish',
        results: ranked,
        rematchIn: 12,
        serverTime: now,
      });
      broadcastRoom(room, serializeRoomState(room));
    }

    const snapEvery = room.cars.size >= 10 ? SNAPSHOT_INTERVAL_TICKS_CROWDED : SNAPSHOT_INTERVAL_TICKS_NORMAL;
    if (room.tickCount % snapEvery === 0) {
      broadcastRoomSnapshot(room);
    }
  }
}, 1000 / 60);

// =====================================================================
// Express HTTP + REST API + Vite Middleware
// =====================================================================
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    online: getOnlineCount(),
    rooms: rooms.size,
    totalRacesFinished: metrics.totalRacesFinished,
    uptimeSec: Math.round((Date.now() - metrics.startedAt) / 1000),
    simHz: 60,
    packetsIn: metrics.packetsIn,
    packetsOut: metrics.packetsOut,
    rejectedPackets: metrics.rejectedPackets,
  });
});

app.get('/api/lobbies', (_req, res) => {
  res.json({
    online: getOnlineCount(),
    lobbies: getPublicLobbies(),
    serverTime: Date.now(),
  });
});

app.get('/api/qr', async (req, res) => {
  const code = String(req.query.room || '').toUpperCase();
  if (!isValidRoomCode(code)) {
    res.status(400).send('Invalid room code');
    return;
  }
  const hostRaw = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  const safeHost = /^[a-zA-Z0-9.:-]+$/.test(hostRaw) ? hostRaw : 'localhost:3000';
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const inviteUrl = `${proto}://${safeHost}/?room=${code}`;
  try {
    const svg = await QRCode.toString(inviteUrl, { type: 'svg', margin: 1, width: 180, color: { dark: '#1a0f08', light: '#fff7ec' } });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(svg);
  } catch {
    res.status(500).send('QR error');
  }
});

// =====================================================================
// WebSocket Server on /ws (Same Port 3000)
// =====================================================================
const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 4096,
  verifyClient: (info, cb) => {
    const origin = info.origin;
    if (!origin) { cb(true); return; } // Allow non-browser automated test clients
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const reqHost = String(info.req.headers['x-forwarded-host'] || info.req.headers.host || '').split(',')[0].trim().toLowerCase();
      if (!reqHost || originHost === reqHost || originHost.startsWith('localhost:') || originHost.startsWith('127.0.0.1:')) {
        cb(true);
      } else {
        cb(false, 403, 'Origin mismatch');
      }
    } catch {
      cb(false, 403, 'Invalid origin');
    }
  },
});

function handleWsMessage(session: PlayerSession, raw: string): void {
  const now = Date.now();
  // Per-session message rate limit
  if (now - session.lastMsgWindow > 1000) {
    session.lastMsgWindow = now;
    session.msgCount = 0;
  }
  if (++session.msgCount > MAX_MSGS_PER_SEC) {
    metrics.rejectedPackets++;
    return;
  }

  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      metrics.rejectedPackets++;
      return;
    }
    msg = parsed as Record<string, unknown>;
  } catch {
    metrics.rejectedPackets++;
    return;
  }
  metrics.packetsIn++;

  const type = String(msg.type || '');
  if (type === 'ping') {
    const ct = Number.isFinite(Number(msg.t)) ? Number(msg.t) : now;
    sendJson(session.ws, { type: 'pong', t: ct, serverTime: now, online: getOnlineCount() });
    return;
  }

  if (type === 'auth') {
    session.name = sanitizePlayerName(msg.name);
    session.col = clamp(Math.floor(Number(msg.col) || 0), 0, 3);
    const arch = msg.archetype;
    session.archetype = arch === 'truck' || arch === 'buggy' || arch === 'muscle' ? arch : 'player';
    session.upgrades = sanitizeUpgrades(msg.upgrades as Partial<UpgradeLevels>);
    if (session.roomCode) {
      const r = rooms.get(session.roomCode);
      if (r) {
        const car = r.cars.get(session.id);
        if (car && r.phase === 'lobby') {
          car.name = session.name;
          car.col = session.col;
          car.upgrades = session.upgrades;
        }
        broadcastRoom(r, serializeRoomState(r));
      }
    }
    sendJson(session.ws, {
      type: 'welcome',
      id: session.id,
      token: session.token,
      name: session.name,
      online: getOnlineCount(),
      serverTime: now,
      roomCode: session.roomCode,
    });
    return;
  }

  if (type === 'rtt_report') {
    const rtt = Number(msg.rtt);
    if (Number.isFinite(rtt) && rtt >= 0 && rtt < 10_000) {
      const diff = Math.abs(rtt - session.pingMs);
      session.jitterMs = session.jitterMs * 0.8 + diff * 0.2;
      session.pingMs = session.pingMs ? session.pingMs * 0.7 + rtt * 0.3 : rtt;
    }
    return;
  }

  if (type === 'list_lobbies') {
    sendJson(session.ws, { type: 'lobbies', online: getOnlineCount(), lobbies: getPublicLobbies() });
    return;
  }

  if (type === 'create_room') {
    const room = createRoom(session, msg);
    sendJson(session.ws, serializeRoomState(room));
    return;
  }

  if (type === 'quick_race') {
    const wantTrack = msg.track === 'neon' ? 'neon' : 'desert';
    let target: Room | null = null;
    for (const r of rooms.values()) {
      if (r.visibility === 'public' && r.mode === 'race' && r.phase === 'lobby' && r.track === wantTrack) {
        let count = 0;
        for (const p of r.players.values()) if (!p.spectator) count++;
        if (count < r.maxPlayers) { target = r; break; }
      }
    }
    if (!target) {
      target = createRoom(session, {
        name: wantTrack === 'neon' ? 'Public Neon Sprint' : 'Public Canyon Race',
        visibility: 'public',
        mode: 'race',
        track: wantTrack,
        maxPlayers: 8,
        laps: 1,
      });
    } else {
      addPlayerToRoom(target, session, false);
    }
    sendJson(session.ws, serializeRoomState(target));
    return;
  }

  if (type === 'join_room') {
    const code = String(msg.code || '').toUpperCase().trim();
    if (!isValidRoomCode(code)) {
      sendJson(session.ws, { type: 'error', message: 'Enter a valid 6-character room code.' });
      return;
    }
    const room = rooms.get(code);
    if (!room) {
      sendJson(session.ws, { type: 'error', message: `Room ${code} was not found.` });
      return;
    }
    const asSpec = Boolean(msg.spectate);
    const res = addPlayerToRoom(room, session, asSpec);
    if (!res.ok) {
      sendJson(session.ws, { type: 'error', message: res.error || 'Could not join room.' });
      return;
    }
    sendJson(session.ws, serializeRoomState(room));
    return;
  }

  if (type === 'leave_room') {
    removePlayerFromRoom(session);
    sendJson(session.ws, { type: 'left_room', online: getOnlineCount() });
    return;
  }

  if (type === 'ready') {
    if (!session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.phase !== 'lobby') return;
    session.ready = Boolean(msg.ready);
    room.lastActivityAt = now;
    broadcastRoom(room, serializeRoomState(room));
    return;
  }

  if (type === 'spectate') {
    if (!session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.phase !== 'lobby') return;
    const wantSpec = Boolean(msg.spectator);
    session.spectator = wantSpec;
    if (wantSpec) room.cars.delete(session.id);
    else if (!room.cars.has(session.id)) {
      let racers = 0;
      for (const p of room.players.values()) if (!p.spectator) racers++;
      if (racers <= room.maxPlayers) {
        room.cars.set(session.id, createCarState(session.id, session.name, session.col, session.archetype, room.cars.size, session.upgrades));
      } else {
        session.spectator = true;
      }
    }
    broadcastRoom(room, serializeRoomState(room));
    return;
  }

  if (type === 'update_room') {
    if (!session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.hostId !== session.id || room.phase !== 'lobby') return;
    if (msg.track === 'desert' || msg.track === 'neon') room.track = msg.track;
    if (msg.mode === 'race' || msg.mode === 'freeroam' || msg.mode === 'custom') room.mode = msg.mode;
    if (msg.visibility === 'public' || msg.visibility === 'private' || msg.visibility === 'friends') room.visibility = msg.visibility;
    if (msg.maxPlayers !== undefined) room.maxPlayers = clamp(Math.floor(Number(msg.maxPlayers) || 8), MIN_ROOM_PLAYERS, MAX_ROOM_PLAYERS);
    if (msg.laps !== undefined) room.laps = room.mode === 'freeroam' ? 1 : clamp(Math.floor(Number(msg.laps) || 1), 1, 5);
    room.env = computeEnvState(room.seed, 0, room.track);
    room.lastActivityAt = now;
    broadcastRoom(room, serializeRoomState(room));
    return;
  }

  if (type === 'start_race') {
    if (!session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.hostId !== session.id || (room.phase !== 'lobby' && room.phase !== 'finished')) return;
    let racers = 0;
    for (const p of room.players.values()) if (!p.spectator) racers++;
    if (racers < 1) {
      sendJson(session.ws, { type: 'error', message: 'Need at least 1 driver to start.' });
      return;
    }
    startRoomRace(room);
    return;
  }

  if (type === 'rematch') {
    if (!session.roomCode) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.phase !== 'finished') return;
    session.ready = true;
    // Host rematch starts immediately; others trigger countdown if not already running
    if (room.hostId === session.id) startRoomRace(room);
    else if (!room.rematchAt || room.rematchAt > now + 5000) {
      room.rematchAt = now + 4000;
      broadcastRoom(room, serializeRoomState(room));
    }
    return;
  }

  if (type === 'input') {
    if (!session.roomCode || session.spectator) return;
    const room = rooms.get(session.roomCode);
    if (!room || room.phase !== 'racing') return;
    if (now - session.inputWindow > 1000) {
      session.inputWindow = now;
      session.inputCount = 0;
    }
    if (++session.inputCount > MAX_INPUT_RATE_PER_SEC) {
      metrics.rejectedPackets++;
      return;
    }
    const clean = sanitizeInput(msg);
    // Reject stale / replayed sequence numbers
    if (clean.seq > 0 && clean.seq <= session.lastSeq) {
      metrics.rejectedPackets++;
      return;
    }
    session.input = clean;
    if (clean.seq > 0) session.lastSeq = clean.seq;
    session.lastClientTime = clean.t;
    room.lastActivityAt = now;
    return;
  }
}

wss.on('connection', (ws, req) => {
  metrics.totalConnections++;
  const urlObj = new URL(req.url || '/ws', 'http://localhost');
  const providedToken = urlObj.searchParams.get('token');
  const verifiedId = verifyToken(providedToken);
  let session: PlayerSession | undefined;

  if (verifiedId && sessions.has(verifiedId)) {
    session = sessions.get(verifiedId)!;
    // Prevent duplicate live socket for same session
    if (session.ws && session.ws !== ws && session.ws.readyState === WebSocket.OPEN) {
      try { session.ws.close(4001, 'Replaced by newer connection'); } catch {}
    }
    session.ws = ws;
    session.connected = true;
    session.disconnectedAt = 0;
  } else {
    const id = crypto.randomBytes(8).toString('hex');
    session = {
      id,
      token: signToken(id),
      name: 'Racer',
      col: 0,
      archetype: 'player',
      upgrades: { speed: 0, nitro: 0, armor: 0 },
      spectator: false,
      ready: false,
      connected: true,
      disconnectedAt: 0,
      ws,
      roomCode: null,
      input: { seq: 0, t: Date.now(), steer: 0, g: false, b: false, n: false },
      lastSeq: 0,
      lastClientTime: 0,
      pingMs: 0,
      jitterMs: 0,
      lastMsgWindow: 0,
      msgCount: 0,
      inputWindow: 0,
      inputCount: 0,
      violations: 0,
      lastSnapJson: {},
      rewardEarned: 0,
    };
    sessions.set(id, session);
  }

  sendJson(ws, {
    type: 'welcome',
    id: session.id,
    token: session.token,
    name: session.name,
    online: getOnlineCount(),
    serverTime: Date.now(),
    roomCode: session.roomCode,
  });

  if (session.roomCode) {
    const r = rooms.get(session.roomCode);
    if (r) {
      sendJson(ws, serializeRoomState(r));
      if (r.phase === 'racing') sendJson(ws, buildFullSnapshot(r, session.id));
    } else {
      session.roomCode = null;
    }
  }

  const activeSession = session;
  ws.on('message', (data) => {
    handleWsMessage(activeSession, data.toString());
  });

  ws.on('close', () => {
    if (activeSession.ws !== ws) return;
    activeSession.connected = false;
    activeSession.disconnectedAt = Date.now();
    activeSession.ws = null;
    if (activeSession.roomCode) {
      const r = rooms.get(activeSession.roomCode);
      if (r) broadcastRoom(r, serializeRoomState(r));
    }
  });

  ws.on('error', () => {
    // Handled by close event
  });
});

// Mount Vite middleware in dev, serve dist/ in production
async function start(): Promise<void> {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: process.env.DISABLE_HMR !== 'true' },
      appType: 'mpa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.resolve(distDir, 'index.html');
      if (fs.existsSync(indexFile)) res.sendFile(indexFile);
      else res.status(404).send('Build missing');
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Desert Fury multiplayer server running on http://0.0.0.0:${PORT} (ws /ws)`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
