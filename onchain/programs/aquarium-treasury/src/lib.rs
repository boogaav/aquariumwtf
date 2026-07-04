use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    ed25519_program,
    program::{invoke, invoke_signed},
    system_instruction,
    sysvar::instructions::{load_current_index_checked, load_instruction_at_checked},
};

declare_id!("6ZxHTZEP7xfFjHmdXpJPQXuUHnkFR5t7qxFDTxx8B1bL"); // replace after `anchor keys list`

const CONFIG_SEED: &[u8] = b"config";
const TREASURY_SEED: &[u8] = b"treasury";
const NONCE_SEED: &[u8] = b"nonce";
/// Domain separator so a voucher can't be replayed against another program.
const MSG_PREFIX: &[u8] = b"AQUARIUM_WITHDRAW_V1";

#[program]
pub mod aquarium_treasury {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, oracle: Pubkey) -> Result<()> {
        let cfg = &mut ctx.accounts.config;
        cfg.admin = ctx.accounts.admin.key();
        cfg.oracle = oracle;
        cfg.treasury_bump = ctx.bumps.treasury;
        cfg.config_bump = ctx.bumps.config;
        cfg.paused = false;
        Ok(())
    }

    /// Rotate the oracle pubkey (e.g. key rotation). Admin only.
    pub fn set_oracle(ctx: Context<AdminOnly>, new_oracle: Pubkey) -> Result<()> {
        ctx.accounts.config.oracle = new_oracle;
        Ok(())
    }

    /// Emergency stop for withdrawals. Admin only.
    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        Ok(())
    }

    /// Deposit SOL into the keyless treasury PDA. (A plain transfer to the PDA
    /// address works too; this variant just emits an event the server indexes.)
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, AquariumError::InvalidAmount);
        invoke(
            &system_instruction::transfer(
                &ctx.accounts.player.key(),
                &ctx.accounts.treasury.key(),
                amount,
            ),
            &[
                ctx.accounts.player.to_account_info(),
                ctx.accounts.treasury.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
        emit!(DepositEvent { player: ctx.accounts.player.key(), amount });
        Ok(())
    }

    /// Withdraw `amount` lamports to the CALLER, authorized by an off-chain
    /// oracle voucher (ed25519). The oracle never signs a transaction — it signs
    /// the message `prefix || player || amount_le || nonce_le`, verified here via
    /// the instructions sysvar. Funds always go to the signer's own wallet, so
    /// even a leaked oracle key cannot redirect funds to a third party.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64, nonce: u64) -> Result<()> {
        let cfg = &ctx.accounts.config;
        require!(!cfg.paused, AquariumError::Paused);
        require!(amount > 0, AquariumError::InvalidAmount);

        // 1) Replay guard — vouchers must use strictly increasing nonces.
        let nstate = &mut ctx.accounts.nonce_state;
        require!(nonce > nstate.last_nonce, AquariumError::StaleNonce);

        // 2) Verify the oracle signed (player, amount, nonce) for THIS caller.
        let expected = withdraw_message(&ctx.accounts.player.key(), amount, nonce);
        verify_oracle_sig(&ctx.accounts.instructions_sysvar, &cfg.oracle, &expected)?;

        // 3) Pay out: treasury PDA -> caller, the PDA signing via its seeds.
        require!(ctx.accounts.treasury.lamports() >= amount, AquariumError::InsufficientTreasury);
        invoke_signed(
            &system_instruction::transfer(
                &ctx.accounts.treasury.key(),
                &ctx.accounts.player.key(),
                amount,
            ),
            &[
                ctx.accounts.treasury.to_account_info(),
                ctx.accounts.player.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
            &[&[TREASURY_SEED, &[cfg.treasury_bump]]],
        )?;

        nstate.last_nonce = nonce;
        emit!(WithdrawEvent { player: ctx.accounts.player.key(), amount, nonce });
        Ok(())
    }
}

/// The exact bytes the oracle signs and the program reconstructs. The TS helper
/// `buildWithdrawMessage` MUST produce identical bytes.
pub fn withdraw_message(player: &Pubkey, amount: u64, nonce: u64) -> Vec<u8> {
    let mut m = Vec::with_capacity(MSG_PREFIX.len() + 32 + 8 + 8);
    m.extend_from_slice(MSG_PREFIX);
    m.extend_from_slice(player.as_ref());
    m.extend_from_slice(&amount.to_le_bytes());
    m.extend_from_slice(&nonce.to_le_bytes());
    m
}

/// Validate the Ed25519 verify instruction that must immediately precede this
/// one, ensuring `oracle` signed exactly `expected`. The native Ed25519 program
/// has already checked the signature is valid; we only confirm WHICH key signed
/// WHICH message, and that the offsets reference this instruction's own data.
fn verify_oracle_sig(ix_sysvar: &AccountInfo, oracle: &Pubkey, expected: &[u8]) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)?;
    require!(current > 0, AquariumError::MissingSig);
    let ed_ix = load_instruction_at_checked((current - 1) as usize, ix_sysvar)?;
    require_keys_eq!(ed_ix.program_id, ed25519_program::ID, AquariumError::MissingSig);

    let data = &ed_ix.data;
    // Single-signature layout from Ed25519Program.createInstructionWithPublicKey:
    // [0]=num_sigs(1) [1]=padding [2..16]=offsets [16..48]=pubkey [48..112]=sig [112..]=msg
    require!(data.len() >= 16 + 32 + 64, AquariumError::BadSig);
    require!(data[0] == 1, AquariumError::BadSig);

    let u16_at = |o: usize| u16::from_le_bytes([data[o], data[o + 1]]);
    let sig_ix_idx = u16_at(4);
    let pk_off = u16_at(6) as usize;
    let pk_ix_idx = u16_at(8);
    let msg_off = u16_at(10) as usize;
    let msg_size = u16_at(12) as usize;
    let msg_ix_idx = u16_at(14);

    // 0xffff = "this instruction" — all three must reference the ed25519 ix's own data.
    require!(
        sig_ix_idx == u16::MAX && pk_ix_idx == u16::MAX && msg_ix_idx == u16::MAX,
        AquariumError::BadSig
    );
    require!(pk_off + 32 <= data.len(), AquariumError::BadSig);
    require!(msg_off + msg_size <= data.len(), AquariumError::BadSig);

    require!(&data[pk_off..pk_off + 32] == oracle.as_ref(), AquariumError::WrongOracle);
    require!(&data[msg_off..msg_off + msg_size] == expected, AquariumError::MessageMismatch);
    Ok(())
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::SIZE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    /// Keyless SOL vault PDA (system-owned, no data).
    #[account(seeds = [TREASURY_SEED], bump)]
    pub treasury: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.config_bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [TREASURY_SEED], bump = config.treasury_bump)]
    pub treasury: SystemAccount<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.config_bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(amount: u64, nonce: u64)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, seeds = [TREASURY_SEED], bump = config.treasury_bump)]
    pub treasury: SystemAccount<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.config_bump)]
    pub config: Account<'info, Config>,
    #[account(init_if_needed, payer = player, space = 8 + NonceState::SIZE,
              seeds = [NONCE_SEED, player.key().as_ref()], bump)]
    pub nonce_state: Account<'info, NonceState>,
    /// CHECK: validated by address; introspected for the oracle signature.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instructions_sysvar: AccountInfo<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
pub struct Config {
    pub admin: Pubkey,
    pub oracle: Pubkey,
    pub treasury_bump: u8,
    pub config_bump: u8,
    pub paused: bool,
}
impl Config { pub const SIZE: usize = 32 + 32 + 1 + 1 + 1; }

#[account]
pub struct NonceState { pub last_nonce: u64 }
impl NonceState { pub const SIZE: usize = 8; }

#[event]
pub struct DepositEvent { pub player: Pubkey, pub amount: u64 }
#[event]
pub struct WithdrawEvent { pub player: Pubkey, pub amount: u64, pub nonce: u64 }

#[error_code]
pub enum AquariumError {
    #[msg("Invalid amount")] InvalidAmount,
    #[msg("Withdrawals are paused")] Paused,
    #[msg("Stale or reused nonce")] StaleNonce,
    #[msg("Missing oracle signature instruction")] MissingSig,
    #[msg("Malformed ed25519 instruction")] BadSig,
    #[msg("Signature is not from the configured oracle")] WrongOracle,
    #[msg("Signed message does not match")] MessageMismatch,
    #[msg("Insufficient treasury balance")] InsufficientTreasury,
}
