/**
 * One-time initialize() of the deployed treasury program — sets the oracle and
 * makes the caller the admin. Raw web3.js (no IDL). Run AFTER deploying the .so.
 *
 *   ADMIN_KEYPAIR=/path/to/your-funded-wallet.json \
 *   ORACLE_PUBKEY=944GEbVG232HECDrwyRW5RR9ttEeFYnus6V9Acv2qHNc \
 *   RPC=https://api.mainnet-beta.solana.com \
 *   npx tsx onchain/initialize.ts
 */
import {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction,
  SystemProgram, sendAndConfirmTransaction,
} from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const RPC = process.env.RPC || 'https://api.mainnet-beta.solana.com';
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.ADMIN_KEYPAIR!, 'utf8'))));
const oracle = new PublicKey(process.env.ORACLE_PUBKEY!);
const programId = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync('onchain/target/deploy/aquarium_treasury-keypair.json', 'utf8'))),
).publicKey;

const conn = new Connection(RPC, 'confirmed');
const disc = (n: string) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const [config] = PublicKey.findProgramAddressSync([Buffer.from('config')], programId);
const [treasury] = PublicKey.findProgramAddressSync([Buffer.from('treasury')], programId);

async function main() {
  console.log('program:', programId.toBase58());
  console.log('admin:  ', admin.publicKey.toBase58());
  console.log('oracle: ', oracle.toBase58());
  console.log('config: ', config.toBase58());
  console.log('treasury PDA:', treasury.toBase58());

  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([disc('initialize'), oracle.toBuffer()]),
  });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [admin], { commitment: 'confirmed' });
  console.log('\n✅ initialized —', sig);
}

main().catch((e) => { console.error('\n❌', e?.message || e); process.exit(1); });
