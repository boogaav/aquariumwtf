/**
 * Authoritative world simulation. Owns ALL game state — positions, weights,
 * bites, food, round lifecycle. Clients (WebSocket or HTTP agents) only ever
 * submit inputs; nothing they send is trusted as state.
 *
 * Pure logic: no sockets, no timers. The host calls tick(now) and drains
 * emitted events, which makes every rule unit-testable with a fake clock.
 */
import { randomUUID } from 'node:crypto';
import {
  TANK_HALF, MIN_WEIGHT,
  BITE_COOLDOWN_MS, SPAWN_IMMUNITY_MS, EVENT_DURATION_MS, AGENT_TIMEOUT_MS,
  PRIZE_POOL_WALLET, LAMPORTS_PER_SOL, MIN_DEPOSIT_SOL, CASHOUT_MS,
  weightForSol, solForWeight, solToLamports,
  speedFor, biteRangeFor, biteDamage,
} from '../../shared/constants';

/** Treasury "house" demo account — free, showcase-only, excluded from payouts. */
const DEMO_TICKETS = 999;
import type { GameEvent, NetFood, NetPlayer, Phase, SnapshotMsg, Standing } from '../../shared/protocol';

function shortWallet(w: string | null): string {
  return w ? `${w.slice(0, 4)}…${w.slice(-4)}` : '';
}

/** Payout rank: most kills, then biggest, then earliest into the tank. */
function rankSurvivors(a: Player, b: Player): number {
  return b.kills - a.kills || b.weight - a.weight || a.joinedAt - b.joinedAt;
}

/**
 * Optional durable persistence. Implemented by store.ts (Supabase); omitted in
 * tests / local dev (then the world is purely in-memory). All calls are
 * fire-and-forget — the simulation never awaits the database.
 */
export interface WorldStore {
  saveBalance(wallet: string, tickets: number): void;
  saveStaked(eventStartsAt: number, ticketsStaked: number): void;
}

export interface Vec3 { x: number; y: number; z: number }

export interface BiteRecord { attacker: string; damage: number; at: number }

export interface Player {
  id: string;               // public id, shown in snapshots
  secret: string | null;    // auth token for HTTP agents (null for ws players)
  name: string;
  color: string;
  isBot: boolean;
  /** Treasury demo fish — plays free to showcase the tank, never wins. */
  house: boolean;
  /** Solana wallet (base58). Required for humans; optional for agents. */
  wallet: string | null;
  pos: Vec3;
  vel: Vec3;
  desired: Vec3;            // unit direction the player wants to swim
  moveTarget: Vec3 | null;  // agents steer toward a point; cleared on arrival
  weight: number;           // SOL inside the fish × WEIGHT_PER_SOL
  maxWeight: number;
  kills: number;
  /** Entry-token balance. Demo top-up at join until on-chain deposits land. */
  tokens: number;
  /** Verified deposited lamports awaiting spawn (consumed → fish weight). */
  depositLamports: number;
  /** 0 = not cashing out; else the timestamp the wind-down completes. */
  cashOutAt: number;
  dead: boolean;
  spectator: boolean;       // joined, waiting to spawn (no deposit yet)
  participant: boolean;     // swimming in the tank
  immuneUntil: number;
  lastBiteAt: number;
  killerName: string;
  joinedAt: number;
  lastSeenAt: number;       // agents only — drives the inactivity timeout
  biteQueued: { targetId: string | null } | null;
  pendingBites: BiteRecord[]; // inbox drained by the agent "status" action
}

export interface Food extends NetFood {}

function clamp(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

function dist(a: Vec3, b: Vec3) {
  const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function randomPos(): Vec3 {
  return {
    x: (Math.random() - 0.5) * TANK_HALF.x * 1.6,
    y: (Math.random() - 0.5) * TANK_HALF.y * 0.8,
    z: (Math.random() - 0.5) * TANK_HALF.z * 1.6,
  };
}

export class World {
  players = new Map<string, Player>();
  /** No plankton in the SOL game (free weight would mint unbacked SOL). */
  food: Food[] = [];
  /** The tank is a continuous cash game — always live, no timer. */
  phase: Phase = 'live';
  // Kept for snapshot/protocol compatibility; unused in the continuous game.
  readonly eventStartsAt: number;
  readonly eventEndsAt: number;
  ticketsStaked = 0;
  hallOfFame: { name: string; wallet: string; weight: number; kills: number; share: number; at: number }[] = [];

  private events: GameEvent[] = [];
  private lastTickAt = 0;
  private secretIndex = new Map<string, string>(); // secret → player id
  /** Ticket balances of signed-in wallets, kept across disconnects. */
  private walletBalances = new Map<string, number>();
  /** Verified SOL deposits (lamports) awaiting spawn, per wallet. */
  private solDeposits = new Map<string, number>();
  /** Cashed-out SOL (lamports) awaiting on-chain payout (Phase 2), per wallet. */
  pendingWithdrawals = new Map<string, number>();
  private store?: WorldStore;
  /**
   * Complete roster of everyone who has entered this event, RETAINED after a
   * fish dies or disconnects — the survivor board's source of truth so the
   * record never loses a player. Keyed by wallet (stable across rejoin) or,
   * for wallet-less agents, their session id.
   */
  private roster = new Map<string, { name: string; wallet: string; weight: number; kills: number; bot: boolean; alive: boolean }>();

  constructor(opts: { startsAt?: number; endsAt?: number; store?: WorldStore } = {}) {
    const start = opts.startsAt ?? Date.now();
    this.eventStartsAt = start;
    this.eventEndsAt = opts.endsAt ?? start + EVENT_DURATION_MS;
    this.store = opts.store;
  }

  /**
   * Restore persisted economy state at boot (before any player joins): wallet
   * ticket balances and the staked prize-pool counter for THIS event window.
   */
  hydrate(balances: Map<string, number>, ticketsStaked: number): void {
    this.walletBalances = new Map(balances);
    this.ticketsStaked = ticketsStaked;
  }

  // ─── joining / leaving ───────────────────────────────────────────

  /** Returns an error string or the created player. */
  join(name: string, color: string, isBot: boolean, now: number, wallet: string | null = null): { error: string } | { player: Player } {
    const trimmed = (name || '').trim().slice(0, 16);
    if (!trimmed) return { error: 'Name required' };
    const taken = [...this.players.values()].some(
      (p) => p.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (taken) return { error: 'Name already taken' };
    // DEV_ALLOW_NO_WALLET is for local testing only — never set in production
    if (!isBot && !wallet && process.env.DEV_ALLOW_NO_WALLET !== '1') {
      return { error: 'A Solana wallet is required to play — or just spectate' };
    }
    if (wallet) {
      const walletInUse = [...this.players.values()].some((p) => p.wallet === wallet);
      if (walletInUse) return { error: 'This wallet is already in the tank (another tab or device?)' };
    }

    const house = !!wallet && wallet === PRIZE_POOL_WALLET;
    const player: Player = {
      id: randomUUID().slice(0, 8),
      secret: isBot ? randomUUID() : null,
      name: trimmed,
      color: color || '#70a1ff',
      isBot,
      house,
      wallet,
      pos: randomPos(),
      vel: { x: 0, y: 0, z: 0 },
      desired: { x: 0, y: 0, z: 0 },
      moveTarget: null,
      weight: 1,              // placeholder until enter() sets it from the deposit
      maxWeight: 1,
      kills: 0,
      tokens: 0,              // legacy field, unused in the SOL game
      depositLamports: 0,
      cashOutAt: 0,
      dead: false,
      spectator: true,        // a watching ghost until they stake a deposit
      participant: false,
      immuneUntil: now + SPAWN_IMMUNITY_MS,
      lastBiteAt: 0,
      killerName: '',
      joinedAt: now,
      lastSeenAt: now,
      biteQueued: null,
      pendingBites: [],
    };
    this.players.set(player.id, player);
    if (player.secret) this.secretIndex.set(player.secret, player.id);
    this.emit({ kind: 'join', name: player.name });
    // Deposited SOL (or the house demo) drops you straight into the tank.
    const funded = house || (wallet ? (this.solDeposits.get(wallet) ?? 0) >= solToLamports(MIN_DEPOSIT_SOL) : false);
    if (funded) this.enter(player.id, now);
    return { player };
  }

  leave(id: string) {
    const p = this.players.get(id);
    if (!p) return;
    if (p.wallet) {
      this.walletBalances.set(p.wallet, p.tokens);
      this.store?.saveBalance(p.wallet, p.tokens);
    }
    // Keep departed participants on the survivor board, marked no longer alive.
    this.recordRoster(p, false);
    this.players.delete(id);
    if (p.secret) this.secretIndex.delete(p.secret);
    this.emit({ kind: 'leave', name: p.name });
  }

  bySecret(secret: string): Player | undefined {
    const id = this.secretIndex.get(secret);
    return id ? this.players.get(id) : undefined;
  }

  /** Credit verified on-chain ticket purchases to the paying wallet. */
  creditDeposit(wallet: string, tickets: number): number {
    const live = [...this.players.values()].find((p) => p.wallet === wallet);
    if (live) {
      live.tokens += tickets;
      this.walletBalances.set(wallet, live.tokens);
      this.store?.saveBalance(wallet, live.tokens);
      return live.tokens;
    }
    const balance = (this.walletBalances.get(wallet) ?? 0) + tickets;
    this.walletBalances.set(wallet, balance);
    this.store?.saveBalance(wallet, balance);
    return balance;
  }

  balanceOf(wallet: string): number {
    if (wallet === PRIZE_POOL_WALLET) return DEMO_TICKETS;   // treasury plays free
    const live = [...this.players.values()].find((p) => p.wallet === wallet);
    return live ? live.tokens : this.walletBalances.get(wallet) ?? 0;
  }

  // ─── inputs (the ONLY way clients influence the world) ───────────

  /** Set desired swim direction. Normalized server-side. */
  setInput(id: string, dir: Vec3, bite?: boolean) {
    const p = this.players.get(id);
    if (!p || p.dead || p.spectator) return;
    p.moveTarget = null; // direct steering overrides any point target
    const len = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z);
    if (len > 1e-6) {
      const s = 1 / Math.max(1, len); // allow sub-unit input for analog sticks
      p.desired = { x: dir.x * s, y: dir.y * s, z: dir.z * s };
    } else {
      p.desired = { x: 0, y: 0, z: 0 };
    }
    if (bite) p.biteQueued = { targetId: null };
  }

  /**
   * Agents steer by target coordinates. The server re-aims every tick and
   * stops on arrival, so agents converge instead of overshooting.
   */
  setMoveTarget(id: string, target: Vec3) {
    const p = this.players.get(id);
    if (!p || p.dead || p.spectator) return;
    p.moveTarget = {
      x: clamp(target.x, -TANK_HALF.x, TANK_HALF.x),
      y: clamp(target.y, -TANK_HALF.y, TANK_HALF.y),
      z: clamp(target.z, -TANK_HALF.z, TANK_HALF.z),
    };
  }

  requestBite(id: string, targetId: string | null = null) {
    const p = this.players.get(id);
    if (!p || p.dead || p.spectator) return;
    p.biteQueued = { targetId };
  }

  touch(id: string, now: number) {
    const p = this.players.get(id);
    if (p) p.lastSeenAt = now;
  }

  // ─── simulation ───────────────────────────────────────────────────

  tick(now: number) {
    const dt = this.lastTickAt === 0 ? 0.05 : clamp((now - this.lastTickAt) / 1000, 0, 0.25);
    this.lastTickAt = now;

    this.dropStaleAgents(now);
    this.movePlayers(now, dt);
    this.processBites(now);
    this.processCashouts(now);
    this.syncRoster();
  }

  drainEvents(): GameEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  snapshot(now: number): SnapshotMsg {
    return {
      t: 'snapshot',
      now,
      phase: this.phase,
      eventStartsAt: this.eventStartsAt,
      eventEndsAt: this.eventEndsAt,
      players: [...this.players.values()].map((p): NetPlayer => ({
        id: p.id,
        name: p.name,
        color: p.color,
        x: round2(p.pos.x), y: round2(p.pos.y), z: round2(p.pos.z),
        weight: round2(p.weight),
        kills: p.kills,
        dead: p.dead,
        spectator: p.spectator,
        immune: p.immuneUntil > now,
        bot: p.isBot,
        house: p.house,
        tokens: p.tokens,
        cashOutMsLeft: p.cashOutAt ? Math.max(0, p.cashOutAt - now) : 0,
        wallet: shortWallet(p.wallet),
      })),
      food: this.food,
      alive: this.aliveParticipants().length,
      prizeFish: 0,
      tankSol: round2([...this.players.values()]
        .filter((p) => p.participant && !p.dead && !p.house)
        .reduce((sum, p) => sum + solForWeight(p.weight), 0)),
      standings: [...this.roster.values()].map((r): Standing => ({
        name: r.name, weight: r.weight, kills: r.kills, alive: r.alive, bot: r.bot, wallet: r.wallet,
      })),
    };
  }

  // ─── SOL cash-game economy ─────────────────────────────────────────

  /** Credit a verified on-chain SOL deposit (lamports) to a wallet. It funds
   *  the fish's starting weight on the next enter(). */
  creditSolDeposit(wallet: string, lamports: number): number {
    const total = (this.solDeposits.get(wallet) ?? 0) + lamports;
    this.solDeposits.set(wallet, total);
    return total;
  }

  /** Deposited-but-unspawned lamports for a wallet. */
  depositOf(wallet: string): number {
    if (wallet === PRIZE_POOL_WALLET) return solToLamports(0.5); // house demo
    return this.solDeposits.get(wallet) ?? 0;
  }

  /**
   * Spawn (or respawn) the fish, staking deposited SOL into its weight. The
   * house demo fish spawns free at a fixed size; everyone else needs a deposit.
   */
  enter(id: string, now: number): { ok: true; tokensLeft: number } | { ok: false; reason: string } {
    const p = this.players.get(id);
    if (!p) return { ok: false, reason: 'Unknown player' };
    if (p.participant && !p.dead) return { ok: false, reason: 'You are already in the tank' };

    let lamports = p.house ? solToLamports(0.5)
      : p.depositLamports || (p.wallet ? this.solDeposits.get(p.wallet) ?? 0 : 0);
    if (!p.house && lamports < solToLamports(MIN_DEPOSIT_SOL)) {
      return { ok: false, reason: `Deposit at least ${MIN_DEPOSIT_SOL} SOL to enter` };
    }
    // Stake the deposit into the fish (consumed — it's now the fish's SOL).
    if (!p.house && p.wallet) { this.solDeposits.delete(p.wallet); this.store?.saveBalance(p.wallet, 0); }
    p.depositLamports = 0;

    const weight = round2(weightForSol(lamports / LAMPORTS_PER_SOL));
    p.participant = true;
    p.spectator = false;
    p.dead = false;
    p.cashOutAt = 0;
    p.weight = weight;
    p.maxWeight = Math.max(p.maxWeight, weight);
    p.kills = 0;
    p.killerName = '';
    p.pos = randomPos();
    p.vel = { x: 0, y: 0, z: 0 };
    p.desired = { x: 0, y: 0, z: 0 };
    p.moveTarget = null;
    p.immuneUntil = now + SPAWN_IMMUNITY_MS;
    p.lastBiteAt = 0;
    p.biteQueued = null;
    this.emit({ kind: 'respawn', name: p.name, playerId: p.id });
    return { ok: true, tokensLeft: 0 };
  }

  /**
   * Begin cashing out: a wind-down where the fish stays in the tank and
   * killable. Survive CASHOUT_MS and processCashouts() pays it out.
   */
  requestCashOut(id: string, now: number): { ok: boolean; reason?: string } {
    const p = this.players.get(id);
    if (!p) return { ok: false, reason: 'Unknown player' };
    if (!p.participant || p.dead) return { ok: false, reason: 'You are not in the tank' };
    if (p.house) return { ok: false, reason: 'The house demo fish cannot cash out' };
    if (p.cashOutAt) return { ok: false, reason: 'Already cashing out' };
    p.cashOutAt = now + CASHOUT_MS;
    return { ok: true };
  }

  /** Finalize fish whose cash-out wind-down has elapsed: record the pending
   *  SOL payout (Phase 2 sends it) and remove them from the tank. */
  private processCashouts(now: number): void {
    for (const p of this.players.values()) {
      if (!p.cashOutAt || p.dead || !p.participant) continue;
      if (now < p.cashOutAt) continue;
      const lamports = Math.round(solForWeight(p.weight) * LAMPORTS_PER_SOL);
      if (p.wallet && lamports > 0) {
        this.pendingWithdrawals.set(p.wallet, (this.pendingWithdrawals.get(p.wallet) ?? 0) + lamports);
      }
      this.emit({ kind: 'leave', name: p.name });
      this.recordRoster(p, false);
      if (p.secret) this.secretIndex.delete(p.secret);
      this.players.delete(p.id);
    }
  }

  /** Re-entry after death / late buy-in — same as enter. */
  respawn(id: string, now: number) {
    return this.enter(id, now);
  }

  private aliveParticipants(): Player[] {
    // House demo fish doesn't count toward the competitor "alive" tally.
    return [...this.players.values()].filter((p) => p.participant && !p.dead && !p.house);
  }

  /** Stable roster key: wallet if signed in, else the agent's session id. */
  private rosterKey(p: Player): string {
    return p.wallet ?? `id:${p.id}`;
  }

  /** Upsert a participant into the retained roster (the survivor-board log). */
  private recordRoster(p: Player, alive: boolean): void {
    if (p.house || !p.participant) return;   // spectators/house never logged
    this.roster.set(this.rosterKey(p), {
      name: p.name, wallet: shortWallet(p.wallet),
      weight: round2(p.weight), kills: p.kills, bot: p.isBot, alive,
    });
  }

  /** Refresh every connected participant's roster entry each tick. Departed/
   *  dead fish keep their last recorded entry, so the log is never lost. */
  private syncRoster(): void {
    for (const p of this.players.values()) this.recordRoster(p, !p.dead);
  }

  // ─── per-tick systems ─────────────────────────────────────────────

  private dropStaleAgents(now: number) {
    for (const p of [...this.players.values()]) {
      if (p.isBot && now - p.lastSeenAt > AGENT_TIMEOUT_MS) this.leave(p.id);
    }
  }

  private movePlayers(now: number, dt: number) {
    for (const p of this.players.values()) {
      if (p.dead || p.spectator) continue;
      const speed = speedFor(p.weight);
      // Point-target steering (agents): re-aim each tick, brake near arrival
      if (p.moveTarget) {
        const dx = p.moveTarget.x - p.pos.x, dy = p.moveTarget.y - p.pos.y, dz = p.moveTarget.z - p.pos.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 0.3) {
          p.desired = { x: 0, y: 0, z: 0 };
        } else {
          const brake = Math.min(1, d / 3); // ease in over the last 3 units
          p.desired = { x: (dx / d) * brake, y: (dy / d) * brake, z: (dz / d) * brake };
        }
      }
      const target = { x: p.desired.x * speed, y: p.desired.y * speed, z: p.desired.z * speed };
      const k = Math.min(1, dt * 6); // smooth acceleration
      p.vel.x += (target.x - p.vel.x) * k;
      p.vel.y += (target.y - p.vel.y) * k;
      p.vel.z += (target.z - p.vel.z) * k;
      p.pos.x = clamp(p.pos.x + p.vel.x * dt, -TANK_HALF.x, TANK_HALF.x);
      p.pos.y = clamp(p.pos.y + p.vel.y * dt, -TANK_HALF.y, TANK_HALF.y);
      p.pos.z = clamp(p.pos.z + p.vel.z * dt, -TANK_HALF.z, TANK_HALF.z);
    }
  }

  private processBites(now: number) {
    for (const p of this.players.values()) {
      const req = p.biteQueued;
      if (!req) continue;
      p.biteQueued = null;
      this.performBite(p, req.targetId, now);
    }
  }

  /** All bite rules live here. Returns a result for the agent API. */
  performBite(attacker: Player, targetId: string | null, now: number):
    { ok: false; reason: string } | { ok: true; victim: Player; damage: number; killed: boolean } {
    if (this.phase !== 'live') return { ok: false, reason: 'Combat is not open yet' };
    if (attacker.dead || attacker.spectator) return { ok: false, reason: 'You are not in the event' };
    if (now - attacker.lastBiteAt < BITE_COOLDOWN_MS) return { ok: false, reason: 'Bite on cooldown' };

    const range = biteRangeFor(attacker.weight);
    let victim: Player | undefined;
    if (targetId) {
      victim = this.players.get(targetId);
    } else {
      let best = Infinity;
      for (const q of this.players.values()) {
        if (q.id === attacker.id || q.dead || q.spectator) continue;
        const d = dist(attacker.pos, q.pos);
        if (d < range && d < best) { best = d; victim = q; }
      }
    }
    if (!victim || victim.id === attacker.id || victim.dead || victim.spectator) {
      return { ok: false, reason: 'No fish in range' };
    }
    if (dist(attacker.pos, victim.pos) > range) return { ok: false, reason: 'Target out of range' };
    if (victim.immuneUntil > now) return { ok: false, reason: 'Target has spawn protection' };

    attacker.immuneUntil = 0; // attacking forfeits your own spawn protection
    attacker.lastBiteAt = now;

    const damage = round2(biteDamage(attacker.weight, victim.weight));
    victim.weight = round2(victim.weight - damage);
    attacker.weight = round2(attacker.weight + damage);
    victim.pendingBites.push({ attacker: attacker.name, damage, at: now });
    if (victim.pendingBites.length > 50) victim.pendingBites.shift();

    this.emit({
      kind: 'bite',
      attacker: attacker.name, attackerId: attacker.id,
      victim: victim.name, victimId: victim.id,
      damage,
    });

    let killed = false;
    if (victim.weight < MIN_WEIGHT) {
      killed = true;
      attacker.weight = round2(attacker.weight + Math.max(0, victim.weight));
      victim.weight = 0;
      victim.dead = true;
      victim.killerName = attacker.name;
      attacker.kills++;
      this.emit({
        kind: 'kill',
        attacker: attacker.name, killerId: attacker.id,
        victim: victim.name, victimId: victim.id,
      });
    }
    attacker.maxWeight = Math.max(attacker.maxWeight, attacker.weight);
    return { ok: true, victim, damage, killed };
  }

  private emit(e: GameEvent) {
    this.events.push(e);
  }
}

function round2(v: number) {
  return Math.round(v * 100) / 100;
}
