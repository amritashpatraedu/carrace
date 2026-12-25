/**
 * Shared deterministic racing simulation helpers used by the authoritative
 * multiplayer server and automated unit tests. Mirrors index.html physics.
 */

export const TRACK_LEN = 2800;
export const GATE_STEP = 400;
export const NUM_GATES = 7;
export const SIM_HZ = 60;
export const SIM_DT = 1 / SIM_HZ;
export const MAX_ROOM_PLAYERS = 16;
export const MIN_ROOM_PLAYERS = 2;

export const UPGRADE_MAX_LEVEL = 5;
export const UPGRADE_COSTS: Record<number, number> = {
  0: 150,
  1: 300,
  2: 520,
  3: 820,
  4: 1200,
};

export interface UpgradeLevels {
  speed: number;
  nitro: number;
  armor: number;
}

export interface UpgradeStats {
  topSpeed: number;
  enginePower: number;
  nitroAccel: number;
  nitroMaxSpeed: number;
  nitroDrain: number;
  nitroRegen: number;
  maxArmor: number;
  damageResist: number;
}

export interface InputState {
  seq: number;
  t: number;
  steer: number;
  g: boolean;
  b: boolean;
  n: boolean;
}

export interface CarState {
  id: string;
  name: string;
  col: number;
  archetype: 'player' | 'truck' | 'buggy' | 'muscle';
  x: number;
  s: number;
  y: number;
  h: number;
  vx: number;
  vs: number;
  vy: number;
  yaw: number;
  steer: number;
  n: number;
  air: boolean;
  boost: boolean;
  v: number;
  lat: number;
  armor: number;
  maxArmor: number;
  damageFlash: number;
  checkpoint: number;
  lap: number;
  fin: number;
  finTime: number;
  lastSeq: number;
  upgrades: UpgradeLevels;
  suspOffset: number;
  driftIntensity: number;
}

export interface EnvState {
  seed: number;
  windX: number;
  windZ: number;
  windStrength: number;
  sandstorm: number;
  timeOfDay: number;
  surfaceGrip: number;
}

export interface Obstacle {
  x: number;
  s: number;
  r: number;
}

export function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

export function sanitizeUpgrades(raw: Partial<UpgradeLevels> | undefined): UpgradeLevels {
  const lv = (n: unknown): number => {
    const v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return clamp(Math.floor(v), 0, UPGRADE_MAX_LEVEL);
  };
  return {
    speed: lv(raw?.speed),
    nitro: lv(raw?.nitro),
    armor: lv(raw?.armor),
  };
}

export function getUpgradeStats(upgrades: UpgradeLevels): UpgradeStats {
  const u = sanitizeUpgrades(upgrades);
  return {
    topSpeed: 72 + u.speed * 3.4,
    enginePower: 19.6 + u.speed * 1.15,
    nitroAccel: 21 + u.nitro * 2.6,
    nitroMaxSpeed: 86 + u.nitro * 4.2 + u.speed * 2.0,
    nitroDrain: Math.max(0.18, 0.28 - u.nitro * 0.018),
    nitroRegen: 0.08 + u.nitro * 0.014,
    maxArmor: 100 + u.armor * 25,
    damageResist: 1 - u.armor * 0.1,
  };
}

export function getRaceReward(place: number, playerCount: number, isEndless = false, distMeters = 0): number {
  if (isEndless) {
    return Math.max(25, Math.floor(distMeters / 25));
  }
  const baseTable = [300, 200, 120, 75, 55, 45];
  const base = place >= 1 && place <= baseTable.length ? baseTable[place - 1] : 40;
  const lobbyBonus = playerCount > 1 ? Math.min(180, (playerCount - 1) * 22) : 0;
  return base + lobbyBonus;
}

export function cx(s: number): number {
  return Math.sin(s * 0.006) * 28 + Math.sin(s * 0.0017) * 60;
}

export function terrainH(x: number, s: number): number {
  const d = Math.abs(x - cx(s));
  const k = ((s % 310) + 310) % 310 - 200;
  return (
    (Math.sin(s * 0.035) * Math.sin(x * 0.05) * 1.15 + Math.sin(s * 0.011 + x * 0.03) * 1.45) *
      Math.min(1, 0.3 + d / 30) +
    Math.max(0, d - 30) * 0.32 +
    Math.exp((-k * k) / 42 - (d * d) / 320) * 2.15
  );
}

/** Deterministic PRNG (Mulberry32) so all clients share identical track obstacles and weather. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildTrackObstacles(seed: number, length = TRACK_LEN): Record<number, Obstacle[]> {
  const rand = seededRng(seed ^ 0x9e3779b9);
  const buckets: Record<number, Obstacle[]> = {};
  for (let s = 72; s < length + 200; s += 80) {
    const x = cx(s) + (rand() * 2 - 1) * 10;
    const obs: Obstacle = { x, s, r: 1.35 };
    const b = (s / 20) | 0;
    (buckets[b] ??= []).push(obs);
  }
  return buckets;
}

export function computeEnvState(seed: number, raceTime: number, track: 'desert' | 'neon'): EnvState {
  const s = seed * 0.001;
  const windAngle = Math.sin(raceTime * 0.08 + s) * 0.65 + (track === 'desert' ? 0.35 : -0.2);
  const stormWave = Math.sin(raceTime * 0.065 + s * 3.1);
  const sandstorm = track === 'desert' ? clamp((stormWave - 0.55) * 2.1, 0, 0.85) : 0;
  const windStrength = (track === 'desert' ? 5.2 : 2.8) + sandstorm * 9.5 + Math.sin(raceTime * 0.4 + s) * 1.6;
  return {
    seed,
    windX: Number(Math.cos(windAngle).toFixed(3)),
    windZ: Number(Math.sin(windAngle).toFixed(3)),
    windStrength: Number(windStrength.toFixed(2)),
    sandstorm: Number(sandstorm.toFixed(3)),
    timeOfDay: track === 'desert' ? Number((0.16 + Math.sin(raceTime * 0.02 + s) * 0.04).toFixed(3)) : 0.92,
    surfaceGrip: track === 'desert' ? Number((1.0 - sandstorm * 0.14).toFixed(3)) : 0.96,
  };
}

export function createCarState(
  id: string,
  name: string,
  col: number,
  archetype: CarState['archetype'],
  slotIndex: number,
  upgrades: UpgradeLevels
): CarState {
  const row = Math.floor(slotIndex / 4);
  const laneIdx = slotIndex % 4;
  const laneOffsets = [-5.4, -1.8, 1.8, 5.4];
  const s = Math.max(-8, -row * 8);
  const x = cx(s) + laneOffsets[laneIdx];
  const y = terrainH(x, s);
  const upg = sanitizeUpgrades(upgrades);
  const stats = getUpgradeStats(upg);
  return {
    id,
    name,
    col,
    archetype,
    x,
    s,
    y,
    h: y,
    vx: 0,
    vs: 0,
    vy: 0,
    yaw: 0,
    steer: 0,
    n: 1,
    air: false,
    boost: false,
    v: 0,
    lat: 0,
    armor: stats.maxArmor,
    maxArmor: stats.maxArmor,
    damageFlash: 0,
    checkpoint: 0,
    lap: 1,
    fin: 0,
    finTime: 0,
    lastSeq: 0,
    upgrades: upg,
    suspOffset: 0,
    driftIntensity: 0,
  };
}

export function sanitizeInput(raw: unknown): InputState {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const seq = Number.isFinite(Number(o.seq)) ? Math.max(0, Math.floor(Number(o.seq))) : 0;
  const t = Number.isFinite(Number(o.t)) ? Number(o.t) : Date.now();
  const steer = Number.isFinite(Number(o.steer)) ? clamp(Number(o.steer), -1, 1) : 0;
  return {
    seq,
    t,
    steer,
    g: Boolean(o.g),
    b: Boolean(o.b),
    n: Boolean(o.n),
  };
}

export interface StepResult {
  hitSpeed: number;
  damageTaken: number;
  passedCheckpoint: boolean;
}

export function stepCarPhysics(
  c: CarState,
  k: InputState,
  dt: number,
  obstacles: Record<number, Obstacle[]>,
  env: EnvState,
  freeRoam = false,
  totalLaps = 1
): StepResult {
  const stats = getUpgradeStats(c.upgrades);
  const fx = Math.sin(c.yaw);
  const fs = Math.cos(c.yaw);
  let v = c.vx * fx + c.vs * fs;
  let lat = c.vx * fs - c.vs * fx;
  const road = Math.abs(c.x - cx(c.s)) < 13.5;

  // Armor wear softly caps peak speed when heavily damaged, never soft-locking the player
  const armorRatio = clamp(c.armor / Math.max(1, c.maxArmor), 0.15, 1);
  const dmgPenalty = armorRatio < 0.35 ? 0.88 : 1.0;

  c.boost = Boolean(k.n && c.n > 0.02);
  c.n = clamp(c.n + dt * (c.boost ? -stats.nitroDrain : stats.nitroRegen), 0, 1);
  c.damageFlash = Math.max(0, c.damageFlash - dt * 3);

  if (!c.air) {
    let a = k.g ? stats.enginePower * dmgPenalty * Math.max(0, 1 - Math.max(v, 0) / (stats.topSpeed * dmgPenalty)) : 0;
    if (c.boost) a += stats.nitroAccel * Math.max(0, 1 - v / (stats.nitroMaxSpeed * dmgPenalty));
    if (k.b) a -= v > 1 ? 30 : v > -10 ? 9 : 0;
    a -= 0.0016 * v * Math.abs(v) + (Math.abs(v) > 0.5 ? Math.sign(v) * (road ? 0.5 : 3.0) : 0);
    // Subtle crosswind push proportional to sandstorm intensity
    const crossWind = env.windX * env.windStrength * 0.04;
    lat += crossWind * dt;
    v += a * dt;
    if (!k.g && !k.b && Math.abs(v) < 0.3) v = 0;
    const grip = (road ? 6 : 3) * env.surfaceGrip;
    lat *= Math.exp(-grip * (Math.abs(k.steer) > 0.5 && v > 35 ? 0.55 : 1) * dt);
  }

  c.steer += (k.steer - c.steer) * Math.min(1, dt * 9);
  c.yaw = clamp(
    c.yaw + c.steer * 1.55 * clamp(v / 12, -1, 1) * (1 - 0.55 * Math.min(1, Math.abs(v) / 75)) * dt * (c.air ? 0.2 : 1),
    -2.4,
    2.4
  );
  c.vx = fx * v + fs * lat;
  c.vs = fs * v - fx * lat;
  c.x += c.vx * dt;
  c.s = Math.max(-25, c.s + c.vs * dt);

  if (freeRoam && c.s > TRACK_LEN + 120) {
    c.s -= TRACK_LEN;
  }

  c.lat = lat;
  c.v = v;
  c.driftIntensity = clamp(Math.abs(lat) / 14, 0, 1);

  const d = c.x - cx(c.s);
  if (Math.abs(d) > 26) {
    c.x = cx(c.s) + Math.sign(d) * 26;
    c.vx *= 0.6;
    c.vs *= 0.99;
  }

  let hitSpeed = 0;
  let damageTaken = 0;
  const bucket = (c.s / 20) | 0;
  for (let n = bucket - 1; n <= bucket + 1; n++) {
    const list = obstacles[n];
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const ob = list[i];
      const dx = c.x - ob.x;
      const ds = c.s - ob.s;
      const m = Math.hypot(dx, ds);
      const min = ob.r + 1.5;
      if (m < min && c.y < terrainH(ob.x, ob.s) + 1.6) {
        c.x = ob.x + (dx / (m || 1)) * min;
        c.s = ob.s + (ds / (m || 1)) * min;
        c.vx *= 0.6;
        c.vs *= 0.6;
        if (Math.abs(v) > hitSpeed) hitSpeed = Math.abs(v);
      }
    }
  }

  const h = terrainH(c.x, c.s);
  c.vy -= 25 * dt;
  c.y += c.vy * dt;
  if (c.y <= h) {
    if (c.air && c.vy < -7 && Math.abs(c.vy) * 3 > hitSpeed) hitSpeed = Math.abs(c.vy) * 3;
    c.vy = clamp((h - c.h) / dt, -20, 13);
    c.y = h;
  }
  c.air = c.y > h + 0.25;
  c.suspOffset = c.air ? -0.25 : clamp((h - c.h) * 0.5, -0.3, 0.3);
  c.h = h;

  if (hitSpeed > 8) {
    damageTaken = Math.max(0, (hitSpeed - 6) * 0.34 * stats.damageResist);
    c.armor = Math.max(0, c.armor - damageTaken);
    c.damageFlash = 1;
  }

  // Verified sequential checkpoint progression (anti-shortcut & anti-teleport)
  let passedCheckpoint = false;
  if (!freeRoam && !c.fin) {
    const nextGateS = (c.checkpoint + 1) * GATE_STEP;
    const totalNeededGates = NUM_GATES * totalLaps;
    const gateInLap = (c.checkpoint % NUM_GATES) + 1;
    const targetS = gateInLap * GATE_STEP;
    if (c.s >= targetS && Math.abs(c.x - cx(c.s)) <= 26) {
      c.checkpoint += 1;
      passedCheckpoint = true;
      if (c.checkpoint >= totalNeededGates) {
        c.lap = totalLaps;
      } else if (c.checkpoint % NUM_GATES === 0 && totalLaps > 1) {
        // Multi-lap wrap back to track start
        c.lap = Math.floor(c.checkpoint / NUM_GATES) + 1;
        c.s = Math.max(0, c.s - TRACK_LEN);
      }
    }
    void nextGateS;
  }

  return { hitSpeed, damageTaken, passedCheckpoint };
}

export interface CollisionEvent {
  aId: string;
  bId: string;
  x: number;
  y: number;
  s: number;
  intensity: number;
}

export function resolveCarCollisions(cars: CarState[]): CollisionEvent[] {
  const events: CollisionEvent[] = [];
  for (let i = 0; i < cars.length; i++) {
    for (let j = i + 1; j < cars.length; j++) {
      const a = cars[i];
      const b = cars[j];
      const dx = b.x - a.x;
      const ds = b.s - a.s;
      const d = Math.hypot(dx, ds);
      if (d < 3.25 && d > 0.0001 && Math.abs(a.y - b.y) < 2.2) {
        const nx = dx / d;
        const ns = ds / d;
        const push = (3.25 - d) / 2;
        const rel = (b.vx - a.vx) * nx + (b.vs - a.vs) * ns;
        a.x -= nx * push;
        a.s -= ns * push;
        b.x += nx * push;
        b.s += ns * push;
        if (rel < 0) {
          const q = rel * 0.7;
          a.vx += nx * q;
          a.vs += ns * q;
          b.vx -= nx * q;
          b.vs -= ns * q;
          const intensity = -rel * 2;
          if (intensity > 7) {
            const stA = getUpgradeStats(a.upgrades);
            const stB = getUpgradeStats(b.upgrades);
            const dmg = Math.min(28, (intensity - 5) * 0.38);
            a.armor = Math.max(0, a.armor - dmg * stA.damageResist);
            b.armor = Math.max(0, b.armor - dmg * stB.damageResist);
            a.damageFlash = b.damageFlash = 1;
            events.push({
              aId: a.id,
              bId: b.id,
              x: (a.x + b.x) * 0.5,
              y: (a.y + b.y) * 0.5 + 1.0,
              s: (a.s + b.s) * 0.5,
              intensity: Number(intensity.toFixed(1)),
            });
          }
        }
      }
    }
  }
  return events;
}

export function validateMovementIntegrity(prevS: number, prevX: number, cur: CarState, dt: number): boolean {
  const maxStepDist = (108 + 22) * Math.max(dt, 0.016) + 6;
  const moved = Math.hypot(cur.x - prevX, cur.s - prevS);
  if (!Number.isFinite(cur.x) || !Number.isFinite(cur.s) || !Number.isFinite(cur.y)) return false;
  // Allow lap wraps (>2000m backwards)
  if (prevS > TRACK_LEN - 400 && cur.s < 400) return true;
  return moved <= maxStepDist;
}

export function rankCars(cars: CarState[]): CarState[] {
  return [...cars].sort((a, b) => {
    if (a.fin && b.fin) return a.fin - b.fin;
    if (a.fin) return -1;
    if (b.fin) return 1;
    if (a.lap !== b.lap) return b.lap - a.lap;
    if (a.checkpoint !== b.checkpoint) return b.checkpoint - a.checkpoint;
    return b.s - a.s;
  });
}

export function isValidRoomCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z0-9]{6}$/.test(code);
}

export function sanitizePlayerName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Racer';
  const cleaned = raw.replace(/[^a-zA-Z0-9 _.-]/g, '').trim().slice(0, 16);
  return cleaned.length > 0 ? cleaned : 'Racer';
}

export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}
