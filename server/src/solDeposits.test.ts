import { describe, it, expect } from 'vitest';
import { verifySolDeposit, verifySolDepositWithRetry, RpcFetch } from './solDeposits';
import { SOL_TREASURY_WALLET, solToLamports } from '../../shared/constants';

const NOW = 1_750_000_000_000;
const SENDER = 'SenderWa11et1111111111111111111111111111111';

let sigCounter = 0;
const SAFE = '123456789abcdefghijkmnpqrstuvwxyz';
function freshSig() {
  let n = ++sigCounter;
  let id = '';
  for (let i = 0; i < 6; i++) { id = SAFE[n % SAFE.length] + id; n = Math.floor(n / SAFE.length); }
  return (id + 'z'.repeat(58)).slice(0, 64);
}

/** Fake getTransaction for a native SOL transfer to the treasury. */
function fakeTx(opts: {
  sol?: number; treasury?: string; sender?: string; err?: unknown; blockTime?: number; missing?: boolean;
}): RpcFetch {
  const {
    sol = 0.1, treasury = SOL_TREASURY_WALLET, sender = SENDER,
    err = null, blockTime = Math.floor(NOW / 1000) - 60, missing = false,
  } = opts;
  const lamports = solToLamports(sol);
  const result = missing ? null : {
    blockTime,
    transaction: { message: { accountKeys: [{ pubkey: sender, signer: true }, { pubkey: treasury }] } },
    meta: { err, preBalances: [5 * 1e9, 1e9], postBalances: [5 * 1e9 - lamports - 5000, 1e9 + lamports] },
  };
  return async () => ({ json: async () => ({ result }) });
}

describe('SOL deposit verification', () => {
  it('accepts the flat 0.1 SOL deposit and credits the sender', async () => {
    const r = await verifySolDeposit(freshSig(), fakeTx({ sol: 0.1 }), NOW);
    expect(r).toEqual({ ok: true, wallet: SENDER, lamports: solToLamports(0.1) });
  });

  it('rejects any amount other than the flat 0.1 deposit', async () => {
    expect((await verifySolDeposit(freshSig(), fakeTx({ sol: 0.05 }), NOW)).ok).toBe(false); // too small
    expect((await verifySolDeposit(freshSig(), fakeTx({ sol: 0.2 }), NOW)).ok).toBe(false);  // too big
    expect((await verifySolDeposit(freshSig(), fakeTx({ sol: 0.15 }), NOW)).ok).toBe(false); // off-grid
  });

  it('rejects transfers to the wrong destination', async () => {
    const r = await verifySolDeposit(freshSig(), fakeTx({ treasury: 'NotTheTreasury11111111111111111111111111111' }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects failed transactions', async () => {
    const r = await verifySolDeposit(freshSig(), fakeTx({ err: { InstructionError: [0, 'Custom'] } }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects transactions older than the redemption window', async () => {
    const r = await verifySolDeposit(freshSig(), fakeTx({ blockTime: Math.floor(NOW / 1000) - 2 * 3600 }), NOW);
    expect(r.ok).toBe(false);
  });

  it('rejects double-redemption of the same signature', async () => {
    const sig = freshSig();
    expect((await verifySolDeposit(sig, fakeTx({}), NOW)).ok).toBe(true);
    expect((await verifySolDeposit(sig, fakeTx({}), NOW)).ok).toBe(false);
  });

  it('flags a not-yet-indexed tx as retryable, then succeeds on retry', async () => {
    const sig = freshSig();
    let calls = 0;
    const rpc: RpcFetch = (url, init) => { calls++; return (calls < 3 ? fakeTx({ missing: true }) : fakeTx({ sol: 0.1 }))(url, init); };
    const r = await verifySolDepositWithRetry(sig, rpc, { sleep: async () => {}, now: NOW });
    expect(r).toEqual({ ok: true, wallet: SENDER, lamports: solToLamports(0.1) });
    expect(calls).toBe(3);
  });
});
