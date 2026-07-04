# Aquarium Treasury — on-chain SOL custody

A minimal Anchor program that removes custody from the backend: deposited SOL
lives in a **keyless treasury PDA**, and withdrawals are released **by the
program** against an **off-chain oracle voucher**. The operator never signs a
Solana transaction — the only key the backend holds is an *oracle key that signs
messages*, and funds always go to the depositor's **own** wallet.

```
deposit:   user --SOL--> treasury PDA            (user signs; program-owned vault)
play:      kills/cash-out tracked OFF-CHAIN by the game server (the oracle)
withdraw:  user submits [ed25519 verify ix] + [withdraw ix]
           program checks oracle sig over (player, amount, nonce) → pays PDA→user
```

## What's here
- `programs/aquarium-treasury/src/lib.rs` — the program (`initialize`, `set_oracle`,
  `set_paused`, `deposit`, `withdraw`).
- Backend voucher signer lives in the main repo: `server/src/voucher.ts`
  (`buildWithdrawMessage` byte layout **must** match `withdraw_message` in lib.rs).
- Voucher endpoint: `GET /withdraw-voucher?wallet=<pubkey>` (server/src/index.ts),
  gated by the `ORACLE_SECRET_KEY` env.

## Build & deploy (devnet)
Prereqs: Rust, Solana CLI, Anchor **0.30.1** (`avm use 0.30.1`).

```bash
cd onchain
anchor build
anchor keys list                      # copy the program id…
#  → paste it into declare_id!() in lib.rs AND [programs.devnet] in Anchor.toml
anchor build                          # rebuild with the real id

# Oracle keypair — pubkey goes on-chain, secret goes to the backend (NEVER a tx signer)
solana-keygen new -o oracle.json
solana-keygen pubkey oracle.json      # → ORACLE_PUBKEY

anchor deploy --provider.cluster devnet
# call initialize(ORACLE_PUBKEY) once (admin = your deployer wallet) via a script/test
```

Then on the game server set:
- `ORACLE_SECRET_KEY` = the bytes of `oracle.json` (JSON array) or its base58 form.
- `SOL_TREASURY_WALLET` (shared/constants.ts) = the **treasury PDA**:
  `PublicKey.findProgramAddressSync([Buffer.from('treasury')], programId)`.
  Deposits are verified as native SOL transfers to that address (already wired
  in `server/src/solDeposits.ts`).

## Validate on devnet (one shot)
`tests/aquarium-treasury.ts` exercises the whole path — initialize, deposit funds
the treasury PDA, a valid oracle-voucher withdraw pays out and advances the
nonce, and every security rejection (replay, non-oracle signature, tampered
amount, pause) fails as expected.

```bash
cd onchain
yarn install            # or npm install
anchor test             # localnet by default; add --provider.cluster devnet for devnet
```

This is the gate to clear before mainnet — it confirms the ed25519-sysvar parsing
and the exact voucher byte layout against a real runtime.

## Go-live checklist (after `anchor test` passes)
1. `anchor deploy` (devnet, then mainnet); note the program id.
2. **Client** `.env`: `VITE_TREASURY_PROGRAM_ID=<program id>`, `VITE_ORACLE_PUBKEY=<oracle pubkey>` → flips `TREASURY_LIVE` on, enabling the in-app Withdraw button.
3. **Server** secret: `ORACLE_SECRET_KEY=<oracle.json bytes / base58>`.
4. **shared/constants.ts** `SOL_TREASURY_WALLET` → the **treasury PDA** (not the BUZk… wallet) so deposits and withdrawals share one vault.
5. The voucher byte layout is shared by three places — keep them identical:
   `withdraw_message` (lib.rs), `buildWithdrawMessage` (server/src/voucher.ts),
   and `withdrawMessage` (this test) / `treasury.ts` on the client.

## Withdraw transaction (client)
The program verifies the oracle signature via the Ed25519 native program, so the
client puts **two** instructions in one transaction, in order:

```ts
import { Ed25519Program } from '@solana/web3.js';
const { voucher } = await (await fetch(`${server}/withdraw-voucher?wallet=${pk}`)).json();
const message   = Buffer.from(voucher.messageB64, 'base64');
const signature = Buffer.from(voucher.signatureB64, 'base64');

const edIx = Ed25519Program.createInstructionWithPublicKey({
  publicKey: ORACLE_PUBKEY.toBytes(), message, signature,   // defaults to "current instruction"
});
const withdrawIx = await program.methods
  .withdraw(new BN(voucher.amount), new BN(voucher.nonce))
  .accounts({ player: pk, /* treasury, config, nonceState, instructionsSysvar, systemProgram via PDAs */ })
  .instruction();

await sendTransaction(new Transaction().add(edIx, withdrawIx), connection); // user signs & pays the fee
```
A relayer can submit this instead of the user (still can't steal — funds go to `player`).

## Security model & TODO before mainnet
- **No custody:** treasury PDA has no key; only `withdraw`/`deposit` move it; no
  instruction sends funds to the oracle or admin.
- **Withdraw-to-self:** the voucher binds `player`; even a leaked oracle key can't
  redirect funds elsewhere — only authorize a player to pull to their own wallet.
- **Replay-safe:** strictly increasing per-wallet `nonce`; the backend keeps one
  outstanding voucher per wallet (`server/src/voucher.ts`).
- **Pause switch:** `set_paused(true)` halts withdrawals (admin).
- **TODO:**
  1. **Clear vouchers on settlement** — subscribe to `WithdrawEvent` logs and call
     `clearVoucher(wallet)` so re-issued vouchers track on-chain reality.
  2. **Treasury rent floor** — keep the PDA above the 0-byte rent-exempt minimum
     (don't allow it to drain to exactly 0 mid-life); fund it once at init.
  3. **Withdrawal caps / timelock** for large amounts (defense-in-depth vs an
     oracle compromise).
  4. **Test the ed25519-sysvar parsing on devnet** against a real tx before
     mainnet, and get an audit.
```
