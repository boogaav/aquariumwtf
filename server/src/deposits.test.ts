import { describe, it, expect } from 'vitest';
import { verifyDeposit, verifyDepositWithRetry, RpcFetch } from './deposits';
import { FISH_MINT, PRIZE_POOL_WALLET, TICKET_PRICE_FISH, FISH_DECIMALS } from '../../shared/constants';

const NOW = 1_750_000_000_000;
const BUYER = 'BuyerWa11et1111111111111111111111111111111';
const TICKET_RAW = BigInt(TICKET_PRICE_FISH) * BigInt(10 ** FISH_DECIMALS);

let sigCounter = 0;
// base58-safe alphabet (no 0/O/I/l)
const SAFE = '123456789abcdefghijkmnpqrstuvwxyz';
function freshSig() {
  // Fixed-width positional encoding of the counter → collision-free, unlike a
  // padded decimal string. Pads to a valid 64-char base58 signature.
  let n = ++sigCounter;
  let id = '';
  for (let i = 0; i < 6; i++) { id = SAFE[n % SAFE.length] + id; n = Math.floor(n / SAFE.length); }
  return (id + 'z'.repeat(58)).slice(0, 64);
}

/** Builds a fake getTransaction RPC response for a MYTH transfer. */
function fakeTx(opts: {
  amountRaw?: bigint;
  to?: string;
  from?: string;
  err?: unknown;
  blockTime?: number;
  missing?: boolean;
}): RpcFetch {
  const {
    amountRaw = TICKET_RAW,
    to = PRIZE_POOL_WALLET,
    from = BUYER,
    err = null,
    blockTime = Math.floor(NOW / 1000) - 60,
    missing = false,
  } = opts;
  const result = missing ? null : {
    blockTime,
    meta: {
      err,
      preTokenBalances: [
        { accountIndex: 1, mint: FISH_MINT, owner: from, uiTokenAmount: { amount: String(TICKET_RAW * 10n) } },
        { accountIndex: 2, mint: FISH_MINT, owner: to, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: FISH_MINT, owner: from, uiTokenAmount: { amount: String(TICKET_RAW * 10n - amountRaw) } },
        { accountIndex: 2, mint: FISH_MINT, owner: to, uiTokenAmount: { amount: String(amountRaw) } },
      ],
    },
  };
  return async () => ({ json: async () => ({ result }) });
}

describe('on-chain ticket verification', () => {
  it('accepts a valid 1 $FISH transfer and credits the sender', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({}), NOW);
    expect(r).toEqual({ ok: true, wallet: BUYER, tickets: 1 });
  });

  it('credits multiple tickets for larger transfers', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ amountRaw: TICKET_RAW * 7n / 2n }), NOW);
    expect(r).toEqual({ ok: true, wallet: BUYER, tickets: 3 }); // floor(3.5)
  });

  it('rejects double-redemption of the same signature', async () => {
    const sig = freshSig();
    const rpc = fakeTx({});
    expect((await verifyDeposit(sig, rpc, NOW)).ok).toBe(true);
    const replay = await verifyDeposit(sig, rpc, NOW);
    expect(replay.ok).toBe(false);
  });

  it('rejects transfers below the ticket price', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ amountRaw: TICKET_RAW - 1n }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects transfers to the wrong destination', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ to: 'SomeOtherWa11et111111111111111111111111111' }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects failed transactions', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ err: { InstructionError: [0, 'Custom'] } }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects transactions older than the redemption window', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ blockTime: Math.floor(NOW / 1000) - 2 * 3600 }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects unknown transactions', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ missing: true }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects malformed signatures without calling the RPC', async () => {
    let called = false;
    const rpc: RpcFetch = async () => { called = true; return { json: async () => ({}) }; };
    const r = await verifyDeposit('not-a-signature!!', rpc, NOW);
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });

  it('flags a not-yet-indexed transaction as retryable', async () => {
    const r = await verifyDeposit(freshSig(), fakeTx({ missing: true }), NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryable).toBe(true);
  });
});

describe('verifyDepositWithRetry', () => {
  const noNap = async () => {};

  it('retries past transient RPC lag and then succeeds', async () => {
    const sig = freshSig();
    const ok = fakeTx({});
    let calls = 0;
    // First two checks: tx not indexed yet (retryable); third: confirmed.
    const rpc: RpcFetch = (url, init) => {
      calls++;
      return (calls < 3 ? fakeTx({ missing: true }) : ok)(url, init);
    };
    const r = await verifyDepositWithRetry(sig, rpc, { sleep: noNap, now: NOW });
    expect(r).toEqual({ ok: true, wallet: BUYER, tickets: 1 });
    expect(calls).toBe(3);
  });

  it('does not retry a terminal failure (underpayment)', async () => {
    let calls = 0;
    const rpc: RpcFetch = (url, init) => { calls++; return fakeTx({ amountRaw: TICKET_RAW - 1n })(url, init); };
    const r = await verifyDepositWithRetry(freshSig(), rpc, { sleep: noNap, now: NOW });
    expect(r.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it('gives up after the attempt budget on persistent lag', async () => {
    let calls = 0;
    const rpc: RpcFetch = (url, init) => { calls++; return fakeTx({ missing: true })(url, init); };
    const r = await verifyDepositWithRetry(freshSig(), rpc, { sleep: noNap, now: NOW, attempts: 4 });
    expect(r.ok).toBe(false);
    expect(calls).toBe(4);
  });
});
