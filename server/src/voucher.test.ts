import { describe, it, expect } from 'vitest';
import nacl from 'tweetnacl';
import { PublicKey } from '@solana/web3.js';
import { buildWithdrawMessage, signVoucher, issueVoucher, clearVoucher } from './voucher';

const PLAYER = '5jFtNVxbDaVVxuTAN6AX2JyuJSAws93r72Zyj5coqpuB';

describe('withdrawal voucher message', () => {
  it('has the exact prefix||player(32)||amount_le(8)||nonce_le(8) layout', () => {
    const msg = buildWithdrawMessage(PLAYER, 400_000_000n, 1700000000000n);
    expect(msg.length).toBe('AQUARIUM_WITHDRAW_V1'.length + 32 + 8 + 8);
    expect(msg.subarray(0, 20).toString()).toBe('AQUARIUM_WITHDRAW_V1');
    expect(msg.subarray(20, 52).equals(new PublicKey(PLAYER).toBuffer())).toBe(true);
    expect(msg.readBigUInt64LE(52)).toBe(400_000_000n);
    expect(msg.readBigUInt64LE(60)).toBe(1700000000000n);
  });

  it('produces a signature the oracle pubkey verifies (what the program checks)', () => {
    const kp = nacl.sign.keyPair();
    const v = signVoucher(kp.secretKey, PLAYER, 250_000_000n, 42n);
    const message = new Uint8Array(Buffer.from(v.messageB64, 'base64'));
    const signature = new Uint8Array(Buffer.from(v.signatureB64, 'base64'));
    expect(nacl.sign.detached.verify(message, signature, kp.publicKey)).toBe(true);
    // a different key must NOT verify
    const other = nacl.sign.keyPair();
    expect(nacl.sign.detached.verify(message, signature, other.publicKey)).toBe(false);
  });
});

describe('one-outstanding-voucher-per-wallet', () => {
  it('returns the same voucher until cleared, then a fresh one', () => {
    const kp = nacl.sign.keyPair();
    clearVoucher(PLAYER);
    const a = issueVoucher(kp.secretKey, PLAYER, 100_000_000n)!;
    const b = issueVoucher(kp.secretKey, PLAYER, 100_000_000n)!;
    expect(b.nonce).toBe(a.nonce);             // idempotent — no second spendable voucher
    clearVoucher(PLAYER);
    const c = issueVoucher(kp.secretKey, PLAYER, 100_000_000n)!;
    expect(BigInt(c.nonce)).toBeGreaterThan(BigInt(a.nonce)); // strictly increasing
  });

  it('returns null when there is nothing to withdraw', () => {
    const kp = nacl.sign.keyPair();
    expect(issueVoucher(kp.secretKey, PLAYER, 0n)).toBeNull();
  });
});
