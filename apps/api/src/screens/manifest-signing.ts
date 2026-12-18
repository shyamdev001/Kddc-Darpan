import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

/**
 * SEC1 + SEC2: every manifest is signed, and TVs built with our public key play only manifests that
 * check out. The manifest carries every file's sha256, so whoever can change it chooses what plays:
 * a rogue server a TV was pointed at, broken TLS, or later the storage provider. They cannot sign.
 *
 * ECDSA P-256 with SHA-256 (DER signature), not Ed25519: Android checks it with its own
 * java.security from version 6 on, with no extra library on the TV. The signature covers the exact
 * UTF-8 bytes of the response body and travels in a header, so older apps that ignore it still work.
 *
 * The private key is MANIFEST_SIGNING_KEY (PKCS8 PEM, or the PEM in base64); make a pair with
 * `npm run keys:manifest -w @darpan/api`. The public key goes into the APK (GitHub variable
 * DARPAN_MANIFEST_KEYS, with a second, offline backup key after a comma).
 */
export const SIGNATURE_HEADER = 'X-Darpan-Signature';
export const KEY_ID_HEADER = 'X-Darpan-Key-Id';

interface Signer {
  key: KeyObject;
  keyId: string;
  publicKey: string; // base64 SPKI DER, as the TV holds it
}

let cached: { raw: string; signer: Signer | null } | null = null;

/** The key from the environment, or null when none is set. Throws when one is set but unusable. */
export function manifestSigner(env: Record<string, string | undefined> = process.env): Signer | null {
  const raw = (env.MANIFEST_SIGNING_KEY ?? '').trim();
  if (cached && cached.raw === raw) return cached.signer;
  const signer = raw ? loadSigner(raw) : null;
  cached = { raw, signer };
  return signer;
}

export function loadSigner(raw: string): Signer {
  const pem = raw.includes('BEGIN') ? raw.replace(/\\n/g, '\n') : Buffer.from(raw, 'base64').toString('utf8');
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('MANIFEST_SIGNING_KEY is not a private key in PEM form. Make one with: npm run keys:manifest -w @darpan/api');
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('MANIFEST_SIGNING_KEY must be an EC P-256 key (npm run keys:manifest -w @darpan/api makes one).');
  }
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  return { key, keyId: keyId(spki), publicKey: spki.toString('base64') };
}

/** First 16 hex characters of the public key's SHA-256: names the key without giving anything away. */
export function keyId(spkiDer: Buffer): string {
  return createHash('sha256').update(spkiDer).digest('hex').slice(0, 16);
}

/** Base64 DER signature over the body's UTF-8 bytes. */
export function signBody(body: string, signer: Signer): string {
  return sign('sha256', Buffer.from(body, 'utf8'), signer.key).toString('base64');
}
