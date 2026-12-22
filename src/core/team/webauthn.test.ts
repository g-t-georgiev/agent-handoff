import { describe, expect, it } from 'vite-plus/test';
import { cbor, FakePasskey, type FakeAlg } from '../../../tests/fake-passkey.ts';
import { decodeCbor, newChallenge, verifyAssertion, verifyRegistration } from './webauthn.ts';

const site = { origin: 'https://hub.example.ts.net', rpId: 'hub.example.ts.net' };

describe('passkeys', () => {
  it('decodes the CBOR WebAuthn uses', () => {
    const value = new Map<unknown, unknown>([
      ['a', [1, -2, 300, 70000]],
      [3, Buffer.from([1, 2, 3])],
    ]);
    const decoded = decodeCbor(cbor(value)).value as Map<unknown, unknown>;
    expect(decoded.get('a')).toEqual([1, -2, 300, 70000]);
    expect([...(decoded.get(3) as Uint8Array)]).toEqual([1, 2, 3]);
    expect(() => decodeCbor(Buffer.from([0x5a, 0xff]))).toThrow(/ends early/);
  });

  for (const alg of ['ES256', 'EdDSA', 'RS256'] as FakeAlg[]) {
    it(`registers a ${alg} passkey and signs in with it`, () => {
      const key = new FakePasskey(site.rpId, site.origin, alg);
      const challenge = newChallenge();
      const stored = verifyRegistration(key.create(challenge), { challenge, ...site });
      expect(stored.id).toBe(key.credentialId.toString('base64url'));
      const again = newChallenge();
      const counter = verifyAssertion(key.get(again), { challenge: again, ...site }, stored);
      expect(counter).toBe(1);
    });
  }

  it('refuses another origin, challenge or site, an absent person, a bad signature and a counter going back', () => {
    const key = new FakePasskey(site.rpId, site.origin);
    const challenge = newChallenge();
    expect(() => verifyRegistration(key.create(challenge), { challenge: newChallenge(), ...site })).toThrow(
      /challenge/,
    );
    expect(() =>
      verifyRegistration(key.create(challenge, { origin: 'https://evil.example' }), { challenge, ...site }),
    ).toThrow(/evil.example, not this hub/);
    expect(() => verifyRegistration(key.create(challenge, { rpId: 'evil.example' }), { challenge, ...site })).toThrow(
      /another site/,
    );
    const stored = verifyRegistration(key.create(challenge), { challenge, ...site });

    const c = newChallenge();
    expect(() => verifyAssertion(key.get(c, { flags: 0x04 }), { challenge: c, ...site }, stored)).toThrow(
      /not present/,
    );
    const other = new FakePasskey(site.rpId, site.origin);
    const forged = { ...other.get(c), id: stored.id };
    expect(() => verifyAssertion(forged, { challenge: c, ...site }, stored)).toThrow(/signature does not match/);
    stored.counter = verifyAssertion(key.get(c), { challenge: c, ...site }, stored);
    expect(() => verifyAssertion(key.get(c, { counter: 1 }), { challenge: c, ...site }, stored)).toThrow(/copied/);
  });
});
