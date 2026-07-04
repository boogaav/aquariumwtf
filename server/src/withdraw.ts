/**
 * Custodial withdrawals. The treasury holds deposited SOL; when a player cashes
 * out (recorded in world.pendingWithdrawals), this sends their SOL back on-chain.
 *
 * ⚠️ CUSTODIAL: the server holds the treasury keypair (TREASURY_SECRET_KEY) and
 * signs payouts. This is the pragmatic path until the trustless on-chain program
 * (onchain/) is deployed. Guards: the keypair MUST match SOL_TREASURY_WALLET;
 * callers are wallet-authenticated (SIWS) and can only withdraw their own
 * server-tracked pending balance to their own address.
 */
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { SOL_TREASURY_WALLET } from '../../shared/constants';

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
/** Sanity cap — a single withdrawal above this is refused (bug/exploit guard). */
const MAX_WITHDRAW_LAMPORTS = 100 * 1_000_000_000; // 100 SOL

const treasury: Keypair | null = (() => {
  const raw = process.env.TREASURY_SECRET_KEY;
  if (!raw) return null;
  try {
    const bytes = raw.trim().startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw.trim());
    const kp = Keypair.fromSecretKey(bytes);
    if (kp.publicKey.toBase58() !== SOL_TREASURY_WALLET) {
      console.error(`[withdraw] key ${kp.publicKey.toBase58()} != SOL_TREASURY_WALLET ${SOL_TREASURY_WALLET} — withdrawals DISABLED`);
      return null;
    }
    console.log('[withdraw] treasury keypair loaded — withdrawals ENABLED');
    return kp;
  } catch {
    console.error('[withdraw] TREASURY_SECRET_KEY malformed — withdrawals disabled');
    return null;
  }
})();

export const withdrawalsEnabled = !!treasury;

export type WithdrawResult = { ok: true; signature: string } | { ok: false; reason: string };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Send `lamports` from the treasury to `wallet`; confirms before returning. */
export async function sendWithdrawal(wallet: string, lamports: number): Promise<WithdrawResult> {
  if (!treasury) return { ok: false, reason: 'Withdrawals are not enabled yet' };
  if (lamports <= 0) return { ok: false, reason: 'Nothing to withdraw' };
  if (lamports > MAX_WITHDRAW_LAMPORTS) return { ok: false, reason: 'Amount exceeds the per-withdrawal cap' };

  let to: PublicKey;
  try { to = new PublicKey(wallet); } catch { return { ok: false, reason: 'Invalid wallet' }; }

  try {
    const connection = new Connection(RPC_URL, 'confirmed');
    const bal = await connection.getBalance(treasury.publicKey);
    if (bal < lamports) return { ok: false, reason: 'Treasury balance too low — contact support' };

    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ feePayer: treasury.publicKey, recentBlockhash: blockhash }).add(
      SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: to, lamports }),
    );
    const signature = await connection.sendTransaction(tx, [treasury]);

    // Poll for confirmation (avoids relying on WebSocket subscriptions).
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      const st = (await connection.getSignatureStatuses([signature])).value[0];
      if (st?.err) return { ok: false, reason: 'Withdrawal failed on-chain' };
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
        return { ok: true, signature };
      }
    }
    return { ok: false, reason: 'Withdrawal not confirmed in time — it may still land; retry shortly' };
  } catch (e) {
    return { ok: false, reason: (e as Error).message || 'Withdrawal error' };
  }
}
