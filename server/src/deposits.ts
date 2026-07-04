/**
 * On-chain ticket purchases. A ticket = TICKET_PRICE_FISH $FISH transferred
 * to the prize-pool wallet. The client (or an agent) submits the transaction
 * SIGNATURE; this module verifies the transfer on-chain and reports who paid
 * and how many tickets they bought.
 *
 * Security model:
 *  - Credit goes to the wallet that SENT the $FISH (read from the tx itself),
 *    so a stolen/observed signature can never credit anyone else.
 *  - Each signature is single-use (in-memory used-set).
 *  - Only recent transactions count (MAX_AGE), which bounds the replay window
 *    after a server restart to "reclaim what you paid for".
 */
import {
  FISH_MINT, PRIZE_POOL_WALLET, TICKET_PRICE_FISH, FISH_DECIMALS,
} from '../../shared/constants';

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
// How old a tx may be and still be redeemed. Bounds the replay window after an
// in-memory restart; can be widened via env when re-crediting after a deploy
// (with durable persistence on, replay is blocked by the recorded-sig table
// regardless, so a short window is safe). Default 1h.
const MAX_AGE_MS = Number(process.env.DEPOSIT_MAX_AGE_MS) || 60 * 60 * 1000;
const TICKET_RAW = BigInt(TICKET_PRICE_FISH) * BigInt(10 ** FISH_DECIMALS);

const usedSignatures = new Set<string>();

/** Re-seed already-redeemed signatures at boot (from durable storage) so a
 *  restart can't let the same purchase be credited twice within its window. */
export function seedUsedSignatures(signatures: Iterable<string>): void {
  for (const s of signatures) usedSignatures.add(s);
}

export type DepositResult =
  | { ok: true; wallet: string; tickets: number }
  // `retryable` marks transient failures (tx/meta not propagated through the
  // RPC yet) that are worth re-checking; terminal failures omit it.
  | { ok: false; reason: string; retryable?: boolean };

interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}

export type RpcFetch = (url: string, init: RequestInit) => Promise<{ json(): Promise<unknown> }>;

export async function verifyDeposit(
  signature: string,
  rpcFetch: RpcFetch = fetch,
  now = Date.now(),
): Promise<DepositResult> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) {
    return { ok: false, reason: 'That does not look like a Solana transaction signature' };
  }
  if (usedSignatures.has(signature)) {
    return { ok: false, reason: 'This transaction was already redeemed' };
  }

  let tx: any;
  try {
    const res = await rpcFetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [signature, {
          encoding: 'jsonParsed',
          commitment: 'confirmed',
          maxSupportedTransactionVersion: 0,
        }],
      }),
    });
    tx = ((await res.json()) as any)?.result;
  } catch {
    return { ok: false, reason: 'Could not reach Solana RPC — try again in a moment' };
  }

  if (!tx) return { ok: false, reason: 'Transaction not found (yet) — wait for confirmation and retry', retryable: true };
  if (tx.meta?.err) return { ok: false, reason: 'Transaction failed on-chain' };
  if (typeof tx.blockTime === 'number' && now - tx.blockTime * 1000 > MAX_AGE_MS) {
    return { ok: false, reason: 'Transaction too old — tickets must be redeemed within an hour' };
  }

  const pre: TokenBalance[] = tx.meta?.preTokenBalances ?? [];
  const post: TokenBalance[] = tx.meta?.postTokenBalances ?? [];

  const balanceOf = (list: TokenBalance[], index: number) => {
    const e = list.find((b) => b.accountIndex === index && b.mint === FISH_MINT);
    return e ? BigInt(e.uiTokenAmount.amount) : 0n;
  };

  // How much $FISH did the prize pool receive, and who paid it?
  let received = 0n;
  let sender: string | null = null;
  const indices = new Set([...pre, ...post].filter((b) => b.mint === FISH_MINT).map((b) => b.accountIndex));
  for (const idx of indices) {
    const owner = (post.find((b) => b.accountIndex === idx)?.owner) ?? (pre.find((b) => b.accountIndex === idx)?.owner);
    const delta = balanceOf(post, idx) - balanceOf(pre, idx);
    if (owner === PRIZE_POOL_WALLET && delta > 0n) received += delta;
    if (delta < 0n && owner && owner !== PRIZE_POOL_WALLET) sender = owner;
  }

  if (received < TICKET_RAW) {
    // No $FISH balance entries at all almost always means the public RPC
    // returned the tx before its token-balance metadata propagated — a timing
    // lag, not a bad payment. Mark it retryable so the caller re-checks.
    if (indices.size === 0) {
      return {
        ok: false,
        retryable: true,
        reason: 'Payment not visible on-chain yet — still confirming, retry in a moment',
      };
    }
    return { ok: false, reason: `No ticket payment found — send at least ${TICKET_PRICE_FISH} $FISH to the prize pool` };
  }
  if (!sender) {
    return { ok: false, reason: 'Could not determine the paying wallet from the transaction' };
  }

  usedSignatures.add(signature);
  if (usedSignatures.size > 10_000) {
    // drop the oldest half — anything that old is past MAX_AGE anyway
    const keep = [...usedSignatures].slice(-5_000);
    usedSignatures.clear();
    keep.forEach((s) => usedSignatures.add(s));
  }

  return { ok: true, wallet: sender, tickets: Number(received / TICKET_RAW) };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * verifyDeposit with bounded retries for transient RPC lag. A freshly-confirmed
 * transfer often isn't fully indexed by the public RPC for a few seconds (the
 * tx, or its token-balance metadata, lags), which would otherwise reject a
 * valid ticket purchase. Terminal failures (bad signature, wrong destination,
 * underpayment, too old, already redeemed) return immediately.
 */
export async function verifyDepositWithRetry(
  signature: string,
  rpcFetch: RpcFetch = fetch,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; now?: number } = {},
): Promise<DepositResult> {
  const attempts = opts.attempts ?? 6;
  const delayMs = opts.delayMs ?? 2500;
  const nap = opts.sleep ?? sleep;
  let last: DepositResult = { ok: false, reason: 'Verification did not run' };
  for (let i = 0; i < attempts; i++) {
    last = await verifyDeposit(signature, rpcFetch, opts.now);
    if (last.ok || !last.retryable) return last;
    if (i < attempts - 1) await nap(delayMs);
  }
  return last;
}
