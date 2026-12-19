import crypto from 'node:crypto';

const VERSION = 'agnt.hpke.v1';

/** Creates an ephemeral X25519 exchange session for stateless broker token unsealing. */
export function createEphemeralBrokerExchange() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const clientPublicKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const clientPubDer = Buffer.from(clientPublicKey, 'base64url');

  return {
    clientPublicKey,
    unseal(envelope, aad = '') {
      if (!envelope || envelope.version !== VERSION) {
        throw new Error('Unsupported broker envelope version');
      }
      const serverPubDer = Buffer.from(envelope.serverPublicKey, 'base64url');
      const serverPub = crypto.createPublicKey({ key: serverPubDer, format: 'der', type: 'spki' });
      const shared = crypto.diffieHellman({ privateKey, publicKey: serverPub });
      const salt = crypto.createHash('sha256').update(serverPubDer).update(clientPubDer).digest();
      const key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from(`${VERSION}:${aad}`), 32));
      shared.fill(0);

      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
      decipher.setAAD(Buffer.from(`${VERSION}:${aad}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64url')), decipher.final()]);
      key.fill(0);
      return JSON.parse(plain.toString('utf8'));
    },
  };
}
