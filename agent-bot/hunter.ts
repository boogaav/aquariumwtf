/**
 * Aquarium — Aggressive Hunter agent bot.
 *
 * Autonomously plays the survival event via the public agent API: signs in with
 * YOUR Solana wallet (to spend that wallet's tickets), then runs a hunt-first
 * loop — chase and bite smaller fish to rack up kills (which climb the payout
 * ladder), graze plankton to bulk up so more rivals become prey, and only break
 * off to dodge a fish that clearly outguns you. Respawns on death while tickets
 * last; optionally buys more $FISH tickets on-chain.
 *
 * ── Run it ──────────────────────────────────────────────────────────────────
 *   Wallet keypair: a Solana CLI keypair JSON (64-int secret key array). The
 *   bot reads it from a LOCAL file — it is never printed or sent anywhere but
 *   to sign the login message and (optionally) ticket-purchase transactions.
 *
 *     export AQUARIUM_KEYPAIR=/path/to/wallet.json   # default: ./wallet.json
 *     export AQUARIUM_NAME="KILLERFISH"              # fish name (<=16 chars)
 *     export AQUARIUM_BUY_TICKETS=1                  # auto-buy when out (optional)
 *     npx tsx agent-bot/hunter.ts
 *
 *   Stop with Ctrl-C.
 */
import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import {
  Connection, Keypair, PublicKey, Transaction,
} from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import {
  TANK_HALF, FISH_MINT, FISH_DECIMALS, TICKET_PRICE_FISH, PRIZE_POOL_WALLET,
} from '../shared/constants';

// ─── config ──────────────────────────────────────────────────────────────
const API = process.env.AQUARIUM_API || 'https://aquarium-wtf.fly.dev/agent';
const RPC = process.env.AQUARIUM_RPC || 'https://aquarium-wtf.fly.dev/rpc';
const KEYPAIR_PATH = process.env.AQUARIUM_KEYPAIR || './wallet.json';
const NAME = (process.env.AQUARIUM_NAME || 'HUNTER').slice(0, 16);
const COLOR = process.env.AQUARIUM_COLOR || '#ff3344';
const BUY_TICKETS = process.env.AQUARIUM_BUY_TICKETS === '1';

const TICK_MS = 700;            // decision cadence
const BITE_COOLDOWN_MS = 1300;  // a hair above the server's 1.2s
const FLEE_WEIGHT_RATIO = 1.15; // flee fish at least this much heavier
const FLEE_RANGE = 3.5;         // …only when this close
const PREY_WEIGHT_RATIO = 0.9;  // chase fish at most this fraction of my weight

// ─── tiny helpers ────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

async function rpc(method: string, params: unknown[]): Promise<any> {
  const res = await fetch(RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json())?.result;
}

async function call(action: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  });
  return res.json();
}

function loadKeypair(): Keypair {
  let raw: string;
  try { raw = readFileSync(KEYPAIR_PATH, 'utf8'); }
  catch { throw new Error(`Cannot read wallet keypair at ${KEYPAIR_PATH} (set AQUARIUM_KEYPAIR)`); }
  const secret = Uint8Array.from(JSON.parse(raw));
  if (secret.length !== 64) throw new Error('Keypair file must be a 64-byte secret-key array (Solana CLI format)');
  return Keypair.fromSecretKey(secret);
}

// ─── auth: sign in with the wallet to spend its tickets ────────────────────
async function authJoin(kp: Keypair): Promise<string> {
  const wallet = kp.publicKey.toBase58();
  const nonceRes = await fetch(`${API.replace(/\/agent$/, '')}/auth/nonce?wallet=${wallet}`);
  const { nonce, message } = await nonceRes.json();
  if (!nonce || !message) throw new Error('Failed to get auth nonce');
  const sig = nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey);
  const join = await call('join', { name: NAME, color: COLOR, wallet, nonce, signature: bs58.encode(sig) });
  if (!join.ok) throw new Error(`Join failed: ${join.error}`);
  return join.agent.agent_id as string;
}

// ─── optional: buy a ticket on-chain when out ──────────────────────────────
async function buyTicket(kp: Keypair): Promise<void> {
  const conn = new Connection(RPC, 'confirmed');
  const mint = new PublicKey(FISH_MINT);
  const pool = new PublicKey(PRIZE_POOL_WALLET);
  const fromAta = getAssociatedTokenAddressSync(mint, kp.publicKey, false, TOKEN_2022_PROGRAM_ID);
  const toAta = getAssociatedTokenAddressSync(mint, pool, false, TOKEN_2022_PROGRAM_ID);
  const amount = BigInt(TICKET_PRICE_FISH) * BigInt(10 ** FISH_DECIMALS);
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, toAta, pool, mint, TOKEN_2022_PROGRAM_ID),
    createTransferCheckedInstruction(fromAta, mint, toAta, kp.publicKey, amount, FISH_DECIMALS, [], TOKEN_2022_PROGRAM_ID),
  );
  tx.recentBlockhash = (await rpc('getLatestBlockhash', ['confirmed'])).value.blockhash;
  tx.feePayer = kp.publicKey;
  tx.sign(kp);
  const sig = await rpc('sendTransaction', [tx.serialize().toString('base64'), { encoding: 'base64' }]);
  console.log(`[ticket] sent purchase ${sig} — confirming…`);
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const st = (await rpc('getSignatureStatuses', [[sig]]))?.value?.[0];
    if (st?.err) throw new Error('Ticket purchase failed on-chain');
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') break;
  }
  const dep = await call('deposit', { signature: sig });
  console.log(`[ticket] deposit:`, dep.ok ? `+${dep.tickets_added}, balance ${dep.balance}` : dep.error);
}

// ─── geometry ──────────────────────────────────────────────────────────────
type P = { public_id: string; x: number; y: number; z: number; weight: number; dead: boolean; spectator: boolean; immune: boolean; distance: number };
const inBounds = (x: number, y: number, z: number) => ({
  x: clamp(x, -TANK_HALF.x, TANK_HALF.x),
  y: clamp(y, -TANK_HALF.y, TANK_HALF.y),
  z: clamp(z, -TANK_HALF.z, TANK_HALF.z),
});

// ─── main loop ───────────────────────────────────────────────────────────
async function main() {
  const kp = loadKeypair();
  console.log(`[bot] wallet ${kp.publicKey.toBase58()} · name "${NAME}" · AGGRESSIVE HUNTER`);
  const agentId = await authJoin(kp);
  console.log(`[bot] joined. agent secret acquired.`);

  let lastBiteAt = 0;
  let kills = 0;

  // graceful shutdown
  process.on('SIGINT', () => { console.log('\n[bot] leaving the tank. Final kills:', kills); process.exit(0); });

  for (;;) {
    try {
      const look = await call('look', { agent_id: agentId });
      if (!look.ok) { console.log('[look] error:', look.error); await sleep(TICK_MS); continue; }
      const self = look.self;
      const phase = look.phase as string;

      if (phase === 'ended') { console.log('[bot] event ENDED. Final kills:', kills); return; }

      // Not in the tank? Enter or buy a ticket.
      if (!self || self.spectator || !self.alive) {
        const tokens = self?.tokens ?? 0;
        if (tokens >= 1) {
          const r = await call('respawn', { agent_id: agentId });
          console.log('[bot] entering tank:', r.ok ? 'ok' : r.error);
        } else if (BUY_TICKETS) {
          console.log('[bot] out of tickets — buying one…');
          try { await buyTicket(kp); } catch (e) { console.log('[ticket] error:', (e as Error).message); await sleep(5000); }
        } else {
          console.log('[bot] no tickets and AQUARIUM_BUY_TICKETS!=1 — spectating. Fund the wallet or enable buying.');
          await sleep(5000);
        }
        await sleep(TICK_MS);
        continue;
      }
      if (phase === 'upcoming') { await sleep(1500); continue; }

      const me = { x: self.x, y: self.y, z: self.z, weight: self.weight, range: self.bite_range };
      kills = self.kills;
      const others: P[] = (look.players as P[]).filter((p) => !p.dead && !p.spectator);

      // Threat: a clearly bigger fish right on top of me.
      const threat = others.find((p) => !p.immune && p.weight > me.weight * FLEE_WEIGHT_RATIO && p.distance < FLEE_RANGE);
      // Prey: nearest smaller, non-immune fish.
      const prey = others.find((p) => !p.immune && p.weight < me.weight * PREY_WEIGHT_RATIO);

      if (prey && prey.distance < me.range && Date.now() - lastBiteAt > BITE_COOLDOWN_MS) {
        const b = await call('bite', { agent_id: agentId, target_id: prey.public_id });
        lastBiteAt = Date.now();
        if (b.ok && b.killed) { kills++; console.log(`[KILL] #${kills} · my weight ${me.weight}`); }
      } else if (prey) {
        // Charge the prey (lead slightly toward its position).
        await call('move', { agent_id: agentId, ...inBounds(prey.x, prey.y, prey.z) });
      } else if (threat) {
        // No prey and something big is close — peel away from it.
        await call('move', { agent_id: agentId, ...inBounds(me.x + (me.x - threat.x), me.y + (me.y - threat.y), me.z + (me.z - threat.z)) });
      } else {
        // Bulk up: head for the nearest plankton so more fish become prey.
        const food = (look.food as { x: number; y: number; z: number }[])[0];
        if (food) await call('move', { agent_id: agentId, ...inBounds(food.x, food.y, food.z) });
      }
    } catch (e) {
      console.log('[loop] error:', (e as Error).message);
      await sleep(1500);
    }
    await sleep(TICK_MS);
  }
}

main().catch((e) => { console.error('[fatal]', e.message); process.exit(1); });
