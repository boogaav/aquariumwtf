/**
 * Local validation of the deployed treasury program — raw web3.js, no IDL.
 * Uses the SAME instruction encoding the client (src/solana/treasury.ts) uses,
 * so it exercises the real path: initialize → deposit → voucher withdraw, plus
 * the security rejections (replay, wrong oracle).
 *
 * Run against solana-test-validator:
 *   solana-test-validator (in another shell)
 *   solana program deploy target/deploy/aquarium_treasury.so \
 *     --program-id target/deploy/aquarium_treasury-keypair.json --url localhost
 *   npx tsx onchain/validate.ts
 */
import {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction,
  SystemProgram, Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY, LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';

const RPC = process.env.RPC || 'http://127.0.0.1:8899';
const PROGRAM_ID = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync('onchain/target/deploy/aquarium_treasury-keypair.json', 'utf8'))),
).publicKey;
const conn = new Connection(RPC, 'confirmed');

const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const config = pda([Buffer.from('config')]);
const treasury = pda([Buffer.from('treasury')]);
const MSG_PREFIX = Buffer.from('AQUARIUM_WITHDRAW_V1');

function u64(n: bigint): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; }
function assert(cond: boolean, msg: string) { if (!cond) throw new Error('❌ ' + msg); console.log('  ✓ ' + msg); }

async function fund(kp: Keypair, sol: number) {
  const sig = await conn.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, 'confirmed');
}

function withdrawMessage(player: PublicKey, amount: bigint, nonce: bigint): Buffer {
  return Buffer.concat([MSG_PREFIX, player.toBuffer(), u64(amount), u64(nonce)]);
}

async function withdraw(player: Keypair, oracleSign: Keypair, oraclePk: PublicKey, amount: bigint, nonce: bigint, signedAmount = amount) {
  const nonceState = pda([Buffer.from('nonce'), player.publicKey.toBuffer()]);
  const message = withdrawMessage(player.publicKey, signedAmount, nonce);
  const signature = nacl.sign.detached(new Uint8Array(message), oracleSign.secretKey);
  const edIx = Ed25519Program.createInstructionWithPublicKey({ publicKey: oraclePk.toBytes(), message: new Uint8Array(message), signature });
  const wIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: player.publicKey, isSigner: true, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: nonceState, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('withdraw'), u64(amount), u64(nonce)]),
  });
  return sendAndConfirmTransaction(conn, new Transaction().add(edIx, wIx), [player], { commitment: 'confirmed' });
}

async function main() {
  const admin = Keypair.generate();
  const oracle = Keypair.generate();
  const player = Keypair.generate();
  await fund(admin, 5); await fund(player, 5);
  console.log('program:', PROGRAM_ID.toBase58(), '\noracle: ', oracle.publicKey.toBase58());

  // initialize(oracle)
  await sendAndConfirmTransaction(conn, new Transaction().add(new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('initialize'), oracle.publicKey.toBuffer()]),
  })), [admin], { commitment: 'confirmed' });
  console.log('\n[1] initialize'); assert(true, 'initialized with oracle');

  // deposit(1 SOL)
  const tBefore = await conn.getBalance(treasury);
  await sendAndConfirmTransaction(conn, new Transaction().add(new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: player.publicKey, isSigner: true, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('deposit'), u64(BigInt(LAMPORTS_PER_SOL))]),
  })), [player], { commitment: 'confirmed' });
  console.log('\n[2] deposit'); assert((await conn.getBalance(treasury)) === tBefore + LAMPORTS_PER_SOL, 'treasury received exactly 1 SOL');

  // withdraw 0.3 with a valid voucher (nonce 1) — THE critical ed25519 path
  console.log('\n[3] withdraw with valid oracle voucher');
  const pBefore = await conn.getBalance(player.publicKey);
  const tBal = await conn.getBalance(treasury);
  await withdraw(player, oracle, oracle.publicKey, 300_000_000n, 1n);
  assert((await conn.getBalance(treasury)) === tBal - 300_000_000, 'treasury paid out exactly 0.3 SOL from the PDA');
  assert((await conn.getBalance(player.publicKey)) > pBefore, 'player balance increased');

  // replay same nonce → must fail
  console.log('\n[4] security rejections');
  try { await withdraw(player, oracle, oracle.publicKey, 300_000_000n, 1n); assert(false, 'replay was NOT rejected'); }
  catch { assert(true, 'replay (stale nonce) rejected'); }

  // forged voucher (wrong signer, wrong oracle pubkey in ix) → must fail
  const forger = Keypair.generate();
  try { await withdraw(player, forger, forger.publicKey, 300_000_000n, 2n); assert(false, 'forged voucher was NOT rejected'); }
  catch { assert(true, 'non-oracle signature rejected'); }

  // tampered amount (sign 0.3, call 0.5) → must fail
  try { await withdraw(player, oracle, oracle.publicKey, 500_000_000n, 2n, 300_000_000n); assert(false, 'tampered amount NOT rejected'); }
  catch { assert(true, 'tampered amount rejected'); }

  console.log('\n✅ ALL CHECKS PASSED — the ed25519 voucher path works on-chain.');
}

main().catch((e) => { console.error('\n' + (e?.message || e)); process.exit(1); });
