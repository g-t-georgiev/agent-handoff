// A software authenticator for tests: makes passkeys and signs in with them the way a
// browser's navigator.credentials does, so the hub's checks run on real signatures.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** Encodes the CBOR subset WebAuthn uses. */
export function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) {
    return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  }
  throw new Error('cbor: unsupported value');
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64url');

export type FakeAlg = 'ES256' | 'EdDSA' | 'RS256';

export class FakePasskey {
  readonly credentialId = randomBytes(16);
  readonly privateKey: KeyObject;
  private readonly cose: Map<number, unknown>;
  counter = 0;

  constructor(
    readonly rpId: string,
    readonly origin: string,
    alg: FakeAlg = 'ES256',
  ) {
    if (alg === 'ES256') {
      const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      this.privateKey = pair.privateKey;
      const jwk = pair.publicKey.export({ format: 'jwk' });
      this.cose = new Map<number, unknown>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]);
    } else if (alg === 'EdDSA') {
      const pair = generateKeyPairSync('ed25519');
      this.privateKey = pair.privateKey;
      const jwk = pair.publicKey.export({ format: 'jwk' });
      this.cose = new Map<number, unknown>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, Buffer.from(jwk.x!, 'base64url')],
      ]);
    } else {
      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      this.privateKey = pair.privateKey;
      const jwk = pair.publicKey.export({ format: 'jwk' });
      this.cose = new Map<number, unknown>([
        [1, 3],
        [3, -257],
        [-1, Buffer.from(jwk.n!, 'base64url')],
        [-2, Buffer.from(jwk.e!, 'base64url')],
      ]);
    }
    this.alg = alg;
  }

  private readonly alg: FakeAlg;

  private authData(attested: boolean, options: { rpId?: string; flags?: number; counter?: number } = {}) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(options.counter ?? this.counter);
    const parts: Uint8Array[] = [
      sha256(options.rpId ?? this.rpId),
      Buffer.from([options.flags ?? (attested ? 0x45 : 0x05)]),
      counter,
    ];
    if (attested) {
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), idLength, this.credentialId, cbor(this.cose));
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, origin = this.origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** What navigator.credentials.create returns, as the page sends it. */
  create(challenge: string, options: { origin?: string; rpId?: string } = {}) {
    return {
      id: b64(this.credentialId),
      clientDataJSON: b64(this.clientData('webauthn.create', challenge, options.origin)),
      attestationObject: b64(
        cbor(
          new Map<string, unknown>([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', this.authData(true, options.rpId ? { rpId: options.rpId } : {})],
          ]),
        ),
      ),
    };
  }

  /** What navigator.credentials.get returns, as the page sends it. Counts up unless told a counter. */
  get(challenge: string, options: { origin?: string; rpId?: string; counter?: number; flags?: number } = {}) {
    if (options.counter === undefined) this.counter++;
    const authData = this.authData(false, options);
    const clientData = this.clientData('webauthn.get', challenge, options.origin);
    const signed = Buffer.concat([authData, sha256(clientData)]);
    const signature =
      this.alg === 'EdDSA'
        ? sign(null, signed, this.privateKey)
        : this.alg === 'ES256'
          ? sign('sha256', signed, { key: this.privateKey, dsaEncoding: 'der' })
          : sign('sha256', signed, this.privateKey);
    return {
      id: b64(this.credentialId),
      clientDataJSON: b64(clientData),
      authenticatorData: b64(authData),
      signature: b64(signature),
      userHandle: null,
    };
  }
}
