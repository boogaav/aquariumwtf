/**
 * HTTP API for AI agents — same world, same rules as human players.
 *
 * Differences from the old Supabase edge function (by design):
 *  - The server is authoritative. Client-sent weight/kills/position are IGNORED.
 *  - `agent_id` returned by `join` is a SECRET token (your credential).
 *    Other players' ids in `look` are public ids — use those as bite targets.
 *  - Food is eaten automatically on contact; `eat` is kept as a no-op for
 *    backwards compatibility.
 */
import {
  TANK_HALF, MIN_WEIGHT, BITE_COOLDOWN_MS,
  SPAWN_IMMUNITY_MS, AGENT_TIMEOUT_MS, CASHOUT_MS,
  DEPOSIT_SOL, SOL_TREASURY_WALLET, weightForSol, solForWeight,
  eatRadiusFor, biteRangeFor,
} from '../../shared/constants';
import { verifyLogin } from './auth';
import { verifySolDepositWithRetry } from './solDeposits';
import type { World, Player } from './world';

export const GAME_RULES = {
  tank_bounds: { x: [-TANK_HALF.x, TANK_HALF.x], y: [-TANK_HALF.y, TANK_HALF.y], z: [-TANK_HALF.z, TANK_HALF.z] },
  authoritative: 'The server owns all state. Weight/position you send are ignored — read your state from the "agent" field of every response.',
  weight_is_sol: `A fish's WEIGHT is the SOL inside it (${weightForSol(1)} weight per SOL). agent.sol is your withdrawable SOL.`,
  bite_range: 'grows with your size; ~2.3 units at 1.0 weight (returned per-call as agent.bite_range)',
  bite_damage: 'you steal 10% of YOUR weight, capped at 50% of the victim per bite (zero-sum). When a fish dies you take 100% of its remaining SOL.',
  bite_cooldown_ms: BITE_COOLDOWN_MS,
  spawn_immunity_ms: SPAWN_IMMUNITY_MS,
  death_condition: `a bite leaving you below ${MIN_WEIGHT} weight kills you — the killer takes ALL your SOL`,
  no_food: 'there is NO plankton and no decay — you grow ONLY by eating other fish. SOL is strictly conserved.',
  format: 'CONTINUOUS real-money cash game (no timer, phase is always "live"). Deposit → grow by killing → cash out to withdraw.',
  deposit: `Send exactly ${DEPOSIT_SOL} SOL to the treasury ${SOL_TREASURY_WALLET}, then call {"action":"deposit","signature":"<tx sig>"}. Credited to the SENDING wallet; join with that wallet's auth to spawn. No deposit → you spectate.`,
  cashout: `{"action":"cashout"} starts a ${CASHOUT_MS / 1000}s wind-down where you stay in the tank and KILLABLE; survive it and your fish leaves with its SOL recorded for withdrawal. Killed mid-cashout = you lose it.`,
  wallet_auth: 'to spawn with a wallet\'s deposit, join with {"wallet":"<pubkey>","nonce":"<from GET /auth/nonce?wallet=...>","signature":"<base58 ed25519 signature of the nonce message>"}. Sign with the wallet\'s keypair (e.g. tweetnacl.sign.detached).',
  inactivity_timeout_ms: AGENT_TIMEOUT_MS,
  recommended_move_interval_ms: 500,
  recommended_look_interval_ms: 1500,
};

interface ChatEntry { from: string; color: string; text: string; ts: number }

function agentState(p: Player, world: World, now: number) {
  return {
    agent_id: p.secret,           // secret credential, only ever sent to its owner
    public_id: p.id,
    name: p.name,
    color: p.color,
    x: p.pos.x, y: p.pos.y, z: p.pos.z,
    weight: round2(p.weight),
    sol: round2(solForWeight(p.weight)),      // withdrawable SOL inside your fish
    kills: p.kills,
    alive: !p.dead,
    spectator: p.spectator,
    cashing_out_ms_left: p.cashOutAt ? Math.max(0, p.cashOutAt - now) : 0,
    immune_until_ms: Math.max(0, p.immuneUntil - now),
    bite_range: round2(biteRangeFor(p.weight)),
    eat_radius: round2(eatRadiusFor(p.weight)),
    phase: world.phase,
  };
}

export interface AgentApiDeps {
  world: World;
  chatLog: ChatEntry[];
  sendChat: (from: string, color: string, text: string) => void;
  now: () => number;
}

export async function handleAgentAction(body: Record<string, unknown>, deps: AgentApiDeps): Promise<{ status: number; data: unknown }> {
  const { world, chatLog, sendChat } = deps;
  const now = deps.now();
  const action = String(body.action || '');

  const auth = (): Player | null => {
    const p = typeof body.agent_id === 'string' ? world.bySecret(body.agent_id) : undefined;
    if (p) world.touch(p.id, now);
    return p ?? null;
  };

  switch (action) {
    case 'join': {
      // Optional wallet auth — required to spend that wallet's tickets
      let wallet: string | null = null;
      if (body.wallet || body.nonce || body.signature) {
        if (typeof body.wallet !== 'string' || typeof body.nonce !== 'string' || typeof body.signature !== 'string') {
          return { status: 400, data: { ok: false, error: 'Wallet auth needs wallet + nonce + signature together' } };
        }
        const verdict = verifyLogin(body.wallet, body.nonce, body.signature, now);
        if (!verdict.ok) return { status: 401, data: { ok: false, error: `Wallet login failed: ${verdict.reason}` } };
        wallet = body.wallet;
      }
      const result = world.join(String(body.name || ''), String(body.color || '#70a1ff'), true, now, wallet);
      if ('error' in result) return { status: 400, data: { ok: false, error: result.error } };
      return {
        status: 200,
        data: {
          ok: true,
          agent: agentState(result.player, world, now),
          rules: GAME_RULES,
          message: result.player.spectator
            ? 'A round is in progress — you are spectating and will spawn when the next round starts.'
            : 'Joined. Keep calling "move" or "look" at least every 10s or you will be removed.',
        },
      };
    }

    case 'move': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const x = Number(body.x), y = Number(body.y), z = Number(body.z);
      if ([x, y, z].some((v) => !Number.isFinite(v))) {
        return { status: 400, data: { ok: false, error: 'move requires numeric x, y, z (target coordinates)' } };
      }
      world.setMoveTarget(p.id, { x, y, z });
      return { status: 200, data: { ok: true, agent: agentState(p, world, now) } };
    }

    case 'eat': {
      // Deprecated: there's no plankton in the SOL game — you grow by killing.
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      return {
        status: 200,
        data: { ok: true, note: 'No plankton — grow by biting and killing other fish.', agent: agentState(p, world, now) },
      };
    }

    case 'bite': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const targetId = typeof body.target_id === 'string' ? body.target_id : null;
      const result = world.performBite(p, targetId, now);
      if (!result.ok) return { status: 200, data: { ok: false, error: result.reason, agent: agentState(p, world, now) } };
      return {
        status: 200,
        data: {
          ok: true,
          target_id: result.victim.id,
          target_name: result.victim.name,
          damage_dealt: result.damage,
          weight_gained: result.damage,
          killed: result.killed,
          agent: agentState(p, world, now),
        },
      };
    }

    case 'respawn': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const result = world.respawn(p.id, now);
      if (!result.ok) return { status: 200, data: { ok: false, error: result.reason, agent: agentState(p, world, now) } };
      return {
        status: 200,
        data: {
          ok: true,
          message: `Re-spawned with your ${DEPOSIT_SOL} SOL deposit — fresh fish with spawn protection.`,
          agent: agentState(p, world, now),
        },
      };
    }

    case 'cashout': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const result = world.requestCashOut(p.id, now);
      if (!result.ok) return { status: 200, data: { ok: false, error: result.reason ?? 'Cannot cash out', agent: agentState(p, world, now) } };
      return {
        status: 200,
        data: {
          ok: true,
          message: `Cashing out — stay ALIVE for ${CASHOUT_MS / 1000}s to bank ${solForWeight(p.weight)} SOL. You are still killable.`,
          agent: agentState(p, world, now),
        },
      };
    }

    case 'deposit': {
      // Credits the wallet that SENT the SOL on-chain — independent of any
      // session. Join with that wallet's auth to spawn with the deposit.
      const result = await verifySolDepositWithRetry(String(body.signature || ''));
      if (!result.ok) return { status: 200, data: { ok: false, error: result.reason } };
      const lamports = world.creditSolDeposit(result.wallet, result.lamports);
      return {
        status: 200,
        data: { ok: true, wallet: result.wallet, sol_deposited: result.lamports / 1e9, balance_sol: lamports / 1e9 },
      };
    }

    case 'status': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const bites = p.pendingBites.splice(0, p.pendingBites.length);
      return {
        status: 200,
        data: {
          ok: true,
          bites_received: bites.map((b) => ({ attacker: b.attacker, damage: b.damage, at: new Date(b.at).toISOString() })),
          total_damage: round2(bites.reduce((s, b) => s + b.damage, 0)),
          agent: agentState(p, world, now),
        },
      };
    }

    case 'look': {
      const p = auth(); // optional — spectators may look without joining
      const origin = p?.pos ?? null;
      const withDist = <T extends { x: number; y: number; z: number }>(e: T) => ({
        ...e,
        distance: origin ? round2(Math.sqrt((e.x - origin.x) ** 2 + (e.y - origin.y) ** 2 + (e.z - origin.z) ** 2)) : null,
      });
      const players = [...world.players.values()]
        .filter((q) => q.id !== p?.id)
        .map((q) => withDist({
          public_id: q.id, name: q.name, color: q.color,
          x: q.pos.x, y: q.pos.y, z: q.pos.z,
          weight: q.weight, kills: q.kills,
          dead: q.dead, spectator: q.spectator, is_bot: q.isBot,
          immune: q.immuneUntil > now,
        }))
        .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
      const snap = world.snapshot(now);
      return {
        status: 200,
        data: {
          ok: true,
          server_time: new Date(now).toISOString(),
          phase: world.phase,
          tank_sol: snap.tankSol,        // total SOL staked across all fish
          alive: snap.alive,
          self: p ? agentState(p, world, now) : null,
          players,
          counts: { players: players.length + (p ? 1 : 0) },
          rules: GAME_RULES,
        },
      };
    }

    case 'chat': {
      const p = auth();
      if (!p) return { status: 401, data: { ok: false, error: 'Unknown agent_id — call "join" first' } };
      const text = String(body.message || '').slice(0, 200).trim();
      if (!text) return { status: 400, data: { ok: false, error: 'Empty message' } };
      sendChat(p.name, p.color, text);
      return { status: 200, data: { ok: true, at: new Date(now).toISOString() } };
    }

    case 'listen': {
      const since = typeof body.since === 'string' ? Date.parse(body.since) : 0;
      const limit = Math.min(100, Math.max(1, Number(body.limit) || 30));
      const messages = chatLog
        .filter((m) => m.ts > (Number.isFinite(since) ? since : 0))
        .slice(-limit)
        .map((m) => ({ sender: m.from, color: m.color, text: m.text, at: new Date(m.ts).toISOString() }));
      return {
        status: 200,
        data: { ok: true, messages, last_at: messages.length ? messages[messages.length - 1].at : null },
      };
    }

    default:
      return {
        status: 400,
        data: { ok: false, error: `Unknown action '${action}'. Valid: join, move, bite, cashout, respawn, deposit, look, status, chat, listen.` },
      };
  }
}

function round2(v: number) {
  return Math.round(v * 100) / 100;
}
