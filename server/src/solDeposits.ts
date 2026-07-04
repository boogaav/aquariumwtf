/**
 * On-chain SOL deposit verification for the cash game. A deposit is a native
 * SOL transfer of 0.1–1.0 SOL (0.1 steps) to the treasury wallet; this verifies
 * it on-chain and reports who paid and how many lamports landed.
 *
 * Mirrors the security model of the $FISH deposits module:
 *  - Credit goes to the wallet that SENT the SOL (read from the tx), so a
 *    stolen signature can never credit someone else.
 *  - Each signature is single-use; only recent txs count (MAX_AGE).
 *  - Transient RPC lag (tx/meta not yet propagated) is retried, terminal
 *    failures (wrong amount/destination/too old) return immediately.
 */
import {
  SOL_TREASURY_WALLET, LAMPORTS_PER_SOL, isValidDepositSol,
  MIN_DEPOSIT_SOL, MAX_DEPOSIT_SOL,
} from '../../shared/constants';

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const MAX_AGE_MS = Number(process.env.DEPOSIT_MAX_AGE_MS) || 60 * 60 * 1000;

const usedSignatures = new Set<string>();
export function seedUsedSolSignatures(signatures: Iterable<string>): void {
  for (const s of signatures) usedSignatures.add(s);
}

export type SolDepositResult =
  | { ok: true; wallet: string; lamports: number }
  | { ok: false; reason: string; retryable?: boolean };

export type RpcFetch = (url: string, init: RequestInit) => Promise<{ json(): Promise<unknown> }>;

export async function verifySolDeposit(
  signature: string,
  rpcFetch: RpcFetch = fetch,
  now = Date.now(),
): Promise<SolDepositResult> {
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
        jsonrpc: '2.0', id: 1, method: 'getTransaction',
        params: [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }],
      }),
    });
    tx = ((await res.json()) as any)?.result;
  } catch {
    return { ok: false, reason: 'Could not reach Solana RPC — try again in a moment', retryable: true };
  }

  if (!tx) return { ok: false, reason: 'Transaction not found (yet) — wait for confirmation and retry', retryable: true };
  if (tx.meta?.err) return { ok: false, reason: 'Transaction failed on-chain' };
  if (typeof tx.blockTime === 'number' && now - tx.blockTime * 1000 > MAX_AGE_MS) {
    return { ok: false, reason: 'Transaction too old — deposits must be redeemed within an hour' };
  }

  const keys: { pubkey: string; signer?: boolean }[] = tx.transaction?.message?.accountKeys ?? [];
  const pre: number[] = tx.meta?.preBalances ?? [];
  const post: number[] = tx.meta?.postBalances ?? [];
  if (keys.length === 0 || pre.length === 0) {
    return { ok: false, reason: 'Deposit not visible on-chain yet — still confirming, retry in a moment', retryable: true };
  }

  const treasuryIdx = keys.findIndex((k) => k.pubkey === SOL_TREASURY_WALLET);
  if (treasuryIdx < 0) {
    return { ok: false, reason: `No SOL sent to the treasury (${SOL_TREASURY_WALLET.slice(0, 8)}…)` };
  }
  const received = (post[treasuryIdx] ?? 0) - (pre[treasuryIdx] ?? 0);
  const sol = received / LAMPORTS_PER_SOL;
  if (received <= 0 || !isValidDepositSol(sol)) {
    return { ok: false, reason: `Deposit must be ${MIN_DEPOSIT_SOL}–${MAX_DEPOSIT_SOL} SOL in 0.1 steps (got ${sol.toFixed(3)})` };
  }

  // The payer is the fee-paying signer (account index 0) — the depositor.
  const sender = keys[0]?.pubkey;
  if (!sender || sender === SOL_TREASURY_WALLET) {
    return { ok: false, reason: 'Could not determine the paying wallet from the transaction' };
  }

  usedSignatures.add(signature);
  if (usedSignatures.size > 10_000) {
    const keep = [...usedSignatures].slice(-5_000);
    usedSignatures.clear();
    keep.forEach((s) => usedSignatures.add(s));
  }
  return { ok: true, wallet: sender, lamports: received };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** verifySolDeposit with bounded retries for transient RPC propagation lag. */
export async function verifySolDepositWithRetry(
  signature: string,
  rpcFetch: RpcFetch = fetch,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; now?: number } = {},
): Promise<SolDepositResult> {
  const attempts = opts.attempts ?? 6;
  const delayMs = opts.delayMs ?? 2500;
  const nap = opts.sleep ?? sleep;
  let last: SolDepositResult = { ok: false, reason: 'Verification did not run' };
  for (let i = 0; i < attempts; i++) {
    last = await verifySolDeposit(signature, rpcFetch, opts.now);
    if (last.ok || !last.retryable) return last;
    if (i < attempts - 1) await nap(delayMs);
  }
  return last;
}
