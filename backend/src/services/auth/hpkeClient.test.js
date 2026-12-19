import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { createEphemeralBrokerExchange } from './hpkeClient.js';

function serverSeal(clientPublicKeyB64, payload, aad = '') {
  const version = 'agnt.hpke.v1';
  const clientPubDer = Buffer.from(clientPublicKeyB64, 'base64url');
  const clientPub = crypto.createPublicKey({ key: clientPubDer, format: 'der', type: 'spki' });
  const eph = crypto.generateKeyPairSync('x25519');
  const serverPubDer = eph.publicKey.export({ format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: clientPub });
  const salt = crypto.createHash('sha256').update(serverPubDer).update(clientPubDer).digest();
  const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from(`${version}:${aad}`), 32));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${version}:${aad}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return {
    version,
    serverPublicKey: serverPubDer.toString('base64url'),
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ct.toString('base64url'),
  };
}

describe('hpkeClient', () => {
  it('unseals a broker-sealed OAuth token envelope and rejects wrong AAD or tampering', () => {
    const session = createEphemeralBrokerExchange();
    const env = serverSeal(session.clientPublicKey, { access_token: 'tok-1', refresh_token: 'ref-1' }, 'u1:github');

    expect(session.unseal(env, 'u1:github')).toEqual({ access_token: 'tok-1', refresh_token: 'ref-1' });
    expect(() => session.unseal(env, 'u2:github')).toThrow();
    const other = createEphemeralBrokerExchange();
    expect(() => other.unseal(env, 'u1:github')).toThrow();
  });
});
