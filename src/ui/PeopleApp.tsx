// The team app a person on a team opens at the hub's address (/team/). They accept an
// invite by making a passkey, sign in with it, and then see their teams' rooms: board,
// chat and comments. Setup stays in the operator's own app.

import { useEffect, useState } from 'react';
import { people, type PublicKeyOptionsJson } from './api.ts';
import { setPerson, type PersonInfo } from './mode.ts';
import { TeamRoom } from './TeamRoom.tsx';

const toBytes = (text: string) => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64 + '==='.slice((b64.length + 3) % 4)), (c) => c.charCodeAt(0));
};
const toText = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const passkeysWork = () => typeof PublicKeyCredential !== 'undefined' && Boolean(navigator.credentials);

/** Makes a passkey for an invite (navigator.credentials.create). */
async function makePasskey(token: string) {
  const o = await people.registerOptions(token);
  const user = o.user as { id: string; name: string; displayName: string };
  const created = (await navigator.credentials.create({
    publicKey: {
      challenge: toBytes(o.challenge),
      rp: o.rp as PublicKeyCredentialRpEntity,
      user: { ...user, id: toBytes(user.id) },
      pubKeyCredParams: o.pubKeyCredParams as PublicKeyCredentialParameters[],
      authenticatorSelection: o.authenticatorSelection as AuthenticatorSelectionCriteria,
      attestation: 'none',
      timeout: o.timeout as number,
      excludeCredentials: (o.excludeCredentials as Array<{ id: string }>).map((c) => ({
        type: 'public-key' as const,
        id: toBytes(c.id),
      })),
    },
  })) as PublicKeyCredential | null;
  if (!created) throw new Error('No passkey was made.');
  const response = created.response as AuthenticatorAttestationResponse;
  return people.register(token, {
    id: created.id,
    clientDataJSON: toText(response.clientDataJSON),
    attestationObject: toText(response.attestationObject),
    user: user.id,
  });
}

/** Signs in with a passkey of this hub (navigator.credentials.get). */
async function usePasskey() {
  const o: PublicKeyOptionsJson = await people.signInOptions();
  const got = (await navigator.credentials.get({
    publicKey: {
      challenge: toBytes(o.challenge),
      rpId: o.rpId as string,
      userVerification: 'preferred',
      timeout: o.timeout as number,
    },
  })) as PublicKeyCredential | null;
  if (!got) throw new Error('No passkey was chosen.');
  const response = got.response as AuthenticatorAssertionResponse;
  return people.signIn({
    id: got.id,
    clientDataJSON: toText(response.clientDataJSON),
    authenticatorData: toText(response.authenticatorData),
    signature: toText(response.signature),
    userHandle: response.userHandle ? toText(response.userHandle) : null,
  });
}

function SignIn({ onIn }: { onIn: () => void }) {
  // The invite token rides after #, so it never reaches a server log; take it off the address bar.
  const [token] = useState(() => /[#&]invite=([\w-]+)/.exec(location.hash)?.[1]);
  const [invite, setInvite] = useState<{ project: string; member: string; identity: string }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token) return;
    history.replaceState(null, '', location.pathname);
    people.invite(token).then(setInvite, (e: Error) => setError(e.message));
  }, [token]);
  const run = (step: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    step().then(onIn, (e: Error) => {
      setBusy(false);
      setError(e.name === 'NotAllowedError' ? 'The passkey prompt was closed or timed out. Try again.' : e.message);
    });
  };
  return (
    <main className="people-sign-in">
      <h2>agent-handoff team</h2>
      {!passkeysWork() ? (
        <p className="error">This browser cannot use passkeys. Open the link in a current browser.</p>
      ) : null}
      {invite ? (
        <>
          <p>
            You are invited to <strong>{invite.project}</strong> as <strong>{invite.member}</strong>.
          </p>
          <p className="meta">
            Make a passkey for this hub: your device keeps it (fingerprint, face or PIN) and the hub keeps only its
            public key. You sign in with it from then on. The invite works once.
          </p>
          <button type="button" className="primary" disabled={busy} onClick={() => run(() => makePasskey(token!))}>
            {busy ? 'Waiting for your passkey…' : 'Make a passkey and join'}
          </button>
        </>
      ) : (
        <>
          <p className="meta">Sign in with the passkey you made when you joined.</p>
          <button type="button" className="primary" disabled={busy} onClick={() => run(usePasskey)}>
            {busy ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
          </button>
          <p className="meta">New here? Open the invite link the operator sent you.</p>
        </>
      )}
      {error ? <p className="error">{error}</p> : null}
    </main>
  );
}

export function PeopleApp() {
  const [me, setMe] = useState<PersonInfo | null>();
  const [channel, setChannel] = useState<string>();
  // A brief notice links to a task: #task=<channel>/<id>.
  const [linked] = useState(() => {
    const m = /[#&]task=([^/&]+)\/(\d+)/.exec(location.hash);
    return m ? { channel: decodeURIComponent(m[1]!), id: Number(m[2]) } : undefined;
  });
  const [error, setError] = useState<string>();
  const load = () =>
    people.me().then(
      (info) => {
        setPerson(info);
        setMe(info);
        setChannel((c) =>
          c && info.channels.includes(c)
            ? c
            : linked && info.channels.includes(linked.channel)
              ? linked.channel
              : info.channels[0],
        );
      },
      (e: Error) => {
        setPerson(undefined);
        setMe(null);
        if (!/Sign in/.test(e.message)) setError(e.message);
      },
    );
  useEffect(() => void load(), []);

  if (me === undefined) return <p className="meta">Loading…</p>;
  if (!me) {
    return (
      <>
        {error ? <p className="error">{error}</p> : null}
        <SignIn onIn={() => void load()} />
      </>
    );
  }
  return (
    <div className="people-app">
      <header className="people-head">
        <strong>agent-handoff team</strong>
        <nav>
          {me.channels.map((c) => (
            <button
              key={c}
              type="button"
              className={c === channel ? 'selected' : undefined}
              onClick={() => setChannel(c)}
            >
              {c}
            </button>
          ))}
        </nav>
        <span className="meta right">
          {me.identity} ({me.teams.map((t) => `${t.member} in ${t.project}`).join(', ')}) ·{' '}
          <button
            type="button"
            className="link"
            onClick={() =>
              void people.signOut().then(() => {
                setPerson(undefined);
                setMe(null);
              })
            }
          >
            Sign out
          </button>
        </span>
      </header>
      {channel ? (
        <TeamRoom
          key={channel}
          channel={channel}
          {...(linked && linked.channel === channel ? { openTask: linked.id } : {})}
        />
      ) : (
        <p className="meta">You are in no room yet.</p>
      )}
    </div>
  );
}
