import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import {
  PublicKey, Keypair, Ed25519Program, SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import nacl from "tweetnacl";
import { assert } from "chai";
import { AquariumTreasury } from "../target/types/aquarium_treasury";

const MSG_PREFIX = Buffer.from("AQUARIUM_WITHDRAW_V1"); // must match MSG_PREFIX in lib.rs

/** Rebuild the exact bytes the program reconstructs (and the oracle signs). */
function withdrawMessage(player: PublicKey, amount: bigint, nonce: bigint): Buffer {
  const buf = Buffer.alloc(MSG_PREFIX.length + 32 + 8 + 8);
  let o = 0;
  MSG_PREFIX.copy(buf, o); o += MSG_PREFIX.length;
  player.toBuffer().copy(buf, o); o += 32;
  buf.writeBigUInt64LE(amount, o); o += 8;
  buf.writeBigUInt64LE(nonce, o);
  return buf;
}

/** Build the [ed25519 verify] + [withdraw] transaction the way the client does. */
async function withdraw(
  program: Program<AquariumTreasury>,
  player: PublicKey,
  oracleSign: Keypair,            // key that signs the voucher (the oracle, unless testing forgery)
  oraclePubkeyForIx: PublicKey,   // pubkey put in the ed25519 ix (== signer, normally)
  amount: bigint,
  nonce: bigint,
  signedAmount: bigint = amount,  // tamper: sign a DIFFERENT amount than we call with
) {
  const programId = program.programId;
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
  const [treasury] = PublicKey.findProgramAddressSync([Buffer.from("treasury")], programId);
  const [nonceState] = PublicKey.findProgramAddressSync([Buffer.from("nonce"), player.toBuffer()], programId);

  const message = withdrawMessage(player, signedAmount, nonce);
  const signature = nacl.sign.detached(new Uint8Array(message), oracleSign.secretKey);
  const edIx = Ed25519Program.createInstructionWithPublicKey({
    publicKey: oraclePubkeyForIx.toBytes(),
    message: new Uint8Array(message),
    signature,
  });

  return program.methods
    .withdraw(new BN(amount.toString()), new BN(nonce.toString()))
    .accounts({
      player,
      treasury,
      config,
      nonceState,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
      systemProgram: SystemProgram.programId,
    })
    .preInstructions([edIx])
    .rpc();
}

describe("aquarium-treasury", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.AquariumTreasury as Program<AquariumTreasury>;

  const oracle = Keypair.generate();
  const player = provider.wallet.publicKey;
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], program.programId);
  const [treasury] = PublicKey.findProgramAddressSync([Buffer.from("treasury")], program.programId);

  const sol = (n: number) => BigInt(Math.round(n * LAMPORTS_PER_SOL));
  const bal = (pk: PublicKey) => provider.connection.getBalance(pk);

  it("initializes with the oracle", async () => {
    await program.methods.initialize(oracle.publicKey).accounts({
      admin: player, config, treasury, systemProgram: SystemProgram.programId,
    }).rpc();
    const cfg = await program.account.config.fetch(config);
    assert.ok(cfg.oracle.equals(oracle.publicKey));
    assert.ok(cfg.admin.equals(player));
    assert.equal(cfg.paused, false);
  });

  it("accepts a deposit into the treasury PDA", async () => {
    const before = await bal(treasury);
    await program.methods.deposit(new BN(sol(1).toString())).accounts({
      player, treasury, config, systemProgram: SystemProgram.programId,
    }).rpc();
    assert.equal(await bal(treasury), before + Number(sol(1)));
  });

  it("withdraws against a valid oracle voucher and pays from the PDA", async () => {
    const before = await bal(treasury);
    await withdraw(program, player, oracle, oracle.publicKey, sol(0.3), 1n);
    assert.equal(await bal(treasury), before - Number(sol(0.3)));    // treasury pays exactly the amount
    const [nonceState] = PublicKey.findProgramAddressSync([Buffer.from("nonce"), player.toBuffer()], program.programId);
    assert.equal((await program.account.nonceState.fetch(nonceState)).lastNonce.toNumber(), 1);
  });

  it("rejects replay of a used/stale nonce", async () => {
    try {
      await withdraw(program, player, oracle, oracle.publicKey, sol(0.3), 1n);
      assert.fail("stale nonce should have been rejected");
    } catch (e: any) {
      assert.match(e.toString(), /StaleNonce|Stale or reused/);
    }
  });

  it("rejects a voucher not signed by the configured oracle", async () => {
    const forger = Keypair.generate();
    try {
      // forger signs, and we put the forger's pubkey in the ed25519 ix so the
      // native verify passes — but the program checks pubkey == config.oracle.
      await withdraw(program, player, forger, forger.publicKey, sol(0.3), 2n);
      assert.fail("non-oracle signature should have been rejected");
    } catch (e: any) {
      assert.match(e.toString(), /WrongOracle|not from the configured oracle/);
    }
  });

  it("rejects a tampered amount (sign 0.3, call 0.5)", async () => {
    try {
      await withdraw(program, player, oracle, oracle.publicKey, sol(0.5), 2n, sol(0.3));
      assert.fail("amount mismatch should have been rejected");
    } catch (e: any) {
      assert.match(e.toString(), /MessageMismatch|does not match/);
    }
  });

  it("honors the pause switch", async () => {
    await program.methods.setPaused(true).accounts({ admin: player, config }).rpc();
    try {
      await withdraw(program, player, oracle, oracle.publicKey, sol(0.3), 2n);
      assert.fail("paused withdrawals should have been rejected");
    } catch (e: any) {
      assert.match(e.toString(), /Paused|paused/);
    }
    await program.methods.setPaused(false).accounts({ admin: player, config }).rpc();
    // with a fresh higher nonce it works again
    await withdraw(program, player, oracle, oracle.publicKey, sol(0.3), 2n);
  });
});
