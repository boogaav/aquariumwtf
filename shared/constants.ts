/**
 * Single source of truth for all gameplay rules.
 * Imported by BOTH the authoritative server (server/) and the client (src/).
 * The client uses these only for rendering/UX hints — the server is the
 * only place where they change game state.
 */

export const TANK_HALF = { x: 24, y: 10, z: 20 };

// Simulation
export const TICK_MS = 50;        // 20 Hz server simulation
export const SNAPSHOT_MS = 100;   // 10 Hz state broadcast

// Weights
export const INITIAL_WEIGHT = 1;
export const MIN_WEIGHT = 0.3;    // a bite leaving you below this kills you
export const FOOD_WEIGHT = 0.5;
export const MAX_FOOD = 24;
export const FOOD_SPAWN_MS = 2000;

// Combat
export const BITE_COOLDOWN_MS = 1200;
export const SPAWN_IMMUNITY_MS = 5000;

// Movement (halved from the original 14 — deliberate, more tactical pace)
export const MAX_SPEED = 7;

// ─── 24h survival event ───
// One-time event with a FIXED wall-clock window. The server resolves the
// actual start/end (env-overridable: EVENT_START_AT / EVENT_END_AT as ISO or
// epoch-ms); these are the defaults/duration. Set the real launch time when
// $FISH goes live. The big countdown ticks toward the end; all fish ALIVE at
// the buzzer split the prize pool equally.
export const EVENT_DURATION_MS = 24 * 60 * 60 * 1000;  // 24 hours
export const RESULTS_MS = 60_000;   // how long the 'ended' results screen lingers (cosmetic)

// Agents (HTTP API) are dropped from the tank if silent for this long
export const AGENT_TIMEOUT_MS = 10_000;

// ─── SOL cash-game economy ───
// The tank is a continuous real-money game: a fish's WEIGHT is the SOL inside
// it. Every fish costs a flat DEPOSIT_SOL to spawn; killing a fish takes ALL its
// SOL; you cash out your current weight as SOL. Strictly conserved — no free
// weight (no plankton, no decay) — so the treasury always backs the tank.
export const LAMPORTS_PER_SOL = 1_000_000_000;
/** Flat entry deposit — every fish starts at exactly this. */
export const DEPOSIT_SOL = 0.1;
export const MIN_DEPOSIT_SOL = DEPOSIT_SOL;
export const MAX_DEPOSIT_SOL = DEPOSIT_SOL;
export const DEPOSIT_STEP_SOL = 0.1;
/** Weight units per SOL. 0.1 SOL → 1.0 weight, 1 SOL → 10 weight. */
export const WEIGHT_PER_SOL = 10;
/** Wallet that RECEIVES deposits and (Phase 2) signs withdrawals. Same address
 *  as the legacy pool wallet; declared as a literal to avoid ordering issues. */
export const SOL_TREASURY_WALLET = 'BUZkgjP1QjYd9YJcUNhpFXFvQBPiqwGMaZNBecuGvR4M';
/** Cash-out wind-down: you stay in the tank and killable for this long. */
export const CASHOUT_MS = 10_000;

export const weightForSol = (sol: number): number => sol * WEIGHT_PER_SOL;
export const solForWeight = (weight: number): number => weight / WEIGHT_PER_SOL;
export const solToLamports = (sol: number): number => Math.round(sol * LAMPORTS_PER_SOL);

/** The only valid deposit amount (flat entry). */
export const DEPOSIT_OPTIONS_SOL: number[] = [DEPOSIT_SOL];
/** True if `sol` is the flat entry deposit, within lamport rounding. */
export function isValidDepositSol(sol: number): boolean {
  return Math.abs(sol - DEPOSIT_SOL) < 1e-9;
}

// ─── $FISH economy ───
// 1 game ticket = TICKET_PRICE_FISH $FISH sent to the prize-pool wallet,
// verified on-chain. No ticket → spectator only. Of each ticket, half is
// added to the prize pool (on top of the base) and half is BURNED.
//
// $FISH is live: a pump.fun Token-2022 mint, 6 decimals (confirmed on-chain).
// Ticket purchases transfer TICKET_PRICE_FISH to PRIZE_POOL_WALLET; the server
// verifies the on-chain transfer before crediting a ticket.
export const ENTRY_COST_TOKENS = 1;          // tickets charged per entry / re-entry
export const TICKET_PRICE_FISH = 100_000;    // $FISH per ticket (full entry cost)
export const POOL_SHARE_FISH = 50_000;       // of each ticket, added to the prize pool
export const BURN_SHARE_FISH = TICKET_PRICE_FISH - POOL_SHARE_FISH; // 50k burned per ticket
export const FISH_DECIMALS = 6;              // confirmed against the live mint
export const FISH_MINT = '4F1id46kLCxhpwszcRFRXvj3uzk3eEG5ycXuN5S4pump';
export const BASE_PRIZE_FISH = 50_000_000;   // 50M $FISH sponsored base prize
export const PRIZE_POOL_WALLET = 'BUZkgjP1QjYd9YJcUNhpFXFvQBPiqwGMaZNBecuGvR4M';
/** Total prize $FISH = base + half of every ticket staked into the event. */
export function prizePoolFish(ticketsStaked: number): number {
  return BASE_PRIZE_FISH + ticketsStaked * POOL_SHARE_FISH;
}
/** Total $FISH burned = half of every ticket staked. */
export function burnedFish(ticketsStaked: number): number {
  return ticketsStaked * BURN_SHARE_FISH;
}

/**
 * Poker-tournament-style payout: survivors are ranked (by kills, then size)
 * and paid on a steep geometric curve — every survivor is in the money, but
 * the top take the lion's share. Each place gets PAYOUT_DECAY× the place
 * above it; ratio ~0.7 closely mirrors a standard final-table structure
 * (1st ≈ 30%, 2nd ≈ 22%, 3rd ≈ 16%…).
 *
 * Returns integer $FISH per placement (index 0 = 1st), summing exactly to
 * `pool` (rounding remainder goes to 1st).
 */
export const PAYOUT_DECAY = 0.7;
export function payoutSplit(pool: number, places: number): number[] {
  if (places <= 0 || pool <= 0) return [];
  const weights = Array.from({ length: places }, (_, i) => Math.pow(PAYOUT_DECAY, i));
  const total = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map((w) => Math.floor((pool * w) / total));
  const remainder = pool - shares.reduce((a, b) => a + b, 0);
  shares[0] += remainder;
  return shares;
}

/** Visual scale of a fish — also drives reach/speed so size matters. */
export function scaleFor(weight: number): number {
  return 0.6 + Math.log2(Math.max(1, weight)) * 0.25;
}

/** Bigger fish swim slower — counterweight to snowballing. */
export function speedFor(weight: number): number {
  const factor = 1.1 - 0.06 * Math.log2(Math.max(1, weight));
  return MAX_SPEED * Math.min(1.1, Math.max(0.6, factor));
}

/** Food is eaten automatically on contact within this radius. */
export function eatRadiusFor(weight: number): number {
  return 1.2 + scaleFor(weight) * 0.5;
}

/** Bite reach grows with the fish. */
export function biteRangeFor(weight: number): number {
  return 2.0 + scaleFor(weight) * 0.6;
}

/**
 * Zero-sum bite: attacker steals 10% of own weight, but never more than
 * half the victim per bite — a whale can't one-shot a fresh spawn.
 */
export function biteDamage(attackerWeight: number, victimWeight: number): number {
  return Math.max(0.1, Math.min(attackerWeight * 0.1, victimWeight * 0.5));
}

/**
 * Passive mass decay per second. Above 3kg fish slowly shrink (anti-camping) —
 * size is instrumental (survive/kill) in the survival event, not the win
 * condition, so a gentle ceiling pressure is all that's needed.
 */
export function decayPerSecond(weight: number): number {
  return weight > 3 ? (weight - 3) * 0.002 : 0;
}
