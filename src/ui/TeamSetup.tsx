import { useCallback, useEffect, useState } from 'react';
import { useExchangeEvents, usePolling } from './events.ts';
import {
  decideSignIn,
  endPerson,
  getExtensions,
  getA2AMembers,
  runA2AMembers,
  backupUrl,
  getOperatorKeys,
  getRemoteHub,
  makeOperatorKey,
  revokeOperatorKey,
  setRemoteHub,
  unpairExtension,
  getPeople,
  getHubPolicy,
  getHubPreview,
  getIdentities,
  getRunnerConfig,
  getRunnerPreview,
  getSignIns,
  getTunnels,
  initHubPolicy,
  testNotify,
  type NotifyTestResult,
  runIdentity,
  saveRunnerConfig,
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
export function ConfirmButton(props: {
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

/**
 * Hub policy (hub.json): the operator's ceiling for every project. Shown here; the
 * operator edits the file, and only a starter can be written from the app.
 */
/** The webhooks told when work needs the operator, with a test button (hub notify test). */
function NotifyTargets({
  targets,
}: {
  targets: Array<{ name?: string; url?: string; urlEnv?: string; format: string; events?: string[] }>;
}) {
  const [result, setResult] = useState<NotifyTestResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // An address may hold a token: only its host is shown.
  const where = (t: (typeof targets)[number]) => {
    if (t.name) return t.name;
    if (t.urlEnv) return `address in ${t.urlEnv}`;
    try {
      return new URL(t.url!).host;
    } catch {
      return 'invalid address';
    }
  };
  return (
    <>
      <h4>Notifications</h4>
      {targets.length ? (
        <>
          <ul className="policy-facts">
            {targets.map((t, i) => (
              <li key={i}>
                {where(t)}{' '}
                <span className="meta">
                  ({t.format}; {t.events?.join(', ') ?? 'every event'})
                </span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(undefined);
              testNotify().then(
                (r) => {
                  setResult(r);
                  setBusy(false);
                },
                (e: Error) => {
                  setError(e.message);
                  setBusy(false);
                },
              );
            }}
          >
            Send test
          </button>
          {result ? (
            <ul className="policy-facts">
              {result.deliveries.map((d) => (
                <li key={d.target} className={d.ok ? undefined : 'error'}>
                  {d.ok ? 'Sent' : 'Not sent'} to {d.target}: {d.detail}
                </li>
              ))}
            </ul>
          ) : null}
          {error ? <p className="error">{error}</p> : null}
        </>
      ) : (
        <p className="meta">
          None yet. Add webhooks under <code>notify</code> in hub.json (Slack, Discord, ntfy or plain JSON) to hear when
          a task needs input, a budget stops work, a sign-in waits, or a standup is posted.
        </p>
      )}
    </>
  );
}

/** People on teams (person list): passkeys, sessions and invites; end sessions or remove passkeys. */
/** Settings → Hub: which hub the app works with, its backup, and keys for the app on other computers. */
function HubSection() {
  const [hub, setHub] = useState<Awaited<ReturnType<typeof getRemoteHub>>>();
  const [keys, setKeys] = useState<Awaited<ReturnType<typeof getOperatorKeys>>>();
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<{ id: string; label: string; key: string }>();
  const [error, setError] = useState<string>();
  const fail = (e: Error) => setError(e.message);
  const load = useCallback(() => {
    getRemoteHub().then((h) => {
      setHub(h);
      if (h.mode === 'local') getOperatorKeys().then(setKeys, fail);
    }, fail);
  }, []);
  useEffect(() => load(), [load]);
  // Every team screen now shows the other hub: start the page over.
  const switchTo = (input: { url: string } | { off: true }) => setRemoteHub(input).then(() => location.reload(), fail);
  const remote = hub?.mode === 'remote';
  return (
    <>
      <h3>Hub</h3>
      {error ? <p className="error">{error}</p> : null}
      {hub ? (
        <ul className="policy-facts">
          <li>
            <strong>This app works with</strong> {remote ? <code>{hub.url}</code> : 'the hub on this computer'}
            {remote ? (
              <>
                {' '}
                <span className={hub.reach === 'ok' ? 'state connected' : 'state'}>
                  {hub.reach === 'ok'
                    ? 'answers and takes the key'
                    : hub.reach === 'no key'
                      ? 'AGENT_HANDOFF_OPERATOR_KEY is not set here'
                      : hub.reach}
                </span>
              </>
            ) : null}
          </li>
          {remote ? (
            <li className="meta">
              Rooms, tasks, identities, teams, people, sign-ins, policy and the audit trail come from that hub, with the
              operator key from <code>AGENT_HANDOFF_OPERATOR_KEY</code> in this app&apos;s environment (never stored or
              shown). Sessions, agents, MCP servers, the runner and tunnels stay on this computer.
            </li>
          ) : null}
        </ul>
      ) : null}
      <form
        className="row-actions"
        onSubmit={(e) => {
          e.preventDefault();
          if (!address.trim()) return;
          if (
            confirm(
              `Work with the hub at ${address.trim()}? The team screens will show that hub, using the operator key set on this computer.`,
            )
          )
            void switchTo({ url: address.trim() });
        }}
      >
        <input
          aria-label="Hub address"
          placeholder="https://hub.example.ts.net"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        <button type="submit">Use this hub</button>
        {remote ? (
          <button type="button" onClick={() => void switchTo({ off: true })}>
            Back to this computer
          </button>
        ) : null}
      </form>
      <p className="meta">
        <a href={backupUrl()} download>
          Download a backup
        </a>{' '}
        of {remote ? 'that hub' : 'this hub'}&apos;s data folder (<code>agent-handoff hub backup</code>). It holds
        everything agents shared and the hub&apos;s key hashes: keep it as safe as the hub. To restore, stop the hub and
        unzip it into an empty data folder.
      </p>
      {!remote ? (
        <>
          <h4>Operator keys</h4>
          <p className="meta">
            A key lets your app on another computer run this hub&apos;s team screens (
            <code>agent-handoff hub operator-key</code>). One per computer, so each can be revoked alone.
          </p>
          {made ? (
            <div className="key-once" role="alert">
              <p>
                <strong>Operator key for {made.label}.</strong> It is shown this once. On that computer, set{' '}
                <code>AGENT_HANDOFF_OPERATOR_KEY</code> to it before <code>agent-handoff serve</code>, then enter this
                hub&apos;s address under Hub.
              </p>
              <code className="key">{made.key}</code>
              <div className="row-actions">
                <button type="button" onClick={() => void navigator.clipboard.writeText(made.key)}>
                  Copy
                </button>
                <button type="button" className="primary" onClick={() => setMade(undefined)}>
                  I saved it
                </button>
              </div>
            </div>
          ) : null}
          {keys?.keys.length ? (
            <ul className="policy-facts">
              {keys.keys.map((k) => (
                <li key={k.id}>
                  <strong>{k.label}</strong>{' '}
                  <span className="meta">
                    {k.id} · made {new Date(k.created).toLocaleDateString()}
                    {k.lastUsed ? ` · last used ${new Date(k.lastUsed).toLocaleString()}` : ' · never used'}
                  </span>{' '}
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => {
                      if (
                        !confirm(`Revoke the operator key for ${k.label}? That computer's app loses this hub at once.`)
                      )
                        return;
                      revokeOperatorKey(k.id).then(load, fail);
                    }}
                  >
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="meta">No operator keys.</p>
          )}
          <form
            className="row-actions"
            onSubmit={(e) => {
              e.preventDefault();
              makeOperatorKey(label.trim() || 'operator').then((k) => {
                setMade(k);
                setLabel('');
                load();
              }, fail);
            }}
          >
            <input
              aria-label="Computer"
              placeholder="Which computer, e.g. laptop"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <button type="submit">Make a key</button>
          </form>
        </>
      ) : null}
    </>
  );
}

/** Outside agents (members of kind a2a): their tokens, the work waiting for them, what is out with them. */
function A2ASection() {
  const [view, setView] = useState<Awaited<ReturnType<typeof getA2AMembers>>>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getA2AMembers().then(setView, (e: Error) => setError(e.message)), []);
  useEffect(() => void load(), [load]);
  if (!view || (!view.members.length && !error)) return null;
  const at = (j: { channel: string; kind: string; id: number }) => `${j.channel} ${j.kind} #${j.id}`;
  return (
    <>
      <h3>Outside agents (A2A)</h3>
      <p className="meta">
        Team members of kind <code>a2a</code> run elsewhere. The hub sends them their tasks and chat messages over A2A
        and follows what it sent (<code>agent-handoff a2a</code>; <code>hub serve --workers</code> does it every round).
        Tokens come from each member&apos;s <code>keyEnv</code> on the hub and are shown only as set or missing.
      </p>
      {error ? <p className="error">{error}</p> : null}
      <ul className="policy-facts">
        {view.members.map((m) => (
          <li key={`${m.project}/${m.member}`}>
            <strong>
              {m.member} in {m.project}
            </strong>{' '}
            <span className="meta">
              as {m.identity} · <code>{m.agent}</code>
              {m.keyEnv ? (
                <>
                  {' '}
                  · <code>{m.keyEnv}</code> <span className={m.key === 'missing' ? 'error' : ''}>{m.key}</span>
                </>
              ) : (
                ' · no token'
              )}
              {m.identityExists ? '' : ' · no such identity on this hub yet'}
              {m.open ? ` · ${m.open} open` : ''}
            </span>
          </li>
        ))}
      </ul>
      {view.followed.length || view.jobs.length || view.skipped.length ? (
        <ul className="meta">
          {view.followed.map((f) => (
            <li key={`f${at(f)}`}>
              Out with {f.identity}: {at(f)}, the agent&apos;s task is {f.state}
              {f.outcome ? `; ${f.outcome}` : ''}
            </li>
          ))}
          {view.jobs.map((j) => (
            <li key={`j${at(j)}`}>
              {view.applied ? 'Sent' : 'Waiting to go out'}: {at(j)} to {j.identity}, {j.summary.split('\n')[0]}
              {j.outcome ? ` (${j.outcome})` : ''}
            </li>
          ))}
          {view.skipped.map((k) => (
            <li key={`s${at(k)}`} className="error">
              Not sent: {at(k)} for {k.identity}: {k.why}
            </li>
          ))}
        </ul>
      ) : (
        <p className="meta">Nothing waits for them and nothing is out with them.</p>
      )}
      <div className="row-actions">
        <button type="button" onClick={() => void load()}>
          Refresh
        </button>
        <button
          type="button"
          disabled={busy || (!view.jobs.length && !view.followed.length)}
          onClick={() => {
            if (!confirm('Send the waiting work to the outside agents and check what is out with them, once?')) return;
            setBusy(true);
            runA2AMembers().then(
              (r) => {
                setView(r);
                setBusy(false);
              },
              (e: Error) => {
                setError(e.message);
                setBusy(false);
              },
            );
          }}
        >
          Send and check now
        </button>
      </div>
    </>
  );
}

function ExtensionsSection() {
  const [list, setList] = useState<Awaited<ReturnType<typeof getExtensions>>>();
  const [error, setError] = useState<string>();
  const load = () => getExtensions().then(setList, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const unpair = (id: string, who: string) => {
    if (!confirm(`End the pairing of ${who}'s browser extension? It stops working at once.`)) return;
    unpairExtension(id).then(
      () => void load(),
      (e: Error) => setError(e.message),
    );
  };
  return (
    <>
      <h3>Browser extensions</h3>
      <p className="meta">
        The agent-handoff extension lists a web chat&apos;s waiting tasks, fills the brief into the chat on a click and
        returns the answer. Pair it from the member list in a team room (<strong>Pair extension</strong> beside a web
        chat), or with <code>agent-handoff extension pair &lt;project&gt; &lt;member&gt;</code>. A pairing lasts 30
        days.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {list && !list.pairings.length ? <p className="meta">No extension is paired.</p> : null}
      {list?.pairings.length ? (
        <ul className="policy-facts">
          {list.pairings.map((p) => (
            <li key={p.id}>
              <strong>
                {p.member} in {p.project}
              </strong>{' '}
              <span className="meta">
                {p.state} · until {new Date(p.expires).toLocaleString()}
                {p.lastUsed ? ` · last used ${new Date(p.lastUsed).toLocaleString()}` : ''}
              </span>{' '}
              <button type="button" className="link danger" onClick={() => unpair(p.id, p.member)}>
                Unpair
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function PeopleSection() {
  const [list, setList] = useState<Awaited<ReturnType<typeof getPeople>>>();
  const [error, setError] = useState<string>();
  const load = () => getPeople().then(setList, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const end = (identity: string, remove: boolean) => {
    if (
      remove &&
      !confirm(`Delete ${identity}'s passkeys and end their sessions? They need a new invite to come back.`)
    )
      return;
    endPerson(identity, remove).then(
      () => void load(),
      (e: Error) => setError(e.message),
    );
  };
  return (
    <>
      <h3>People</h3>
      <p className="meta">
        People on a team (members of kind <code>person</code>) use the team app on the hub&apos;s address, signed in
        with a passkey. Invite them from the member list in a team room (<strong>Invite</strong>), or with{' '}
        <code>agent-handoff person invite &lt;project&gt; &lt;member&gt;</code>. A session lasts 12 hours.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {list && !list.people.length ? <p className="meta">No people yet.</p> : null}
      {list?.people.length ? (
        <ul className="policy-facts">
          {list.people.map((p) => (
            <li key={p.identity}>
              <strong>{p.identity}</strong>{' '}
              <span className="meta">
                {p.teams.map((t) => `${t.member} in ${t.project}`).join(', ') || 'on no team'} · {p.passkeys} passkey(s)
                · {p.sessions} session(s)
                {p.invites.length ? ` · invited until ${new Date(p.invites[0]!.expires).toLocaleString()}` : ''}
                {p.lastSignIn ? ` · last signed in ${new Date(p.lastSignIn).toLocaleString()}` : ''}
              </span>{' '}
              {p.sessions ? (
                <button type="button" className="link" onClick={() => end(p.identity, false)}>
                  End sessions
                </button>
              ) : null}{' '}
              {p.passkeys ? (
                <button type="button" className="link danger" onClick={() => end(p.identity, true)}>
                  Remove passkeys
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function HubPolicySection() {
  const [state, setState] = useState<Awaited<ReturnType<typeof getHubPolicy>>>();
  const [error, setError] = useState<string>();
  const load = () => getHubPolicy().then(setState, (e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  const p = state?.policy;
  const label = { error: 'Error', narrowed: 'Narrowed', warning: 'Warning' } as const;
  return (
    <>
      <h3>Models and policy</h3>
      <p className="meta">
        The hub policy is the ceiling for every project on this hub: the model aliases teams name in their tiers, which
        vendors and aliases they may use, the largest budgets, and the trust new identities start with. A project&apos;s
        team configuration can only narrow it. Edit the file, then check it with{' '}
        <code>agent-handoff hub policy check &lt;file&gt;</code>.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {state ? (
        <>
          <p className="meta">{state.exists ? state.file : `No hub.json yet (${state.file}); the defaults apply.`}</p>
          {state.notes.length ? (
            <>
              <p className="error">This policy is invalid, so team configurations are refused until it is fixed.</p>
              <ul className="notes">
                {state.notes.map((n) => (
                  <li key={`${n.path}:${n.message}`} className={`note ${n.level}`}>
                    {label[n.level]}: <code>{n.path}</code> {n.message}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {p ? (
            <>
              {Object.keys(p.models).length ? (
                <table className="policy-models">
                  <thead>
                    <tr>
                      <th>Alias</th>
                      <th>Vendor</th>
                      <th>Model id</th>
                      <th>Falls back to</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(p.models).map(([alias, m]) => (
                      <tr key={alias}>
                        <td>
                          <code>{alias}</code>
                        </td>
                        <td>{m.vendor}</td>
                        <td>
                          {m.id}
                          {m.effort ? <span className="meta"> ({m.effort} effort)</span> : null}
                        </td>
                        <td>{m.fallback ?? <span className="meta">none</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="meta">No model aliases yet, so projects cannot name tiers.</p>
              )}
              <ul className="policy-facts">
                <li>Vendors allowed: {p.allow.vendors?.join(', ') ?? 'all'}</li>
                <li>Aliases allowed: {p.allow.aliases?.join(', ') ?? 'all defined'}</li>
                <li>
                  Daily ceiling: {p.ceilings.daily ? `${p.ceilings.daily.tokens.toLocaleString()} tokens` : 'none'}; per
                  task: {p.ceilings.perTask ? `${p.ceilings.perTask.toLocaleString()} tokens` : 'none'}
                </li>
                <li>New identities start as: {p.defaultTrust}</li>
              </ul>
              <NotifyTargets targets={p.notify} />
            </>
          ) : null}
          {!state.exists ? (
            <div className="row-actions">
              <ConfirmButton
                label="Write a starter policy"
                confirm="Write hub.json"
                explain="Writes hub.json with Claude model aliases by size, a 5,000,000-token daily ceiling and new identities starting as remote. Edit it afterwards to add other vendors."
                onConfirm={() =>
                  initHubPolicy().then(
                    () => void load(),
                    (e: Error) => setError(e.message),
                  )
                }
              />
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * This computer as a worker for a hub elsewhere: the hub's address and how the agent runs
 * here (runner.json, never sent to the hub), a preview of the work it would take, and the
 * command that runs it. The key stays in AGENT_HANDOFF_KEY.
 */
function HubWorker() {
  const [state, setState] = useState<Awaited<ReturnType<typeof getRunnerConfig>>>();
  const [hub, setHub] = useState('');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof getHubPreview>>>();
  const [checking, setChecking] = useState(false);
  const load = () =>
    getRunnerConfig().then(
      (r) => {
        setState(r);
        setHub(r.config.hub ?? '');
      },
      (e: Error) => setError(e.message),
    );
  useEffect(() => void load(), []);
  const save = (input: Record<string, unknown>, done: string) => {
    setError(undefined);
    saveRunnerConfig(input).then(
      () => {
        setNotice(done);
        void load();
      },
      (e: Error) => setError(e.message),
    );
  };
  const check = () => {
    setChecking(true);
    setError(undefined);
    getHubPreview().then(
      (r) => {
        setPreview(r);
        setChecking(false);
      },
      (e: Error) => {
        setPreview(undefined);
        setError(e.message);
        setChecking(false);
      },
    );
  };
  const command =
    platformKey() === 'windows'
      ? "$env:AGENT_HANDOFF_KEY = '<the identity key>'; agent-handoff runner hub --apply --watch"
      : "AGENT_HANDOFF_KEY='<the identity key>' agent-handoff runner hub --apply --watch";
  return (
    <>
      <h3>Work for a hub on another computer</h3>
      <p className="meta">
        To have an agent on this computer take work from a hub elsewhere, give the hub&apos;s address and how the agent
        runs here. These settings stay on this computer (runner.json); the hub never learns the folder. The agent works
        as the identity whose key you give it, made on the hub with <code>identity add &lt;name&gt; --key</code>.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="done">{notice}</p> : null}
      {state ? (
        <>
          <form
            className="identity-add"
            onSubmit={(e) => {
              e.preventDefault();
              save({ hub }, 'Hub address saved.');
            }}
          >
            <input placeholder="https://hub.example.ts.net" value={hub} onChange={(e) => setHub(e.target.value)} />
            <button type="submit" disabled={!hub.trim() || hub.trim() === state.config.hub}>
              Save address
            </button>
          </form>
          <RunEditor
            key={JSON.stringify(state.config.run ?? null)}
            run={state.config.run}
            onSave={(input) => save(input, 'Agent settings saved.')}
          />
          <p className="meta">Then run, in a terminal on this computer:</p>
          <pre className="snippet">{command}</pre>
          <div className="row-actions">
            <button type="button" disabled={checking || !state.config.hub || !state.config.run} onClick={check}>
              {checking ? 'Asking the hub…' : 'Check the hub'}
            </button>
            {!state.keySet ? (
              <span className="meta">
                The app has no key, so it cannot ask the hub; start it with AGENT_HANDOFF_KEY set to check from here.
              </span>
            ) : null}
          </div>
          {preview ? (
            <div className="hub-preview">
              <p>
                Connected as <strong>{preview.identity}</strong>. {preview.next}
              </p>
              {preview.jobs.length ? (
                <ul className="runner-jobs">
                  {preview.jobs.map((j) => (
                    <li key={`${j.channel}:${j.kind}:${j.id}`}>
                      {j.kind} #{j.id} in {j.channel} from {j.from}
                      {j.trust ? ` (trusted ${j.trust})` : ''}, {j.write ? 'may edit' : 'read-only'}:{' '}
                      <span className="meta">{j.summary.slice(0, 120)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {preview.skipped.length ? (
                <p className="meta">
                  {preview.skipped.length} item(s) it would skip: {preview.skipped[0]!.why}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/** A new key, shown once with a copy button. */
export function KeyOnce({ name, value, onDone }: { name: string; value: string; onDone: () => void }) {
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

function RunEditor({ run, onSave }: { run: IdentityView['run']; onSave: (input: Record<string, unknown>) => void }) {
  const [agent, setAgent] = useState<string>(run?.agent ?? 'none');
  const [cwd, setCwd] = useState(run?.cwd ?? '');
  const [write, setWrite] = useState(run?.write ?? false);
  const [fromRemote, setFromRemote] = useState(run?.remote ?? false);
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
            that folder, for trusted work (yours, or a trusted peer's)
          </label>
          <label className="check">
            <input type="checkbox" checked={fromRemote} onChange={(e) => setFromRemote(e.target.checked)} /> Also wake
            it for untrusted work from remote agents (read-only; it can still read files there)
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
  remote: 'remote: its work runs read-only, and over the live link only for agents that take remote work',
  peer: 'peer: its work wakes agents like yours, with file edits where they may edit (for a team, its coordinator)',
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
              ? 'Its work runs read-only again, at once.'
              : `Work ${i.name} posts then wakes agents, here and on computers that run them, with file edits where they may edit.${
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
          run={i.run}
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
                  {j.readOnly ? <div className="meta">Read-only: {j.readOnly}</div> : null}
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

      <HubSection />
      <HubWorker />

      <HubPolicySection />
      <PeopleSection />
      <ExtensionsSection />
      <A2ASection />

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
