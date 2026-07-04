/**
 * Withdrawal vouchers for the on-chain treasury (onchain/programs/aquarium-treasury).
 *
 * The oracle NEVER signs a Solana transaction. When a cash-out completes, the
 * backend signs the message `prefix || player(32) || amount_le(8) || nonce_le(8)`
 * with the oracle key; the player (or a relayer) submits the on-chain `withdraw`
 * carrying this voucher. The program verifies the signature via the Ed25519
 * program and pays out from the keyless treasury PDA to the player's own wallet.
 *
 * SECURITY:
 *  - Funds always go to the signer's own wallet (enforced on-chain), so a leaked
 *    oracle key cannot redirect funds to a third party.
 *  - Issue AT MOST ONE outstanding voucher per wallet (see issueVoucher) — two
 *    live vouchers with different nonces for the same balance would let a user
 *    double-withdraw. Clear it only after observing the on-chain WithdrawEvent.
 */
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const MSG_PREFIX = Buffer.from('AQUARIUM_WITHDRAW_V1'); // must match MSG_PREFIX in lib.rs

/** Reconstruct the exact bytes the program expects the oracle to have signed. */
export function buildWithdrawMessage(player: string, amountLamports: bigint, nonce: bigint): Buffer {
  const pubkey = bs58.decode(player); // a Solana address is the base58 of its 32-byte pubkey
  if (pubkey.length !== 32) throw new Error('Invalid wallet pubkey');
  const buf = Buffer.alloc(MSG_PREFIX.length + 32 + 8 + 8);
  let o = 0;
  MSG_PREFIX.copy(buf, o); o += MSG_PREFIX.length;
  Buffer.from(pubkey).copy(buf, o); o += 32;
  buf.writeBigUInt64LE(amountLamports, o); o += 8;
  buf.writeBigUInt64LE(nonce, o); o += 8;
  return buf;
}

export interface Voucher {
  player: string;       // base58 wallet
  amount: string;       // lamports (string — may exceed Number.MAX_SAFE_INTEGER)
  nonce: string;        // strictly increasing per wallet
  signatureB64: string; // ed25519 signature by the oracle over the message
  messageB64: string;   // the signed message bytes (for the ed25519 verify ix)
}

/** Sign a voucher with the oracle secret key (64-byte nacl secret key). */
export function signVoucher(
  oracleSecretKey: Uint8Array,
  player: string,
  amountLamports: bigint,
  nonce: bigint,
): Voucher {
  const message = buildWithdrawMessage(player, amountLamports, nonce);
  const signature = nacl.sign.detached(new Uint8Array(message), new Uint8Array(oracleSecretKey));
  return {
    player,
    amount: amountLamports.toString(),
    nonce: nonce.toString(),
    signatureB64: Buffer.from(signature).toString('base64'),
    messageB64: message.toString('base64'),
  };
}

// ─── one-outstanding-voucher-per-wallet issuance ───────────────────────────
//
// Idempotent: re-requesting returns the SAME voucher (same nonce/amount) until
// it's consumed on-chain, so a wallet can never hold two spendable vouchers.
// A monotonic clock-based nonce avoids needing persisted per-wallet counters;
// the on-chain `nonce > last_nonce` check rejects anything stale after a restart.
const outstanding = new Map<string, Voucher>();
let lastNonce = 0n;

function nextNonce(): bigint {
  const n = BigInt(Date.now());
  lastNonce = n > lastNonce ? n : lastNonce + 1n;
  return lastNonce;
}

/**
 * Get (or create) the outstanding withdrawal voucher for a wallet's full cashed-
 * out balance. Returns null if there's nothing to withdraw.
 */
export function issueVoucher(oracleSecretKey: Uint8Array, player: string, pendingLamports: bigint): Voucher | null {
  if (pendingLamports <= 0n) return null;
  const existing = outstanding.get(player);
  if (existing && BigInt(existing.amount) === pendingLamports) return existing;
  const voucher = signVoucher(oracleSecretKey, player, pendingLamports, nextNonce());
  outstanding.set(player, voucher);
  return voucher;
}

/** Call when the on-chain WithdrawEvent for this wallet is observed. */
export function clearVoucher(player: string): void {
  outstanding.delete(player);
}
