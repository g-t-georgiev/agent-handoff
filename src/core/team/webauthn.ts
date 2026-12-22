// Passkeys (WebAuthn) for people on a team (docs/TEAM_ORCHESTRATION.md, section 9.5),
// checked with node:crypto alone: no attestation (who made the authenticator does
// not matter here), only that the key signs what the hub asked, for this site.
//
// Registration keeps the credential's public key; sign-in checks a signature over
// the authenticator data and the hash of the client data. The client data must
// carry the challenge the hub issued and the hub's own origin; the authenticator
// data must name the hub's site (rpId) and show the person was present.

import { createHash, createPublicKey, randomBytes, verify, type webcrypto } from 'node:crypto';

type JsonWebKey = webcrypto.JsonWebKey;

export class PasskeyError extends Error {
  override name = 'PasskeyError';
}

/** COSE algorithms accepted: ES256, EdDSA, RS256. */
export const PASSKEY_ALGS = [-7, -8, -257] as const;

export const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const fromB64url = (text: unknown, what: string): Buffer => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length > 20_000) {
    throw new PasskeyError(`${what}: not base64url.`);
  }
  return Buffer.from(text, 'base64url');
};

/** A new challenge: 32 random bytes, base64url. */
export const newChallenge = () => b64url(randomBytes(32));

// ---- CBOR, the subset WebAuthn uses ----

/** Decodes one CBOR item at `at`; returns it and where it ends. Maps become Map. */
export function decodeCbor(data: Uint8Array, at = 0, depth = 0): { value: unknown; end: number } {
  if (depth > 16) throw new PasskeyError('CBOR nested too deeply.');
  const need = (n: number) => {
    if (at + n > data.length) throw new PasskeyError('CBOR ends early.');
  };
  need(1);
  const first = data[at++]!;
  const major = first >> 5;
  const info = first & 31;
  let length: number;
  if (info < 24) length = info;
  else if (info === 24) {
    need(1);
    length = data[at]!;
    at += 1;
  } else if (info === 25) {
    need(2);
    length = (data[at]! << 8) | data[at + 1]!;
    at += 2;
  } else if (info === 26) {
    need(4);
    length = ((data[at]! << 24) >>> 0) + (data[at + 1]! << 16) + (data[at + 2]! << 8) + data[at + 3]!;
    at += 4;
  } else if (info === 27) {
    need(8);
    const high = ((data[at]! << 24) >>> 0) + (data[at + 1]! << 16) + (data[at + 2]! << 8) + data[at + 3]!;
    if (high > 0x1fffff) throw new PasskeyError('CBOR number too large.');
    length =
      high * 2 ** 32 + ((data[at + 4]! << 24) >>> 0) + (data[at + 5]! << 16) + (data[at + 6]! << 8) + data[at + 7]!;
    at += 8;
  } else throw new PasskeyError('CBOR item of unknown length.');

  switch (major) {
    case 0:
      return { value: length, end: at };
    case 1:
      return { value: -1 - length, end: at };
    case 2:
      need(length);
      return { value: data.subarray(at, at + length), end: at + length };
    case 3:
      need(length);
      return { value: Buffer.from(data.subarray(at, at + length)).toString('utf8'), end: at + length };
    case 4: {
      if (length > 1000) throw new PasskeyError('CBOR array too long.');
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(data, at, depth + 1);
        out.push(item.value);
        at = item.end;
      }
      return { value: out, end: at };
    }
    case 5: {
      if (length > 1000) throw new PasskeyError('CBOR map too long.');
      const out = new Map<unknown, unknown>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(data, at, depth + 1);
        const value = decodeCbor(data, key.end, depth + 1);
        out.set(key.value, value.value);
        at = value.end;
      }
      return { value: out, end: at };
    }
    case 6:
      return decodeCbor(data, at, depth + 1);
    default:
      if (info === 20) return { value: false, end: at };
      if (info === 21) return { value: true, end: at };
      if (info === 22 || info === 23) return { value: null, end: at };
      throw new PasskeyError('CBOR value not supported.');
  }
}

// ---- keys ----

/** A COSE public key as a JWK, with its algorithm. */
export function coseToJwk(cose: unknown): { jwk: JsonWebKey; alg: number } {
  if (!(cose instanceof Map)) throw new PasskeyError('The public key is not a COSE key.');
  const bytes = (label: number) => {
    const v = cose.get(label);
    if (!(v instanceof Uint8Array)) throw new PasskeyError('The public key is incomplete.');
    return b64url(v);
  };
  const kty = cose.get(1);
  const alg = cose.get(3);
  let jwk: JsonWebKey;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) jwk = { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) };
  else if (kty === 1 && alg === -8 && cose.get(-1) === 6) jwk = { kty: 'OKP', crv: 'Ed25519', x: bytes(-2) };
  else if (kty === 3 && alg === -257) jwk = { kty: 'RSA', n: bytes(-1), e: bytes(-2) };
  else throw new PasskeyError('This passkey uses an algorithm the hub does not accept (ES256, EdDSA or RS256).');
  try {
    createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new PasskeyError('The public key is not valid.');
  }
  return { jwk, alg };
}

interface AuthData {
  rpIdHash: Buffer;
  flags: number;
  counter: number;
  credentialId?: Buffer;
  publicKey?: unknown;
}

function parseAuthData(data: Uint8Array): AuthData {
  if (data.length < 37) throw new PasskeyError('Authenticator data too short.');
  const buf = Buffer.from(data);
  const out: AuthData = { rpIdHash: buf.subarray(0, 32), flags: buf[32]!, counter: buf.readUInt32BE(33) };
  if (out.flags & 0x40) {
    if (buf.length < 55) throw new PasskeyError('Authenticator data too short.');
    const idLength = buf.readUInt16BE(53);
    if (idLength > 1023 || 55 + idLength > buf.length) throw new PasskeyError('Credential id of a wrong length.');
    out.credentialId = buf.subarray(55, 55 + idLength);
    out.publicKey = decodeCbor(buf, 55 + idLength).value;
  }
  return out;
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

interface Expected {
  challenge: string;
  origin: string;
  rpId: string;
}

function checkClientData(raw: Buffer, type: string, expected: Expected) {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    data = JSON.parse(raw.toString('utf8')) as typeof data;
  } catch {
    throw new PasskeyError('Client data is not JSON.');
  }
  if (data.type !== type) throw new PasskeyError(`Expected a ${type} response.`);
  if (data.challenge !== expected.challenge) throw new PasskeyError('The challenge does not match; start again.');
  if (data.origin !== expected.origin)
    throw new PasskeyError(`The passkey answered for ${String(data.origin)}, not this hub.`);
  if (data.crossOrigin === true) throw new PasskeyError('Passkeys from an embedded page are refused.');
}

function checkAuthData(auth: AuthData, rpId: string) {
  if (!auth.rpIdHash.equals(sha256(rpId))) throw new PasskeyError('The passkey is for another site.');
  if (!(auth.flags & 0x01)) throw new PasskeyError('The person was not present (no touch or unlock).');
}

export interface RegistrationResponse {
  id: string;
  clientDataJSON: string;
  attestationObject: string;
}

export interface StoredPasskey {
  /** Credential id, base64url. */
  id: string;
  publicKey: JsonWebKey;
  alg: number;
  counter: number;
}

/** Checks a new passkey (navigator.credentials.create) and returns what to keep. */
export function verifyRegistration(response: RegistrationResponse, expected: Expected): StoredPasskey {
  checkClientData(fromB64url(response.clientDataJSON, 'clientDataJSON'), 'webauthn.create', expected);
  const attestation = decodeCbor(fromB64url(response.attestationObject, 'attestationObject')).value;
  const authData = attestation instanceof Map ? attestation.get('authData') : undefined;
  if (!(authData instanceof Uint8Array)) throw new PasskeyError('No authenticator data.');
  const auth = parseAuthData(authData);
  checkAuthData(auth, expected.rpId);
  if (!auth.credentialId || auth.publicKey === undefined) throw new PasskeyError('No credential in the response.');
  const id = b64url(auth.credentialId);
  if (id !== response.id) throw new PasskeyError('The credential id does not match.');
  const { jwk, alg } = coseToJwk(auth.publicKey);
  return { id, publicKey: jwk, alg, counter: auth.counter };
}

export interface AssertionResponse {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle?: string | null;
}

/** Checks a sign-in (navigator.credentials.get) against a kept passkey; returns its new counter. */
export function verifyAssertion(response: AssertionResponse, expected: Expected, passkey: StoredPasskey): number {
  const clientData = fromB64url(response.clientDataJSON, 'clientDataJSON');
  checkClientData(clientData, 'webauthn.get', expected);
  const authData = fromB64url(response.authenticatorData, 'authenticatorData');
  const auth = parseAuthData(authData);
  checkAuthData(auth, expected.rpId);
  const signed = Buffer.concat([authData, sha256(clientData)]);
  const signature = fromB64url(response.signature, 'signature');
  const key = createPublicKey({ key: passkey.publicKey, format: 'jwk' });
  const ok =
    passkey.alg === -8
      ? verify(null, signed, key, signature)
      : passkey.alg === -7
        ? verify('sha256', signed, { key, dsaEncoding: 'der' }, signature)
        : verify('sha256', signed, key, signature);
  if (!ok) throw new PasskeyError('The signature does not match this passkey.');
  if ((auth.counter > 0 || passkey.counter > 0) && auth.counter <= passkey.counter) {
    throw new PasskeyError('This passkey may have been copied (its counter went back); sign-in refused.');
  }
  return auth.counter;
}
