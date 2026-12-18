// Makes a manifest signing key pair (SEC1): npm run keys:manifest -w @darpan/api
// Prints only; writes nothing. The private key goes into the server's .env, the public key into the
// GitHub variable DARPAN_MANIFEST_KEYS (so it is built into the APK). Run it twice for a backup
// key: keep that private key offline, and put both public keys in the variable, comma-separated.
import { createHash, generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const spki = publicKey.export({ type: 'spki', format: 'der' });

console.log('Private key: put this line in the server .env (never commit it, never share it):\n');
console.log(`MANIFEST_SIGNING_KEY=${Buffer.from(pem).toString('base64')}\n`);
console.log('Public key: GitHub > Settings > Secrets and variables > Actions > Variables > DARPAN_MANIFEST_KEYS:\n');
console.log(spki.toString('base64'));
console.log(`\nKey id: ${createHash('sha256').update(spki).digest('hex').slice(0, 16)}`);
