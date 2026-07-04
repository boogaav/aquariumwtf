import { describe, it, expect, beforeEach } from 'vitest';
import { World, Player } from './world';
import {
  SPAWN_IMMUNITY_MS, BITE_COOLDOWN_MS, AGENT_TIMEOUT_MS,
  CASHOUT_MS, MIN_DEPOSIT_SOL,
  weightForSol, solForWeight, solToLamports, biteDamage,
} from '../../shared/constants';

const NOW = 1_000_000;

/** A fresh continuous tank (always live, no timer). */
function freshWorld(): World {
  const w = new World();
  w.tick(NOW);
  return w;
}

/**
 * Join a fish funded with `sol` SOL — auto-enters with weight ∝ SOL.
 * Humans deposit to their wallet; bots stake directly (no wallet).
 */
function joinFish(world: World, name: string, sol = 0.3, now = NOW, isBot = false): Player {
  const wallet = isBot ? null : `WALLET_${name}`;
  if (wallet) world.creditSolDeposit(wallet, solToLamports(sol));
  const r = world.join(name, '#fff', isBot, now, wallet);
  if ('error' in r) throw new Error(r.error);
  if (isBot) { r.player.depositLamports = solToLamports(sol); world.enter(r.player.id, now); }
  return r.player;
}

function setUpFight(a: Player, b: Player, now: number) {
  a.pos = { x: 0, y: 0, z: 0 };
  b.pos = { x: 1, y: 0, z: 0 };
  a.immuneUntil = now - 1;
  b.immuneUntil = now - 1;
  a.lastBiteAt = 0;
  b.lastBiteAt = 0;
}

describe('deposit → spawn', () => {
  let world: World;
  beforeEach(() => { world = freshWorld(); });

  it('is always live (continuous, no timer)', () => {
    expect(world.phase).toBe('live');
    world.tick(NOW + 999_999_999);
    expect(world.phase).toBe('live');
  });

  it('spawns a fish whose weight is its deposited SOL', () => {
    const a = joinFish(world, 'A', 0.3);
    expect(a.participant).toBe(true);
    expect(a.spectator).toBe(false);
    expect(a.weight).toBeCloseTo(weightForSol(0.3), 6);   // 0.3 SOL → weight 3
  });

  it('a wallet with no deposit joins as a spectator', () => {
    const r = world.join('Broke', '#fff', false, NOW, 'WALLET_BROKE');
    if ('error' in r) throw new Error(r.error);
    expect(r.player.spectator).toBe(true);
    expect(r.player.participant).toBe(false);
  });

  it('the tank total SOL is the sum of fish weights', () => {
    joinFish(world, 'A', 0.4);
    joinFish(world, 'B', 0.6);
    expect(world.snapshot(NOW).tankSol).toBeCloseTo(1.0, 6);
  });
});

describe('conservation: kill takes all SOL', () => {
  it('the killer absorbs 100% of the victim weight (zero-sum)', () => {
    const world = freshWorld();
    const a = joinFish(world, 'A', 0.5);   // weight 5
    const b = joinFish(world, 'B', 0.2);   // weight 2
    const before = a.weight + b.weight;
    const now = NOW + SPAWN_IMMUNITY_MS + 1000;
    setUpFight(a, b, now);
    let killed = false;
    for (let i = 0; i < 30 && !killed; i++) {
      const r = world.performBite(a, b.id, now + i * (BITE_COOLDOWN_MS + 50));
      if (r.ok && r.killed) killed = true;
    }
    expect(killed).toBe(true);
    expect(b.dead).toBe(true);
    expect(a.kills).toBe(1);
    expect(a.weight).toBeCloseTo(before, 2);   // SOL is conserved — nothing minted/lost
  });

  it('no plankton and no decay — weight is stable without combat', () => {
    const world = freshWorld();
    const a = joinFish(world, 'A', 0.5);
    const w0 = a.weight;
    for (let i = 1; i <= 10; i++) world.tick(NOW + i * 1000);
    expect(a.weight).toBe(w0);
    expect(world.snapshot(NOW).food).toHaveLength(0);
  });
});

describe('cash-out', () => {
  let world: World;
  beforeEach(() => { world = freshWorld(); });

  it('pays out the fish weight as SOL after the wind-down, then despawns it', () => {
    const a = joinFish(world, 'A', 0.4);   // weight 4
    expect(world.requestCashOut(a.id, NOW).ok).toBe(true);
    world.tick(NOW + CASHOUT_MS - 100);    // still winding down
    expect(world.players.has(a.id)).toBe(true);
    world.tick(NOW + CASHOUT_MS + 100);    // buzzer
    expect(world.players.has(a.id)).toBe(false);
    expect(world.pendingWithdrawals.get('WALLET_A')).toBe(solToLamports(solForWeight(4))); // 0.4 SOL
  });

  it('pays nothing if the fish is killed during the wind-down', () => {
    const a = joinFish(world, 'A', 0.4);
    world.requestCashOut(a.id, NOW);
    a.dead = true;                          // killed mid-cashout
    world.tick(NOW + CASHOUT_MS + 100);
    expect(world.pendingWithdrawals.has('WALLET_A')).toBe(false);
  });

  it('rejects cashing out when not in the tank', () => {
    const r = world.join('Ghost', '#fff', false, NOW, 'WALLET_Ghost');
    if ('error' in r) throw new Error(r.error);
    expect(world.requestCashOut(r.player.id, NOW).ok).toBe(false); // spectator, no deposit
  });
});

describe('bites', () => {
  let world: World;
  let a: Player, b: Player;
  let now: number;

  beforeEach(() => {
    world = freshWorld();
    a = joinFish(world, 'A', 0.3);
    b = joinFish(world, 'B', 0.3);
    now = NOW + SPAWN_IMMUNITY_MS + 1000;
    setUpFight(a, b, now);
  });

  it('transfers weight zero-sum', () => {
    a.weight = 2; b.weight = 2;
    const r = world.performBite(a, b.id, now);
    expect(r.ok).toBe(true);
    const dmg = biteDamage(2, 2);
    expect(a.weight).toBeCloseTo(2 + dmg, 2);
    expect(b.weight).toBeCloseTo(2 - dmg, 2);
  });

  it('kills a victim dropped below the floor and takes its SOL', () => {
    a.weight = 100; b.weight = 0.5;
    const r = world.performBite(a, b.id, now);
    expect(r.ok && r.killed).toBe(true);
    expect(b.dead).toBe(true);
    expect(a.kills).toBe(1);
    expect(a.weight).toBeCloseTo(100.5, 2);   // absorbed B's full weight
  });

  it('enforces the cooldown', () => {
    world.performBite(a, b.id, now);
    expect(world.performBite(a, b.id, now + BITE_COOLDOWN_MS - 100).ok).toBe(false);
    expect(world.performBite(a, b.id, now + BITE_COOLDOWN_MS + 100).ok).toBe(true);
  });

  it('blocks bites on spawn-immune targets', () => {
    b.immuneUntil = now + 1000;
    expect(world.performBite(a, b.id, now).ok).toBe(false);
  });
});

describe('survivor board roster', () => {
  it('keeps dead AND disconnected fish in the standings log', () => {
    const w = freshWorld();
    const a = joinFish(w, 'A', 0.3);
    const b = joinFish(w, 'B', 0.3);
    w.tick(NOW + 10);
    let s = w.snapshot(NOW).standings;
    expect(s.map((x) => x.name).sort()).toEqual(['A', 'B']);
    expect(s.every((x) => x.alive)).toBe(true);

    b.dead = true;
    w.tick(NOW + 20);
    w.leave(b.id);
    w.tick(NOW + 30);
    s = w.snapshot(NOW).standings;
    expect(s.map((x) => x.name).sort()).toEqual(['A', 'B']);
    expect(s.find((x) => x.name === 'B')!.alive).toBe(false);
    expect(s.find((x) => x.name === 'A')!.alive).toBe(true);
    expect(w.players.has(b.id)).toBe(false);
    void a;
  });
});

describe('agents', () => {
  it('removes agents that go silent past the timeout', () => {
    const world = freshWorld();
    const bot = joinFish(world, 'Bot', 0.3, NOW, true);
    joinFish(world, 'Human', 0.3);
    world.tick(NOW + AGENT_TIMEOUT_MS - 1000);
    expect(world.players.has(bot.id)).toBe(true);
    world.tick(NOW + AGENT_TIMEOUT_MS + 1000);
    expect(world.players.has(bot.id)).toBe(false);
  });

  it('never exposes agent secrets in snapshots', () => {
    const world = freshWorld();
    const bot = joinFish(world, 'Bot', 0.3, NOW, true);
    expect(JSON.stringify(world.snapshot(NOW))).not.toContain(bot.secret!);
  });
});

describe('deposit validation', () => {
  it('requires at least the minimum deposit to enter', () => {
    const world = freshWorld();
    const wallet = 'WALLET_Tiny';
    world.creditSolDeposit(wallet, solToLamports(MIN_DEPOSIT_SOL / 2)); // below min
    const r = world.join('Tiny', '#fff', false, NOW, wallet);
    if ('error' in r) throw new Error(r.error);
    expect(r.player.spectator).toBe(true);  // not funded enough → spectator
  });
});
