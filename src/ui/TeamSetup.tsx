import { useCallback, useEffect, useState } from 'react';
import { useExchangeEvents, usePolling } from './events.ts';
import {
  decideSignIn,
  getIdentities,
  getRunnerPreview,
  getSignIns,
  getTunnels,
  runIdentity,
  type IdentityView,
  type PendingView,
} from './api.ts';

type Tunnels = Awaited<ReturnType<typeof getTunnels>>;
type Runner = Awaited<ReturnType<typeof getRunnerPreview>>;

const AGENTS = ['claude', 'codex', 'gemini'] as const;
const platformKey = (): 'windows' | 'macos' | 'linux' => {
  const p = navigator.platform.toLowerCase();
  return p.startsWith('win') ? 'windows' : p.startsWith('mac') ? 'macos' : 'linux';
};

/** A button that asks once more before it acts. */
function ConfirmButton(props: {
  label: string;
  confirm: string;
  explain: string;
  danger?: boolean;
  disabled?: boolean;
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button
        type="button"
        className={props.danger ? 'danger' : undefined}
        disabled={props.disabled}
        onClick={() => setAsking(true)}
      >
        {props.label}
      </button>
    );
  }
  return (
    <span className="confirm">
      <span className="meta">{props.explain}</span>
      <button
        type="button"
        className={props.danger ? 'danger primary' : 'primary'}
        onClick={() => {
          setAsking(false);
          props.onConfirm();
        }}
      >
        {props.confirm}
      </button>
      <button type="button" onClick={() => setAsking(false)}>
        Cancel
      </button>
    </span>
  );
}

/**
 * Live-link sign-in requests (the same as `agent-handoff mcp pending`), kept current by
 * exchange events, or every 5 seconds while those are not live.
 */
export function useSignIns(): { pending: PendingView[]; reload: () => void; error?: string } {
  const [pending, setPending] = useState<PendingView[]>([]);
  const [error, setError] = useState<string>();
  const reload = useCallback(() => {
    getSignIns().then(
      (r) => {
        setPending(r.pending);
        setError(undefined);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(reload, [reload]);
  const live = useExchangeEvents((event) => {
    if (event.type === 'sign-ins') reload();
  });
  // Expiry times pass without events, so look again now and then even while live.
  usePolling(reload, 5000, live, 30_000);
  return { pending, reload, ...(error ? { error } : {}) };
}

const minutesLeft = (iso: string) => Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));

/** Approve or deny sign-in requests without the terminal code. */
function SignInRequests() {
  const { pending, reload, error } = useSignIns();
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState<string>();
  const decide = (action: 'approve' | 'deny', p: PendingView) => {
    setProblem(undefined);
    decideSignIn(action, p.id).then(
      () => {
        setDone(action === 'approve' ? `Approved ${p.label}: its sign-in page carries on.` : `Denied ${p.label}.`);
        reload();
      },
      (e: Error) => {
        setProblem(e.message);
        reload();
      },
    );
  };
  return (
    <>
      <h3>Sign-in requests</h3>
      <p className="meta">
        When a connector (claude.ai, ChatGPT, the Gemini app) signs in to the live link, its page shows a request label
        and waits. Approve it here, or with <code>agent-handoff mcp approve &lt;label&gt;</code>, instead of typing the
        code from the terminal. Approve only a request you or a teammate just started, whose page shows the same label.
      </p>
      {error || problem ? <p className="error">{problem ?? error}</p> : null}
      {done ? <p className="done">{done}</p> : null}
      {pending.length ? (
        <ul className="sign-ins">
          {pending.map((p) => (
            <li key={p.id}>
              <span className="label">{p.label}</span>
              <span>
                <b>{p.clientName}</b> <span className="meta">returns to {p.redirectHost}</span>
              </span>
              <span className="meta">
                {p.decision
                  ? `${p.decision}, waiting for its page`
                  : `waiting, expires in ${minutesLeft(p.expires)} min`}
                {p.attempts ? ` · ${p.attempts} wrong code(s)` : ''}
              </span>
              {p.decision ? null : (
                <span className="actions">
                  <ConfirmButton
                    label="Approve"
                    confirm={`Approve ${p.label}`}
                    explain={`Only if the sign-in page in front of you or a teammate shows ${p.label}.`}
                    onConfirm={() => decide('approve', p)}
                  />
                  <button type="button" onClick={() => decide('deny', p)}>
                    Deny
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="meta">No sign-in request is waiting.</p>
      )}
    </>
  );
}

/** A new key, shown once with a copy button. */
function KeyOnce({ name, value, onDone }: { name: string; value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="key-once" role="alert">
      <p>
        <strong>Key for {name}.</strong> It is shown this once; agent-handoff keeps only its hash. Give it to the agent
        as the header <code>Authorization: Bearer &lt;key&gt;</code>.
      </p>
      <code className="key">{value}</code>
      <div className="row-actions">
        <button
          type="button"
          onClick={() =>
            navigator.clipboard.writeText(value).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button type="button" className="primary" onClick={onDone}>
          I saved it
        </button>
      </div>
    </div>
  );
}

function RunEditor({ identity, onSave }: { identity: IdentityView; onSave: (input: Record<string, unknown>) => void }) {
  const [agent, setAgent] = useState<string>(identity.run?.agent ?? 'none');
  const [cwd, setCwd] = useState(identity.run?.cwd ?? '');
  const [write, setWrite] = useState(identity.run?.write ?? false);
  const [fromRemote, setFromRemote] = useState(identity.run?.remote ?? false);
  return (
    <div className="run-editor">
      <label>
        Agent{' '}
        <select value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="none">None (the runner does not wake it)</option>
          {AGENTS.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      </label>
      {agent !== 'none' ? (
        <>
          <label>
            Folder it works in{' '}
            <input value={cwd} placeholder="C:\path\to\repo" onChange={(e) => setCwd(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} /> May edit files in
            that folder, for work you post yourself
          </label>
          <label className="check">
            <input type="checkbox" checked={fromRemote} onChange={(e) => setFromRemote(e.target.checked)} /> Also wake
            it for work from remote agents (always read-only; it can still read files there)
          </label>
        </>
      ) : null}
      <div className="row-actions">
        <button
          type="button"
          className="primary"
          disabled={agent !== 'none' && !cwd.trim()}
          onClick={() =>
            onSave({
              run: agent,
              ...(agent !== 'none'
                ? { cwd, ...(write ? { write: true } : {}), ...(fromRemote ? { fromRemote: true } : {}) }
                : {}),
            })
          }
        >
          Save
        </button>
      </div>
    </div>
  );
}

const TRUST_HELP: Record<IdentityView['trust'], string> = {
  remote: 'remote: its live-link work runs read-only, and only for agents that take remote work',
  peer: 'peer: its live-link work wakes agents like yours, with file edits where they may edit',
  owner: 'owner: your own tools; for now the same as peer',
};

/** How far an identity's live-link work is trusted; raising it always asks once more. */
function TrustControl(props: {
  identity: IdentityView;
  busy: boolean;
  act: (input: Record<string, unknown>, done?: string) => void;
}) {
  const { identity: i } = props;
  const [level, setLevel] = useState(i.trust);
  useEffect(() => setLevel(i.trust), [i.trust]);
  const raising = level !== 'remote' && i.trust === 'remote';
  return (
    <span className="trust-control">
      <label className="inline">
        Trust{' '}
        <select
          value={level}
          onChange={(e) => setLevel(e.target.value as IdentityView['trust'])}
          title={TRUST_HELP[level]}
        >
          <option value="remote">remote</option>
          <option value="peer">peer</option>
          <option value="owner">owner</option>
        </select>
      </label>
      {level === i.trust ? null : (
        <ConfirmButton
          label={`Make ${level}`}
          confirm={`Trust ${i.name} as ${level}`}
          danger={raising}
          explain={
            level === 'remote'
              ? 'Its live-link work runs read-only again, at once.'
              : `Work ${i.name} posts over the live link then wakes agents on computers that run them, with file edits where they may edit.${
                  i.clients.length ? ' Whoever is signed in to its connector account directs that work.' : ''
                }`
          }
          disabled={props.busy}
          onConfirm={() =>
            props.act(
              { action: 'trust', name: i.name, trust: level, confirm: true },
              `${i.name} is trusted as ${level}.`,
            )
          }
        />
      )}
    </span>
  );
}

function IdentityRow(props: {
  identity: IdentityView;
  busy: boolean;
  act: (input: Record<string, unknown>, done?: string) => void;
}) {
  const { identity: i } = props;
  const [channels, setChannels] = useState(i.channels.join(', '));
  const [editRun, setEditRun] = useState(false);
  return (
    <li className="identity">
      <div className="identity-head">
        <strong>{i.name}</strong>
        {i.trust === 'remote' ? null : <span className="trust ok">trusted {i.trust}</span>}
        <span className="meta">
          {i.hasKey ? 'has a key' : 'no key'}
          {i.clients.length ? ` · ${i.clients.length} connector(s)` : ''}
          {i.run
            ? ` · runs ${i.run.agent} in ${i.run.cwd}, ${i.run.write ? 'may edit' : 'read-only'}${i.run.remote ? ', also remote work' : ''}`
            : ''}
        </span>
      </div>
      <div className="row-actions wrap">
        <label className="inline">
          Channels <input value={channels} onChange={(e) => setChannels(e.target.value)} placeholder="a, b or *" />
        </label>
        <button
          type="button"
          disabled={props.busy || channels === i.channels.join(', ')}
          onClick={() => props.act({ action: 'channels', name: i.name, channels }, `Channels of ${i.name} saved.`)}
        >
          Save channels
        </button>
        <TrustControl identity={i} busy={props.busy} act={props.act} />
        <button type="button" disabled={props.busy} onClick={() => setEditRun(!editRun)}>
          {editRun ? 'Close runner settings' : 'Runner settings'}
        </button>
        <ConfirmButton
          label={i.hasKey ? 'New key' : 'Make a key'}
          confirm="Make the key"
          explain={i.hasKey ? 'The old key stops working at once.' : 'For agents that send a header.'}
          disabled={props.busy}
          onConfirm={() => props.act({ action: 'key', name: i.name })}
        />
        <ConfirmButton
          label="Remove"
          confirm={`Remove ${i.name}`}
          explain="Its key and connector bindings stop working."
          danger
          disabled={props.busy}
          onConfirm={() => props.act({ action: 'remove', name: i.name }, `Removed ${i.name}.`)}
        />
      </div>
      {editRun ? (
        <RunEditor
          identity={i}
          onSave={(input) => {
            setEditRun(false);
            props.act({ action: 'run', name: i.name, ...input }, `Runner settings of ${i.name} saved.`);
          }}
        />
      ) : null}
    </li>
  );
}

/** Setup for team rooms without the console: identities, what the runner would wake, and tunnels. */
export function TeamSetup({ onChanged }: { onChanged?: () => void }) {
  const [identities, setIdentities] = useState<IdentityView[]>();
  const [unbound, setUnbound] = useState<'all' | 'none'>('all');
  const [runner, setRunner] = useState<Runner>();
  const [tunnels, setTunnels] = useState<Tunnels>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState<{ name: string; value: string }>();
  const [name, setName] = useState('');
  const [channels, setChannels] = useState('');
  const [withKey, setWithKey] = useState(true);

  const load = () => {
    getIdentities().then(
      (r) => {
        setIdentities(r.identities ?? []);
        setUnbound(r.unbound ?? 'all');
      },
      (e: Error) => setError(e.message),
    );
    getRunnerPreview().then(setRunner, (e: Error) => setError(e.message));
    getTunnels().then(setTunnels, (e: Error) => setError(e.message));
  };
  useEffect(load, []);
  // Identities changed elsewhere (the CLI, another tab): show them.
  useExchangeEvents((event) => {
    if (event.type === 'identities') load();
  });

  const act = (input: Record<string, unknown>, done?: string) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    runIdentity(input).then(
      (r) => {
        setBusy(false);
        if (r.key && r.identity) setKey({ name: r.identity.name, value: r.key });
        if (done) setNotice(done);
        load();
        onChanged?.();
      },
      (e: Error) => {
        setBusy(false);
        setError(e.message);
      },
    );
  };

  return (
    <section className="team-setup">
      <h2>Team setup</h2>
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="done">{notice}</p> : null}
      {key ? <KeyOnce name={key.name} value={key.value} onDone={() => setKey(undefined)} /> : null}

      <SignInRequests />

      <h3>Participants (agent identities)</h3>
      <p className="meta">
        An identity names an agent, lists the rooms it may use, and proves who it is: with its own key, or as a
        signed-in connector bound to it. Agents without one show as unverified.
      </p>
      <form
        className="identity-add"
        onSubmit={(e) => {
          e.preventDefault();
          act({ action: 'add', name, channels: channels || '*', ...(withKey ? { key: true } : {}) }, `Added ${name}.`);
          setName('');
          setChannels('');
        }}
      >
        <input required placeholder="Name, e.g. Codex" value={name} onChange={(e) => setName(e.target.value)} />
        <input
          placeholder="Rooms it may use: a, b (empty: all)"
          value={channels}
          onChange={(e) => setChannels(e.target.value)}
        />
        <label className="check">
          <input type="checkbox" checked={withKey} onChange={(e) => setWithKey(e.target.checked)} /> Make a key
        </label>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>
          Add
        </button>
      </form>
      {identities ? (
        identities.length ? (
          <ul className="identities">
            {identities.map((i) => (
              <IdentityRow key={i.name} identity={i} busy={busy} act={act} />
            ))}
          </ul>
        ) : (
          <p className="meta">No identities yet.</p>
        )
      ) : (
        <p>Loading…</p>
      )}
      <div className="row-actions wrap">
        <span>
          Connectors without an identity reach <strong>{unbound === 'none' ? 'no rooms' : 'every room'}</strong>.
        </span>
        <ConfirmButton
          label={unbound === 'none' ? 'Let them in' : 'Shut them out'}
          confirm={unbound === 'none' ? 'Let them reach every room' : 'Shut them out of every room'}
          explain={
            unbound === 'none'
              ? 'Any signed-in connector will reach every room.'
              : 'Only connectors bound to an identity will reach rooms.'
          }
          disabled={busy}
          onConfirm={() =>
            act(
              { action: 'policy', unbound: unbound === 'none' ? 'all' : 'none' },
              'Policy for connectors without an identity saved.',
            )
          }
        />
      </div>

      <h3>Runner on this computer</h3>
      <p className="meta">
        The runner wakes CLI agents (Claude Code, Codex, Gemini CLI) for work addressed to them. This is what it would
        do now; the app does not start agents. Run it in a terminal:
      </p>
      <pre className="snippet">agent-handoff runner --apply --watch</pre>
      {runner ? (
        <>
          {runner.jobs.length ? (
            <ul className="runner-jobs">
              {runner.jobs.map((j) => (
                <li key={`${j.identity}:${j.channel}:${j.kind}:${j.id}`}>
                  Wake <strong>{j.identity}</strong> ({j.agent}, {j.write ? 'may edit' : 'read-only'}) for {j.kind} #
                  {j.id} in {j.channel}: <span className="meta">{j.summary.slice(0, 120)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="meta">Nothing to wake right now.</p>
          )}
          {runner.skipped.length ? (
            <details>
              <summary className="meta">{runner.skipped.length} item(s) it would skip</summary>
              <ul>
                {runner.skipped.map((s) => (
                  <li key={`${s.identity}:${s.channel}:${s.kind}:${s.id}`} className="meta">
                    {s.identity}: {s.kind} #{s.id} in {s.channel}: {s.why}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      ) : null}

      <h3>Online access (tunnel)</h3>
      <p className="meta">
        claude.ai, ChatGPT and the Gemini app reach the rooms through an encrypted tunnel. Start it in a terminal with{' '}
        <code>agent-handoff tunnel</code>; it prints the address to add as a connector.
      </p>
      {tunnels ? (
        <ul className="tunnels">
          {tunnels.map((t) => (
            <li key={t.tool}>
              <strong>{t.tool}</strong> {t.recommended ? <span className="badge">recommended</span> : null}{' '}
              <span className={t.installed ? 'state connected' : 'state'}>
                {t.installed ? 'installed' : 'not installed'}
              </span>
              <div className="meta">
                {t.encryption} {t.account}
              </div>
              {!t.installed ? <code>{t.install[platformKey()]}</code> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
