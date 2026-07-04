/**
 * Aquarium game server entrypoint.
 *
 *   ws://HOST/ws      — realtime play (browser clients)
 *   POST /agent       — HTTP API for AI agents (same world, same rules)
 *   GET  /health      — liveness + player counts
 *
 * Run: npm run dev (tsx watch) · PORT env overrides 8787.
 */
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { TANK_HALF, TICK_MS, SNAPSHOT_MS, EVENT_DURATION_MS } from '../../shared/constants';
import type { ClientMsg, ServerMsg } from '../../shared/protocol';
import { World } from './world';
import { handleAgentAction } from './agentApi';
import { persistRoundResults, leaderboardEnabled } from './leaderboard';
import { issueNonce, verifyLogin, isValidPubkey } from './auth';
import { verifySolDepositWithRetry, seedUsedSolSignatures } from './solDeposits';
import { LAMPORTS_PER_SOL } from '../../shared/constants';
import { issueVoucher } from './voucher';
import { sendWithdrawal, withdrawalsEnabled } from './withdraw';
import * as store from './store';
import bs58 from 'bs58';

/** Wallets with a withdrawal in flight — prevents concurrent double-spends. */
const withdrawing = new Set<string>();

/** Oracle secret key (signs withdrawal vouchers — never a transaction). Accepts
 *  a base58 string or a JSON byte array; unset = withdrawals not yet enabled. */
const ORACLE_SECRET_KEY: Uint8Array | null = (() => {
  const raw = process.env.ORACLE_SECRET_KEY;
  if (!raw) return null;
  try {
    return raw.trim().startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw.trim());
  } catch { console.error('[oracle] ORACLE_SECRET_KEY is malformed — withdrawals disabled'); return null; }
})();

const PORT = Number(process.env.PORT) || 8787;
const CHAT_LIMIT_MS = 1500;
const MAX_CHAT_LOG = 200;

// Fixed survival window. Set EVENT_START_AT / EVENT_END_AT (epoch-ms or ISO)
// to pin the real launch; defaults to a 24h window starting at server boot.
function parseTime(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const d = Date.parse(v);
  return Number.isFinite(d) ? d : undefined;
}
const startsAt = parseTime(process.env.EVENT_START_AT) ?? Date.now();
const endsAt = parseTime(process.env.EVENT_END_AT) ?? startsAt + EVENT_DURATION_MS;
const world = new World({
  startsAt, endsAt,
  store: { saveBalance: store.saveBalance, saveStaked: store.saveStaked },
});
const sockets = new Map<string, WebSocket>();        // player id → socket
const chatLog: { from: string; color: string; text: string; ts: number }[] = [];
const lastChatAt = new Map<string, number>();

function send(ws: WebSocket, msg: ServerMsg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(msg: ServerMsg) {
  // All connected sockets, joined or not — observers (entry screen,
  // spectators) need live snapshots too.
  const data = JSON.stringify(msg);
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

function pushChat(from: string, color: string, text: string) {
  const entry = { from, color, text, ts: Date.now() };
  chatLog.push(entry);
  if (chatLog.length > MAX_CHAT_LOG) chatLog.shift();
  broadcast({ t: 'chat', ...entry });
}

// ─── HTTP ───────────────────────────────────────────────────────────

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  // '*' — web3.js sends custom headers (e.g. solana-client) that would
  // otherwise fail the CORS preflight and surface as "Failed to fetch"
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

const httpServer = createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    return res.end();
  }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      phase: world.phase,
      players: world.players.size,
      leaderboard_persistence: leaderboardEnabled,
      economy_persistence: store.storeEnabled,
      withdrawals_enabled: withdrawalsEnabled,
    }));
  }

  if (req.method === 'GET' && req.url?.startsWith('/auth/nonce')) {
    const url = new URL(req.url, 'http://localhost');
    const wallet = url.searchParams.get('wallet') || '';
    if (!isValidPubkey(wallet)) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'Invalid wallet public key' }));
    }
    const { nonce, message } = issueNonce(wallet);
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, nonce, message }));
  }

  if (req.method === 'GET' && req.url?.startsWith('/balance')) {
    const url = new URL(req.url, 'http://localhost');
    const wallet = url.searchParams.get('wallet') || '';
    const valid = isValidPubkey(wallet);
    const lamports = valid ? world.depositOf(wallet) : 0;
    const pending = valid ? (world.pendingWithdrawals.get(wallet) ?? 0) : 0;
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, wallet,
      lamports, sol: lamports / LAMPORTS_PER_SOL,
      pendingLamports: pending, pendingSol: pending / LAMPORTS_PER_SOL,
    }));
  }

  // Issue an oracle-signed withdrawal voucher for a wallet's cashed-out SOL.
  // The voucher authorizes the on-chain `withdraw` (paid from the treasury PDA
  // to the wallet itself). One outstanding voucher per wallet until consumed.
  if (req.method === 'GET' && req.url?.startsWith('/withdraw-voucher')) {
    const url = new URL(req.url, 'http://localhost');
    const wallet = url.searchParams.get('wallet') || '';
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    if (!ORACLE_SECRET_KEY) return res.end(JSON.stringify({ ok: false, error: 'Withdrawals not enabled yet' }));
    if (!isValidPubkey(wallet)) return res.end(JSON.stringify({ ok: false, error: 'Invalid wallet' }));
    const pending = BigInt(world.pendingWithdrawals.get(wallet) ?? 0);
    const voucher = issueVoucher(ORACLE_SECRET_KEY, wallet, pending);
    if (!voucher) return res.end(JSON.stringify({ ok: false, error: 'Nothing to withdraw' }));
    return res.end(JSON.stringify({ ok: true, voucher }));
  }

  // Custodial withdrawal: pay a wallet's cashed-out SOL from the treasury. The
  // caller proves wallet ownership (SIWS nonce+signature); funds go only to that
  // wallet, only up to its server-tracked pending balance, one at a time.
  if (req.method === 'POST' && req.url === '/withdraw') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 8_000) req.destroy(); });
    req.on('end', () => {
      void (async () => {
        const reply = (code: number, body: unknown) => {
          res.writeHead(code, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        let body: { wallet?: string; nonce?: string; signature?: string };
        try { body = JSON.parse(raw); } catch { return reply(400, { ok: false, error: 'Invalid JSON' }); }
        const wallet = String(body.wallet || '');
        const verdict = verifyLogin(wallet, String(body.nonce || ''), String(body.signature || ''), Date.now());
        if (!verdict.ok) return reply(200, { ok: false, error: verdict.reason });
        if (withdrawing.has(wallet)) return reply(200, { ok: false, error: 'A withdrawal is already in progress' });

        withdrawing.add(wallet);
        try {
          const lamports = world.pendingWithdrawals.get(wallet) ?? 0;
          if (lamports <= 0) return reply(200, { ok: false, error: 'Nothing to withdraw' });
          const result = await sendWithdrawal(wallet, lamports);
          if (!result.ok) return reply(200, { ok: false, error: result.reason });
          world.pendingWithdrawals.delete(wallet);   // clear only after on-chain confirmation
          console.log(`[withdraw] ${wallet} withdrew ${lamports / LAMPORTS_PER_SOL} SOL — ${result.signature}`);
          return reply(200, { ok: true, signature: result.signature, sol: lamports / LAMPORTS_PER_SOL });
        } finally {
          withdrawing.delete(wallet);
        }
      })();
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/winners') {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, winners: world.hallOfFame }));
  }

  // Solana RPC proxy: the public mainnet RPC 403-blocks browsers, but
  // server-side requests get through. Allowlisted methods only.
  if (req.method === 'POST' && req.url === '/rpc') {
    const ALLOWED = new Set([
      'getLatestBlockhash',
      'sendTransaction',          // the JSON-RPC name behind web3.js sendRawTransaction
      'getSignatureStatuses',
      'getTokenAccountsByOwner',
      'getTransaction',
      'getAccountInfo',
      'simulateTransaction',
      'getFeeForMessage',
      'getRecentBlockhash',
    ]);
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 200_000) req.destroy(); });
    req.on('end', () => {
      void (async () => {
        try {
          const body = JSON.parse(raw);
          const calls = Array.isArray(body) ? body : [body];
          if (!calls.every((c) => ALLOWED.has(String(c?.method)))) {
            res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Method not allowed by proxy' }));
          }
          const upstream = await fetch(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: raw,
          });
          const text = await upstream.text();
          res.writeHead(upstream.status, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(text);
        } catch {
          res.writeHead(502, { ...corsHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'RPC proxy error' }));
        }
      })();
    });
    return;
  }

  // Redeem an on-chain SOL deposit. Credit goes to the wallet that SENT the SOL
  // — taken from the transaction itself, so no session needed. The credited
  // lamports become the fish's starting weight on the next enter().
  if (req.method === 'POST' && req.url === '/deposit') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 8_000) req.destroy(); });
    req.on('end', () => {
      void (async () => {
        let body: { signature?: string };
        try { body = JSON.parse(raw); } catch {
          res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        }
        const result = await verifySolDepositWithRetry(String(body.signature || ''));
        if (!result.ok) {
          res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: result.reason, retryable: !!result.retryable }));
        }
        const lamports = world.creditSolDeposit(result.wallet, result.lamports);
        store.recordDeposit(String(body.signature), result.wallet, result.lamports);
        const sol = lamports / LAMPORTS_PER_SOL;
        console.log(`[deposit] ${result.wallet} deposited ${result.lamports / LAMPORTS_PER_SOL} SOL — balance ${sol} SOL`);
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, wallet: result.wallet, lamports, sol }));
      })();
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/agent') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 64_000) req.destroy(); });
    req.on('end', () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
      }
      // Rate-limit agent chat the same way as ws chat
      if (body.action === 'chat' && typeof body.agent_id === 'string') {
        const last = lastChatAt.get(body.agent_id) ?? 0;
        if (Date.now() - last < CHAT_LIMIT_MS) {
          res.writeHead(429, { ...corsHeaders, 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Chatting too fast — max 1 message / 1.5s' }));
        }
        lastChatAt.set(body.agent_id, Date.now());
      }
      void handleAgentAction(body, {
        world,
        chatLog,
        sendChat: pushChat,
        now: () => Date.now(),
      }).then(({ status, data }) => {
        res.writeHead(status, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      });
    });
    return;
  }

  res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

// ─── WebSocket ──────────────────────────────────────────────────────

const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

wss.on('connection', (ws) => {
  let playerId: string | null = null;

  ws.on('message', (raw) => {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return send(ws, { t: 'error', code: 'bad_json', message: 'Invalid JSON' });
    }

    switch (msg.t) {
      case 'join': {
        if (playerId) return; // already joined on this socket

        // Optional Sign-In-With-Solana: all three fields or none
        let wallet: string | null = null;
        if (msg.wallet || msg.nonce || msg.signature) {
          if (!msg.wallet || !msg.nonce || !msg.signature) {
            return send(ws, { t: 'error', code: 'join_failed', message: 'Incomplete wallet login' });
          }
          const verdict = verifyLogin(msg.wallet, msg.nonce, msg.signature);
          if (!verdict.ok) {
            return send(ws, { t: 'error', code: 'join_failed', message: `Wallet login failed: ${verdict.reason}` });
          }
          wallet = msg.wallet;
        }

        const result = world.join(msg.name, msg.color, false, Date.now(), wallet);
        if ('error' in result) {
          return send(ws, { t: 'error', code: 'join_failed', message: result.error });
        }
        playerId = result.player.id;
        sockets.set(playerId, ws);
        send(ws, { t: 'welcome', id: playerId, tankHalf: TANK_HALF, wallet: wallet ?? '' });
        // Immediate snapshot so the new client doesn't wait for the next beat
        send(ws, world.snapshot(Date.now()));
        break;
      }
      case 'input': {
        if (!playerId) return;
        world.setInput(playerId, { x: Number(msg.x) || 0, y: Number(msg.y) || 0, z: Number(msg.z) || 0 }, Boolean(msg.bite));
        break;
      }
      case 'respawn': {
        if (!playerId) return;
        const result = world.respawn(playerId, Date.now());
        if (!result.ok) {
          send(ws, { t: 'error', code: 'respawn_failed', message: result.reason });
        }
        break;
      }
      case 'cashout': {
        if (!playerId) return;
        const result = world.requestCashOut(playerId, Date.now());
        if (!result.ok) {
          send(ws, { t: 'error', code: 'cashout_failed', message: result.reason ?? 'Cannot cash out' });
        }
        break;
      }
      case 'deposit': {
        const sig = String(msg.signature || '');
        void verifySolDepositWithRetry(sig).then((result) => {
          if (!result.ok) {
            return send(ws, { t: 'deposit_result', ok: false, message: result.reason });
          }
          const lamports = world.creditSolDeposit(result.wallet, result.lamports);
          store.recordDeposit(sig, result.wallet, result.lamports);
          const sol = lamports / LAMPORTS_PER_SOL;
          console.log(`[deposit] ${result.wallet} deposited ${result.lamports / LAMPORTS_PER_SOL} SOL — balance ${sol} SOL`);
          send(ws, {
            t: 'deposit_result',
            ok: true,
            message: `💧 ${result.lamports / LAMPORTS_PER_SOL} SOL deposited`,
            balance: sol,
          });
        });
        break;
      }
      case 'chat': {
        if (!playerId) return;
        const p = world.players.get(playerId);
        const text = String(msg.text || '').slice(0, 200).trim();
        if (!p || !text) return;
        const last = lastChatAt.get(playerId) ?? 0;
        if (Date.now() - last < CHAT_LIMIT_MS) return;
        lastChatAt.set(playerId, Date.now());
        pushChat(p.name, p.color, text);
        break;
      }
      case 'ping':
        send(ws, { t: 'pong', ts: msg.ts });
        break;
    }
  });

  ws.on('close', () => {
    if (playerId) {
      world.leave(playerId);
      sockets.delete(playerId);
      lastChatAt.delete(playerId);
    }
  });
});

// ─── main loop ──────────────────────────────────────────────────────

let lastSnapshotAt = 0;

setInterval(() => {
  const now = Date.now();
  world.tick(now);

  for (const e of world.drainEvents()) {
    broadcast({ t: 'event', e });
    if (e.kind === 'event_end') {
      void persistRoundResults(e.survivors, Math.round(EVENT_DURATION_MS / 1000));
      const top = e.survivors[0];
      console.log(`[event] ENDED — ${e.survivors.length} survivor(s) split ${e.prizeFish.toLocaleString()} $FISH · top: ${top?.name ?? 'none'} ${(top?.share ?? 0).toLocaleString()} $FISH`);
    }
    if (e.kind === 'event_start') {
      console.log(`[event] LIVE — survival begins, ends at ${new Date(e.endsAt).toISOString()}`);
    }
  }

  if (now - lastSnapshotAt >= SNAPSHOT_MS) {
    lastSnapshotAt = now;
    broadcast(world.snapshot(now));
  }
}, TICK_MS);

// Restore persisted economy state BEFORE accepting connections, so a restart
// doesn't briefly serve zeroed balances / a reset prize pool.
async function hydrateFromStore() {
  if (!store.storeEnabled) return;
  try {
    const [balances, staked, redeemed] = await Promise.all([
      store.loadBalances(),
      store.loadStaked(startsAt),
      store.loadRedeemedSignatures(),
    ]);
    world.hydrate(balances, staked);
    seedUsedSolSignatures(redeemed);
    console.log(`[store] hydrated: ${balances.size} wallet balance(s), ${staked} ticket(s) staked, ${redeemed.length} redeemed sig(s)`);
  } catch (err) {
    console.error('[store] hydrate failed — continuing with in-memory state:', err);
  }
}

hydrateFromStore().finally(() => {
  httpServer.listen(PORT, () => {
    console.log(`[aquarium] game server on :${PORT} — ws path /ws, agent API POST /agent`);
    console.log(`[aquarium] survival event: ${new Date(startsAt).toISOString()} → ${new Date(endsAt).toISOString()}`);
    console.log(`[aquarium] leaderboard persistence: ${leaderboardEnabled ? 'ON' : 'off (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)'}`);
    console.log(`[aquarium] economy persistence: ${store.storeEnabled ? 'ON (Supabase)' : 'off (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)'}`);
  });
});
