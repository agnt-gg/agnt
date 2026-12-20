import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { isSignatureMismatch } from './authMode.js';

const NOW = 1_800_000_000;

function makeToken(payload, secret = 'other-key') {
  return jwt.sign(payload, secret);
}

describe('isSignatureMismatch', () => {
  it('returns true for invalid signature on a non-expired token', () => {
    const token = makeToken({ id: 'u1', exp: NOW + 60 });
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, token, NOW)).toBe(true);
  });

  it('returns true for invalid algorithm on a non-expired token', () => {
    const token = makeToken({ id: 'u1', exp: NOW + 60 });
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid algorithm' }, token, NOW)).toBe(true);
  });

  it('returns true when exp claim is omitted', () => {
    const token = makeToken({ id: 'u1' });
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, token, NOW)).toBe(true);
  });

  it('returns false when the token is already expired', () => {
    const token = makeToken({ id: 'u1', exp: NOW - 1 });
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, token, NOW)).toBe(false);
    const atBoundary = makeToken({ id: 'u1', exp: NOW });
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, atBoundary, NOW)).toBe(false);
  });

  it('returns false for other error types or malformed tokens', () => {
    const token = makeToken({ id: 'u1', exp: NOW + 60 });
    expect(isSignatureMismatch({ name: 'TokenExpiredError', message: 'jwt expired' }, token, NOW)).toBe(false);
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'jwt malformed' }, token, NOW)).toBe(false);
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, 'not-a-jwt', NOW)).toBe(false);
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, 'a.notjson.c', NOW)).toBe(false);
    const badExp = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ id: 'u1', exp: 'later' })).toString('base64url'), 'sig'].join('.');
    expect(isSignatureMismatch({ name: 'JsonWebTokenError', message: 'invalid signature' }, badExp, NOW)).toBe(false);
  });
});
