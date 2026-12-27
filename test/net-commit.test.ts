import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  dealCommit,
  deriveDealSeed,
  isNonceHex,
  randomNonceHex,
  sha256Hex,
  verifyCommit,
} from '../src/net/commit';

const nodeHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('SHA-256 and deal sealing', () => {
  it('matches standard SHA-256 vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('揭棋 · JieQi')).toBe(nodeHash('揭棋 · JieQi'));
  });

  it('handles multi-block inputs', () => {
    for (const length of [55, 56, 63, 64, 65, 1000]) {
      const text = 'a'.repeat(length);
      expect(sha256Hex(text)).toBe(nodeHash(text));
    }
  });

  it('commit binds only the host nonce; seed binds both nonces', () => {
    const h = randomNonceHex();
    const g = randomNonceHex();
    expect(isNonceHex(h)).toBe(true);
    expect(isNonceHex(g)).toBe(true);
    const commit = dealCommit(h);
    expect(commit).toBe(nodeHash(`jieqi-commit-v1|${h}`));
    expect(verifyCommit(h, commit)).toBe(true);
    expect(verifyCommit(h, commit.toUpperCase())).toBe(true);
    expect(verifyCommit(randomNonceHex(), commit)).toBe(false);

    const s1 = deriveDealSeed(h, g);
    const s2 = deriveDealSeed(g, h);
    const s3 = deriveDealSeed(h, randomNonceHex());
    expect(Number.isInteger(s1) && s1 >= 0 && s1 <= 0xffffffff).toBe(true);
    expect(s1).not.toBe(s2);
    expect(s1).not.toBe(s3);
    expect(deriveDealSeed(h.toUpperCase(), g)).toBe(s1);
  });

  it('rejects malformed nonces', () => {
    expect(isNonceHex('abc')).toBe(false);
    expect(isNonceHex('z'.repeat(32))).toBe(false);
    expect(isNonceHex(null)).toBe(false);
  });
});
