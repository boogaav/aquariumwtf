/**
 * In-app withdrawals from the on-chain treasury program
 * (onchain/programs/aquarium-treasury). After cashing out, the player redeems
 * their pending SOL: the backend signs a voucher, and here we build the
 * transaction — an Ed25519 verify instruction + the program's `withdraw` — that
 * the player signs and submits. The program releases SOL from the keyless
 * treasury PDA to the player's own wallet.
 *
 * Gated by deploy config: until VITE_TREASURY_PROGRAM_ID + VITE_ORACLE_PUBKEY
 * are set (after `anchor deploy`), TREASURY_LIVE is false and withdrawals show
 * as "opening soon".
 */
import {
  Connection, PublicKey, Transaction, TransactionInstruction,
  Ed25519Program, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY,
} from '@solana/web3.js';
import type { WalletContextState } from '@solana/wallet-adapter-react';
import { serverUrl } from '../net/gameClient';

const PROGRAM_ID_STR = (import.meta.env.VITE_TREASURY_PROGRAM_ID as string | undefined) || '';
const ORACLE_PUBKEY_STR = (import.meta.env.VITE_ORACLE_PUBKEY as string | undefined) || '';
/** True once the treasury program is deployed and configured. */
export const TREASURY_LIVE = !!PROGRAM_ID_STR && !!ORACLE_PUBKEY_STR;

const SOLANA_RPC =
  (import.meta.env.VITE_SOLANA_RPC as string | undefined) || `${serverUrl().http}/rpc`;

export interface Voucher {
  player: string;
  amount: string;        // lamports
  nonce: string;
  signatureB64: string;
  messageB64: string;
}

/** Ask the server for this wallet's outstanding withdrawal voucher (or null). */
export async function fetchVoucher(wallet: string): Promise<Voucher | null> {
  const res = await fetch(`${serverUrl().http}/withdraw-voucher?wallet=${wallet}`);
  const data = await res.json();
  return data.ok ? (data.voucher as Voucher) : null;
}

/** Anchor's 8-byte instruction discriminator: sha256("global:<name>")[..8]. */
async function discriminator(name: string): Promise<Uint8Array> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`global:${name}`));
  return new Uint8Array(hash).slice(0, 8);
}

/**
 * Build, sign, and submit the withdrawal. Returns the tx signature. Throws if
 * the treasury program isn't configured yet.
 */
export async function withdrawTx(wallet: WalletContextState, voucher: Voucher): Promise<string> {
  if (!TREASURY_LIVE) throw new Error('Withdrawals are not enabled yet — the treasury program is still being deployed');
  if (!wallet.publicKey || !wallet.sendTransaction) throw new Error('Wallet not connected');

  const programId = new PublicKey(PROGRAM_ID_STR);
  const oracle = new PublicKey(ORACLE_PUBKEY_STR);
  const player = wallet.publicKey;
  const connection = new Connection(SOLANA_RPC, 'confirmed');

  const [config] = PublicKey.findProgramAddressSync([Buffer.from('config')], programId);
  const [treasury] = PublicKey.findProgramAddressSync([Buffer.from('treasury')], programId);
  const [nonceState] = PublicKey.findProgramAddressSync([Buffer.from('nonce'), player.toBuffer()], programId);

  // 1) Ed25519 verify ix — proves the oracle signed (player, amount, nonce).
  const edIx = Ed25519Program.createInstructionWithPublicKey({
    publicKey: oracle.toBytes(),
    message: new Uint8Array(Buffer.from(voucher.messageB64, 'base64')),
    signature: new Uint8Array(Buffer.from(voucher.signatureB64, 'base64')),
  });

  // 2) withdraw ix — discriminator + amount(u64 LE) + nonce(u64 LE).
  const data = Buffer.alloc(8 + 8 + 8);
  Buffer.from(await discriminator('withdraw')).copy(data, 0);
  data.writeBigUInt64LE(BigInt(voucher.amount), 8);
  data.writeBigUInt64LE(BigInt(voucher.nonce), 16);
  const withdrawIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: player, isSigner: true, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: nonceState, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });

  const tx = new Transaction().add(edIx, withdrawIx);
  tx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
  tx.feePayer = player;

  const signature = await wallet.sendTransaction(tx, connection);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await fetch(SOLANA_RPC, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignatureStatuses', params: [[signature]] }),
    });
    const st = (await res.json())?.result?.value?.[0];
    if (st?.err) throw new Error('Withdrawal failed on-chain');
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return signature;
  }
  throw new Error('Withdrawal not confirmed in time — check your wallet');
}
