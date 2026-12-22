import { useEffect, useMemo, useRef, useState } from 'react';
import { useExchangeEvents, usePolling } from './events.ts';
import { currentPerson, mayPostIn, peopleMode } from './mode.ts';
import {
  getRoom,
  getTeamsIn,
  invitePerson,
  pairExtension,
  getWorkBrief,
  getBrief,
  type AppliedView,
  runTask,
  sendMessage,
  type ExchangeMessage,
  type ExchangeTask,
  type Participant,
  type TaskState,
  type TeamRoom as Room,
  type RoutingEntry,
  type Run,
  getAudit,
  getStandup,
  getTeamReport,
  type TeamAuditResult,
  type TeamStandupResult,
  getWorkers,
  type ApiWorkerResult,
  type TeamReportResult,
} from './api.ts';

/** A run whose last heartbeat is older than this shows as stuck (core/exchange/pulse.ts). */
const STUCK_MS = 90_000;

/** How often an open room refreshes while the page is visible. */
const REFRESH_MS = 5000;

const COLUMN_TITLES: Record<string, string> = {
  backlog: 'Backlog',
  progress: 'In progress',
  input: 'Needs input',
  review: 'In review',
  done: 'Done',
  closed: 'Closed',
};

const KIND_LABEL: Record<Participant['kind'], string> = {
  you: peopleMode ? 'operator' : 'you',
  cli: 'CLI agent',
  connector: 'web or cloud chat',
  key: 'agent with a key',
  identity: 'identity, not signed in',
  unverified: 'unverified connector',
  agent: 'local agent',
};

const STATUS_LABEL: Record<Participant['status'], string> = {
  working: 'Working',
  reviewing: 'Reviewing',
  stuck: 'Stuck: no heartbeat',
  waiting: 'Work waiting',
  idle: 'Idle',
  offline: 'Offline: its runner stopped checking in',
};

/** A web chat works only when a person prompts it, so its waiting work waits for them. */
const CHAT_WAITING = 'Waiting for you: open a task for its brief';

const FINAL: readonly TaskState[] = ['completed', 'failed', 'canceled', 'rejected'];

const time = (iso?: string) =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';

function ago(iso?: string): string {
  if (!iso) return 'never';
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** A stable colour per name, so a participant looks the same on the board, in the roster and in the chat. */
function hue(name: string): number {
  let h = 0;
  for (const c of name.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function Avatar({ name, small }: { name: string; small?: boolean }) {
  const initials =
    name
      .replace(/\(unverified\)/, '')
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join('') || '?';
  return (
    <span
      className={small ? 'avatar small' : 'avatar'}
      style={{ background: `hsl(${hue(name)} 55% 45%)` }}
      aria-hidden="true"
      title={name}
    >
      {initials}
    </span>
  );
}

const sameName = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** The name this browser writes as: "user" in the operator's app, the person's identity in the team app. */
const myName = () => (peopleMode ? (currentPerson()?.identity ?? '') : 'user');
const displayName = (name: string) =>
  peopleMode
    ? name === 'user'
      ? 'Operator'
      : sameName(name, myName())
        ? 'You'
        : name
    : name === 'user'
      ? 'You'
      : name;

/** Who wrote a chat line, and how far to trust it. */
function trustOf(message: ExchangeMessage, participants: Participant[]): { label: string; className: string } {
  if (message.from === 'user')
    return peopleMode ? { label: 'operator', className: 'trust you' } : { label: 'you', className: 'trust you' };
  const p = participants.find((x) => sameName(x.name, message.from));
  if (p?.kind === 'unverified') return { label: 'unverified', className: 'trust warn' };
  if (message.remote && message.verified && p?.trust) return { label: `trusted ${p.trust}`, className: 'trust ok' };
  if (message.remote) return { label: message.verified ? 'remote, verified' : 'remote', className: 'trust remote' };
  if (p?.identity) return { label: 'verified', className: 'trust ok' };
  return { label: 'local', className: 'trust' };
}

/** Member name and role by identity, from the teams configured for this room. */
type MemberOf = Map<string, { member: string; role: string; project: string; kind: string; vendor?: string }>;

function membersOf(teams: AppliedView[]): MemberOf {
  const out: MemberOf = new Map();
  for (const t of teams) {
    for (const [member, m] of Object.entries((t.effective ?? t.config).members)) {
      out.set(m.identity.toLowerCase(), {
        member,
        role: m.role,
        project: t.project,
        kind: m.kind,
        ...(m.vendor ? { vendor: m.vendor } : {}),
      });
    }
  }
  return out;
}

/**
 * The team configurations applied for this room (team show --channel): who is on
 * the team as which member, with what role and tiers. Changed only by the hub's
 * operator with team apply.
 */
const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);

/** One budget line: used of limit, as a bar when there is a limit. */
function Meter({ label, used, limit }: { label: string; used: number; limit?: number }) {
  const share = limit ? Math.min(100, Math.round((used / limit) * 100)) : undefined;
  return (
    <li className={share !== undefined && share >= 100 ? 'over' : undefined}>
      <span className="name">{label}</span>{' '}
      <span className="meta">
        {tokens(used)}
        {limit ? ` of ${tokens(limit)}` : ''} tokens today
      </span>
      {share !== undefined ? (
        <span className="progress" title={`${share}% of the daily budget`}>
          <span style={{ width: `${share}%` }} />
        </span>
      ) : null}
    </li>
  );
}

/** A project's usage: today against its budgets, and the last 7 days by member, tier or model. */
function Usage({ project, stamp }: { project: string; stamp?: Date }) {
  const [by, setBy] = useState<TeamReportResult['by']>('member');
  const [report, setReport] = useState<TeamReportResult>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    getTeamReport(project, by).then(
      (r) => {
        setReport(r);
        setError(undefined);
      },
      (e: Error) => setError(e.message),
    );
  }, [project, by, stamp]);
  if (error) return <p className="meta error">Usage: {error}</p>;
  if (!report) return null;
  const b = report.budget;
  return (
    <details className="usage">
      <summary className="meta">
        Usage: {tokens(b.used)}
        {b.limit ? ` of ${tokens(b.limit)}` : ''} tokens today
        {b.limit && b.used >= b.limit ? ' · budget used up' : ''}
      </summary>
      <ul className="meters">
        <Meter label="Project" used={b.used} {...(b.limit ? { limit: b.limit } : {})} />
        {Object.entries(b.members)
          .filter(([, m]) => m.used || m.limit)
          .map(([name, m]) => (
            <Meter key={name} label={name} used={m.used} {...(m.limit ? { limit: m.limit } : {})} />
          ))}
      </ul>
      <label className="meta">
        Last 7 days by{' '}
        <select value={by} onChange={(e) => setBy(e.target.value as TeamReportResult['by'])}>
          <option value="member">member</option>
          <option value="tier">tier</option>
          <option value="model">model</option>
          <option value="day">day</option>
        </select>
      </label>
      {report.rows.length ? (
        <table className="usage-table">
          <tbody>
            {report.rows.map((r) => (
              <tr key={r.key}>
                <td>{r.key}</td>
                <td>{r.runs} run(s)</td>
                <td>{tokens(r.tokens)}</td>
                <td>{r.cost ? `${r.estimated ? '~' : ''}$${r.cost.toFixed(2)}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="meta">No runs recorded.</p>
      )}
      <p className="meta">{report.note}</p>
    </details>
  );
}

/** A team's standup (team standup), with a button to post it to the team. */
function StandupPanel({
  projects,
  onClose,
  onPosted,
}: {
  projects: string[];
  onClose: () => void;
  onPosted: () => void;
}) {
  const [project, setProject] = useState(projects[0]!);
  const [standup, setStandup] = useState<TeamStandupResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    getStandup(project).then(setStandup, (e: Error) => setError(e.message));
  }, [project]);
  return (
    <div className="brief" role="dialog" aria-label="Standup">
      <div className="row-actions">
        <strong>Standup</strong>
        {projects.length > 1 ? (
          <select value={project} onChange={(e) => setProject(e.target.value)}>
            {projects.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          disabled={!standup || busy}
          title="Post it in the channel for the lead, and tell the operator's webhooks the counts"
          onClick={() => {
            setBusy(true);
            getStandup(project, true).then(
              (r) => {
                setStandup(r);
                setBusy(false);
                onPosted();
              },
              (e: Error) => {
                setError(e.message);
                setBusy(false);
              },
            );
          }}
        >
          {standup?.posted !== undefined ? `Posted (#${standup.posted})` : 'Post to the team'}
        </button>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {standup ? <pre>{standup.standup.text}</pre> : <p className="meta">Loading…</p>}
    </div>
  );
}

/** A project's audit trail (team audit), newest first. */
function AuditPanel({ project, stamp }: { project: string; stamp?: Date }) {
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState('');
  const [entries, setEntries] = useState<TeamAuditResult['entries']>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    getAudit(project, action || undefined, 100).then(
      (r) => {
        setEntries(r.entries);
        setError(undefined);
      },
      (e: Error) => setError(e.message),
    );
  }, [open, project, action, stamp]);
  return (
    <details className="audit" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="meta">Audit trail</summary>
      <label className="meta">
        Show{' '}
        <select value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">everything</option>
          <option value="task.post,task.state">task changes</option>
          <option value="task.review">reviews</option>
          <option value="run">runs and models</option>
          <option value="budget">budget refusals</option>
          <option value="paths.claim,paths.release">path claims</option>
          <option value="config.apply">configuration</option>
          <option value="notify,standup,sign-in">notices</option>
        </select>
      </label>
      {error ? <p className="error">{error}</p> : null}
      {entries && !entries.length ? <p className="meta">Nothing yet.</p> : null}
      {entries?.length ? (
        <ol className="audit-list">
          {entries.map((e, i) => (
            <li key={`${e.time}-${i}`}>
              <span className="meta">{new Date(e.time).toLocaleString()}</span>{' '}
              <span className="tier-pill">{e.action}</span> <strong>{displayName(e.actor)}</strong> {e.text}
            </li>
          ))}
        </ol>
      ) : null}
    </details>
  );
}

function TeamConfigPanel({
  teams,
  participants,
  onEdit,
  stamp,
}: {
  teams: AppliedView[];
  participants: Participant[];
  onEdit?: (team: AppliedView) => void;
  stamp?: Date;
}) {
  const [brief, setBrief] = useState<{ title: string; text: string }>();
  const [workers, setWorkers] = useState<ApiWorkerResult>();
  const hasApi =
    !peopleMode && teams.some((t) => Object.values((t.effective ?? t.config).members).some((m) => m.kind === 'api'));
  const [invite, setInvite] = useState<{ who: string; text: string; error?: boolean }>();
  const [pairing, setPairing] = useState<{ who: string; code?: string; hub?: string; error?: string }>();
  const sendInvite = (project: string, member: string) =>
    invitePerson(project, member).then(
      (r) =>
        setInvite({
          who: `${member} in ${project}`,
          text: r.link
            ? r.link
            : `The hub's address followed by ${r.path} (start hub serve with --tailscale or --public-url to get the whole link)`,
        }),
      (e: Error) => setInvite({ who: `${member} in ${project}`, text: e.message, error: true }),
    );
  const sendPairing = (project: string, member: string) =>
    pairExtension(project, member).then(
      (r) =>
        setPairing({
          who: `${member} in ${project}`,
          code: r.code,
          hub:
            r.hub ?? "the hub's public address (run hub serve with --tailscale or --public-url to have it shown here)",
        }),
      (e: Error) => setPairing({ who: `${member} in ${project}`, error: e.message }),
    );
  useEffect(() => {
    if (hasApi) getWorkers().then(setWorkers, () => setWorkers(undefined));
  }, [hasApi]);
  const showBrief = (project: string, member: string) =>
    getBrief(project, member).then(
      (text) => setBrief({ title: `${member}'s brief in ${project}`, text }),
      (e: Error) => setBrief({ title: `${member}'s brief in ${project}`, text: e.message }),
    );
  if (!teams.length) {
    return (
      <details className="team-config">
        <summary className="meta">No team configuration</summary>
        <p className="meta">
          Roles, rules, tiers and budgets come from the project&apos;s <code>.agent-handoff/team.json</code>, applied on
          the hub with <code>agent-handoff team apply &lt;file&gt; --apply</code>.
        </p>
      </details>
    );
  }
  const present = new Set(participants.map((p) => p.name.toLowerCase()));
  return (
    <>
      {teams.map((t) => (
        <details key={t.project} className="team-config" open>
          <summary>
            <strong>{t.project}</strong>{' '}
            <span className="meta">
              version {t.version}, applied {ago(t.appliedAt)}
            </span>
          </summary>
          <ul>
            {Object.entries((t.effective ?? t.config).members).map(([name, m]) => (
              <li key={name}>
                {peopleMode ? (
                  <strong className="name">{name}</strong>
                ) : (
                  <button
                    type="button"
                    className="link name"
                    title={`What ${name}'s agent is told: rules, limits and team`}
                    onClick={() => void showBrief(t.project, name)}
                  >
                    {name}
                  </button>
                )}{' '}
                <span className="meta">
                  as {m.identity} · {m.role}
                  {m.kind === 'api'
                    ? ` · API worker${m.vendor ? ` (${m.vendor}${workers ? `, key ${workers.keys[m.vendor]}` : ''})` : ''}`
                    : m.kind === 'a2a'
                      ? ` · outside agent (A2A${m.agent ? `, ${hostOf(m.agent)}` : ''})`
                      : m.kind !== 'cli'
                        ? ` · ${m.kind}`
                        : ''}
                  {m.write ? ' · may write' : ''}
                  {m.tiers ? ` · ${m.tiers.join('/')}` : ''}
                  {t.config.lead === name ? ' · lead' : ''}
                  {present.has(m.identity.toLowerCase()) ? '' : ' · not here yet'}
                </span>
                {m.kind === 'connector' && !peopleMode ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link"
                      title="A one-time code for the browser extension, which fills briefs into this web chat and returns its answers"
                      onClick={() => void sendPairing(t.project, name)}
                    >
                      Pair extension
                    </button>
                  </>
                ) : null}
                {m.kind === 'person' && !peopleMode ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link"
                      title="A one-time link to the team app on the hub; they make a passkey there"
                      onClick={() => void sendInvite(t.project, name)}
                    >
                      Invite
                    </button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          {peopleMode ? null : (
            <>
              <Usage project={t.project} {...(stamp ? { stamp } : {})} />
              <AuditPanel project={t.project} {...(stamp ? { stamp } : {})} />
            </>
          )}
          {onEdit ? (
            <button type="button" className="link" onClick={() => onEdit(t)}>
              Team settings
            </button>
          ) : null}
          {t.config.rules.all.length || t.files.length ? (
            <p className="meta">
              {t.config.rules.all.length} rule(s)
              {t.files.length ? `, plus ${t.files.map((f) => f.name).join(', ')}` : ''}
            </p>
          ) : null}
        </details>
      ))}
      {pairing ? (
        <div className="brief" role="dialog" aria-label={`Extension pairing for ${pairing.who}`}>
          <div className="row-actions">
            <strong>Browser extension for {pairing.who}</strong>
            <button type="button" onClick={() => setPairing(undefined)}>
              Close
            </button>
          </div>
          {pairing.error ? (
            <p className="error">{pairing.error}</p>
          ) : (
            <>
              <p className="meta">
                In the agent-handoff extension&apos;s panel, enter the hub address and this code within 10 minutes. It
                works once; the pairing lasts 30 days and can be ended in Team setup.
              </p>
              <p>
                Hub: <code>{pairing.hub}</code>
              </p>
              <p className="pair-code">{pairing.code}</p>
            </>
          )}
        </div>
      ) : null}
      {invite ? (
        <div className="brief" role="dialog" aria-label={`Invite for ${invite.who}`}>
          <div className="row-actions">
            <strong>Invite for {invite.who}</strong>
            <button type="button" onClick={() => setInvite(undefined)}>
              Close
            </button>
          </div>
          {invite.error ? (
            <p className="error">{invite.text}</p>
          ) : (
            <>
              <p className="meta">
                Send this link to that person only. It works once, for 72 hours; they make a passkey on the hub and sign
                in with it from then on.
              </p>
              <input readOnly value={invite.text} onFocus={(e) => e.target.select()} className="invite-link" />
            </>
          )}
        </div>
      ) : null}
      {brief ? (
        <div className="brief" role="dialog" aria-label={brief.title}>
          <div className="row-actions">
            <strong>{brief.title}</strong>
            <button type="button" onClick={() => setBrief(undefined)}>
              Close
            </button>
          </div>
          <pre>{brief.text}</pre>
        </div>
      ) : null}
    </>
  );
}

function Roster(props: {
  participants: Participant[];
  teams: AppliedView[];
  onEditTeam?: (team: AppliedView) => void;
  filter?: string;
  onFilter: (name?: string) => void;
  onOpenTask: (id: number) => void;
  stamp?: Date;
}) {
  const members = membersOf(props.teams);
  const statusLabel = (p: Participant) =>
    p.status === 'waiting' && members.get(p.name.toLowerCase())?.kind === 'connector'
      ? CHAT_WAITING
      : STATUS_LABEL[p.status];
  return (
    <aside className="roster" aria-label="Participants">
      <h3>Participants</h3>
      <TeamConfigPanel
        teams={props.teams}
        participants={props.participants}
        onEdit={props.onEditTeam}
        {...(props.stamp ? { stamp: props.stamp } : {})}
      />
      <ul>
        {props.participants.map((p) => (
          <li key={p.name} className={sameName(props.filter, p.name) ? 'selected' : undefined}>
            <button
              type="button"
              className="who"
              onClick={() => props.onFilter(sameName(props.filter, p.name) ? undefined : p.name)}
              title={sameName(props.filter, p.name) ? 'Show every task' : `Show only ${displayName(p.name)}'s tasks`}
            >
              <Avatar name={p.name} />
              <span className="who-text">
                <span className="name">{displayName(p.name)}</span>
                <span className="meta">
                  {members.get(p.name.toLowerCase())
                    ? `${members.get(p.name.toLowerCase())!.member} (${members.get(p.name.toLowerCase())!.role}) · `
                    : ''}
                  {members.get(p.name.toLowerCase())?.kind === 'api'
                    ? `API worker (${members.get(p.name.toLowerCase())!.vendor ?? '?'}), run by the hub`
                    : members.get(p.name.toLowerCase())?.kind === 'a2a'
                      ? `outside agent over A2A, reached by the hub`
                      : members.get(p.name.toLowerCase())?.kind === 'person'
                        ? 'person on the team'
                        : members.get(p.name.toLowerCase())?.kind === 'connector'
                          ? KIND_LABEL.connector
                          : KIND_LABEL[p.kind]}
                  {p.agent ? ` · ${p.agent}${p.write ? ', may edit' : ', read-only'}` : ''}
                  {p.trust ? ` · trusted ${p.trust}` : p.remote ? ' · remote' : ''}
                </span>
              </span>
              <span className={`dot ${p.status}`} title={statusLabel(p)} />
            </button>
            <div className="doing meta">
              {p.current ? (
                <button type="button" className="link" onClick={() => props.onOpenTask(p.current!.id)}>
                  #{p.current.id} {p.current.title}
                </button>
              ) : (
                statusLabel(p)
              )}
              {p.openTasks ? ` · ${p.openTasks} open` : ''}
              {p.unread ? ` · ${p.unread} unread` : ''}
              {p.kind !== 'you' ? ` · seen ${ago(p.lastSeen)}` : ''}
            </div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

/** How far a task is, 0 to 100, from its latest progress report. */
function percentOf(task: ExchangeTask): number | undefined {
  const p = task.progress?.at(-1);
  if (!p) return undefined;
  if (p.percent !== undefined) return p.percent;
  return p.step !== undefined && p.steps ? Math.round((100 * Math.min(p.step, p.steps)) / p.steps) : undefined;
}

/** "step 2 of 4, 50%" from a progress report. */
function progressLabel(p: NonNullable<ExchangeTask['progress']>[number]): string {
  return [
    p.step !== undefined ? `step ${p.step}${p.steps ? ` of ${p.steps}` : ''}` : p.steps ? `${p.steps} steps` : '',
    p.percent !== undefined ? `${p.percent}%` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The live run of a task: running for how long, what it did last, or stuck. */
function RunLine({ run }: { run: Run }) {
  if (run.ended) return null;
  const stuck = Date.now() - Date.parse(run.beat) > STUCK_MS;
  const last = run.activity.at(-1);
  return (
    <span className={stuck ? 'run-line stuck' : 'run-line'}>
      {stuck
        ? `no heartbeat for ${ago(run.beat).replace(' ago', '')}`
        : `running ${ago(run.started).replace(' ago', '')}`}
      {last && !stuck ? ` · ${last.text}` : ''}
    </span>
  );
}

type Claim = NonNullable<Room['claims']>[number];

function TaskCard({ task, run, claim, onOpen }: { task: ExchangeTask; run?: Run; claim?: Claim; onOpen: () => void }) {
  const holder = task.owner ?? task.to;
  const percent = percentOf(task);
  return (
    <li>
      <button type="button" className="card" onClick={onOpen}>
        <span className="card-title">
          <span className="meta">#{task.id}</span> {task.title}
        </span>
        {percent !== undefined && task.state !== 'completed' ? (
          <span className="progress" title={progressLabel(task.progress!.at(-1)!)}>
            <span style={{ width: `${percent}%` }} />
          </span>
        ) : null}
        {run ? <RunLine run={run} /> : null}
        {claim ? (
          <span className="claim meta" title={`Claimed by ${claim.identity}: no other agent changes these`}>
            claims {claim.paths.join(', ')}
          </span>
        ) : null}
        <span className="card-foot">
          {holder ? (
            <>
              <Avatar name={holder} small />
              <span className="meta">{displayName(holder)}</span>
            </>
          ) : (
            <span className="meta">Anyone</span>
          )}
          {task.remote ? (
            <span className={task.verified ? 'trust remote' : 'trust warn'}>
              {task.verified ? 'remote, verified' : 'remote'}
            </span>
          ) : null}
          {task.tier ? <span className="tier-pill">{task.tier}</span> : null}
          {task.held?.length ? (
            <span className="trust warn" title="Held until these tasks are completed">
              waits for {task.held.map((h) => `#${h}`).join(', ')}
            </span>
          ) : null}
          {task.inReview !== undefined ? (
            <span className="meta">review by {displayName(task.reviewer ?? '')}</span>
          ) : null}
          {task.reviewOf !== undefined ? <span className="tier-pill">review of #{task.reviewOf}</span> : null}
          {task.attempts ? <span className="meta">attempt {task.attempts}</span> : null}
          {task.files.length ? <span className="meta">{task.files.length} file(s)</span> : null}
          <span className="meta right">{ago(task.updated)}</span>
        </span>
      </button>
    </li>
  );
}

function NewTask(props: {
  channel: string;
  participants: Participant[];
  tiers: string[];
  onDone: (task?: ExchangeTask) => void;
}) {
  const [title, setTitle] = useState('');
  const [to, setTo] = useState('');
  const [tier, setTier] = useState('');
  const [criteria, setCriteria] = useState('');
  const [dependsOn, setDependsOn] = useState('');
  const [parent, setParent] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [skill, setSkill] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    runTask({
      action: 'post',
      channel: props.channel,
      args: [title],
      ...(to ? { to } : {}),
      ...(tier ? { tier } : {}),
      ...(text.trim() ? { text } : {}),
      ...(criteria.trim()
        ? {
            criteria: criteria
              .split('\n')
              .map((c) => c.trim())
              .filter(Boolean),
          }
        : {}),
      ...(dependsOn.trim() ? { dependsOn } : {}),
      ...(parent.trim() ? { parent } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...(skill.trim() && !to ? { skill } : {}),
    }).then(
      (r) => props.onDone('task' in r ? r.task : undefined),
      (e: Error) => {
        setError(e.message);
        setBusy(false);
      },
    );
  };
  return (
    <form className="new-task" onSubmit={submit} aria-label="New task">
      <input
        required
        autoFocus
        placeholder="Task title"
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
      />
      <label>
        For{' '}
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Anyone who takes it</option>
          {props.participants
            .filter((p) => p.kind !== 'you')
            .map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
        </select>
      </label>
      {props.tiers.length ? (
        <label title="The model is chosen from the tier and the member's vendor; members not allowed the tier refuse it">
          Tier{' '}
          <select value={tier} onChange={(e) => setTier(e.target.value)}>
            <option value="">None (the agent's default model)</option>
            {props.tiers.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <textarea placeholder="Details (optional)" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
      <details className="task-plan">
        <summary>Criteria, plan and review</summary>
        <textarea
          placeholder="Acceptance criteria, one per line: short statements the reviewer checks"
          rows={3}
          value={criteria}
          onChange={(e) => setCriteria(e.target.value)}
        />
        <label>
          Part of task{' '}
          <input placeholder="e.g. 3" value={parent} size={6} onChange={(e) => setParent(e.target.value)} />
        </label>
        <label title="Nobody can take it until these tasks are completed">
          Waits for{' '}
          <input placeholder="e.g. 4, 5" value={dependsOn} size={10} onChange={(e) => setDependsOn(e.target.value)} />
        </label>
        <label title="Who approves it; on a team, the default comes from the team's review for the tier">
          Reviewer{' '}
          <select value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
            <option value="">{props.tiers.length ? "The team's default" : 'None'}</option>
            {props.participants
              .filter((p) => p.kind !== 'you' && p.name !== to)
              .map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        {props.tiers.length && !to ? (
          <label title="Meant for nobody: offered to the team members with this skill">
            Skill <input placeholder="e.g. ui" value={skill} size={10} onChange={(e) => setSkill(e.target.value)} />
          </label>
        ) : null}
      </details>
      {error ? <p className="error">{error}</p> : null}
      <div className="row-actions">
        <button type="submit" className="primary" disabled={busy || !title.trim()}>
          {busy ? 'Posting…' : 'Post task'}
        </button>
        <button type="button" onClick={() => props.onDone()}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Board(props: {
  room: Room;
  tiers: string[];
  filter?: string;
  onOpen: (id: number) => void;
  onChanged: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const matches = (t: ExchangeTask) =>
    !props.filter || sameName(t.owner, props.filter) || sameName(t.to, props.filter) || sameName(t.from, props.filter);
  return (
    <section className="board" aria-label="Task board">
      <div className="board-head">
        <h3>Board{props.filter ? ` · ${displayName(props.filter)}` : ''}</h3>
        <label className="check">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed
        </label>
        {mayPostIn(props.room.channel) ? (
          <button type="button" className="primary" onClick={() => setAdding(true)} disabled={adding}>
            New task
          </button>
        ) : null}
      </div>
      {adding ? (
        <NewTask
          channel={props.room.channel}
          participants={props.room.participants}
          tiers={props.tiers}
          onDone={(task) => {
            setAdding(false);
            if (task) {
              props.onChanged();
              props.onOpen(task.id);
            }
          }}
        />
      ) : null}
      <div className="columns">
        {Object.entries(props.room.board)
          .filter(([id, tasks]) => (showClosed || id !== 'closed') && (id !== 'review' || tasks.length > 0))
          .map(([id, tasks]) => {
            const shown = tasks.filter(matches);
            return (
              <div key={id} className={`column col-${id}`}>
                <h4>
                  {COLUMN_TITLES[id] ?? id} <span className="meta">{shown.length}</span>
                </h4>
                <ul>
                  {shown.map((t) => (
                    <TaskCard
                      key={t.id}
                      task={t}
                      run={props.room.runs?.find((r) => r.kind === 'task' && r.id === t.id && !r.ended)}
                      {...(props.room.claims?.find((c) => c.task === t.id)
                        ? { claim: props.room.claims.find((c) => c.task === t.id)! }
                        : {})}
                      onOpen={() => props.onOpen(t.id)}
                    />
                  ))}
                </ul>
                {!shown.length ? <p className="empty meta">Nothing here.</p> : null}
              </div>
            );
          })}
      </div>
    </section>
  );
}

/** A task's progress reports and what its agent is doing now. */
function Progress({ task, run, chat }: { task: ExchangeTask; run?: Run; chat?: boolean }) {
  if (!task.progress?.length && !run) return null;
  return (
    <>
      <h4>Progress</h4>
      {chat ? <p className="meta">Progress as reported by the agent: a web chat reports only what it posts.</p> : null}
      {run ? (
        <p className="meta">
          {displayName(run.identity)} ({run.agent}) <RunLine run={run} />
          {run.ended ? ` ended ${ago(run.ended)}, exit code ${run.exitCode}` : ''}
        </p>
      ) : null}
      {task.progress?.length ? (
        <ol className="progress-steps">
          {task.progress.map((p, i) => (
            <li key={i}>
              <span className="meta">{time(p.time)}</span> {progressLabel(p)}
              {p.note ? ` ${p.note}` : ''}
            </li>
          ))}
        </ol>
      ) : null}
      {run?.activity.length ? (
        <details className="activity">
          <summary>What it is doing ({run.activity.length})</summary>
          <ul>
            {run.activity.map((a, i) => (
              <li key={i}>
                <span className="meta">{time(a.time)}</span> {a.text}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

/** Which model ran a task, per the channel's routing log. */
function ModelRuns({ runs }: { runs: RoutingEntry[] }) {
  if (!runs.length) return null;
  return (
    <>
      <h4>Model runs</h4>
      <ul className="model-runs">
        {runs.map((r) => (
          <li key={r.time}>
            <span className={`state-pill ${r.outcome === 'done' ? 'completed' : 'failed'}`}>{r.outcome}</span>{' '}
            <strong>{displayName(r.identity)}</strong> ({r.agent}){' '}
            {r.model ? (
              <>
                on <code>{r.model}</code> <span className="meta">({r.alias})</span>
              </>
            ) : (
              <span className="meta">on its default model</span>
            )}
            {r.fellBackFrom ? <span className="meta"> · after {r.fellBackFrom} was not available</span> : null}{' '}
            <span className="meta">{time(r.time)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** A task's comments, and a box to add one; @name tells that participant. */
function Comments({ task, channel, onChanged }: { task: ExchangeTask; channel: string; onChanged: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const send = () => {
    setBusy(true);
    setError(undefined);
    runTask({ action: 'comment', channel, args: [String(task.id)], text }).then(
      () => {
        setBusy(false);
        setText('');
        onChanged();
      },
      (e: Error) => {
        setBusy(false);
        setError(e.message);
      },
    );
  };
  return (
    <>
      <h4>Comments{task.comments?.length ? ` (${task.comments.length})` : ''}</h4>
      {task.comments?.length ? (
        <ol className="history comments">
          {task.comments.map((c, i) => (
            <li key={i}>
              <Avatar name={c.by} small />
              <span>
                <strong>{displayName(c.by)}</strong> <span className="meta">{time(c.time)}</span>
                <span className="note">{c.text}</span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="meta">No comments yet. The agent on the task reads them with it.</p>
      )}
      <div className="comment-box">
        <textarea
          rows={2}
          placeholder="Comment (@name tells that participant)"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="button" disabled={busy || !text.trim()} onClick={send}>
          {busy ? 'Sending…' : 'Comment'}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
    </>
  );
}

/** For a task waiting for a web chat: the model to pick and a button that copies the brief to paste. */
/** For a task meant for nobody: the first web chat of its team with the task's skill (the hub checks tiers). */
function offeredChat(task: ExchangeTask, channel: string, teams: AppliedView[]) {
  if (!task.skill) return undefined;
  for (const t of teams) {
    const config = t.effective ?? t.config;
    if (!config.channels.includes(channel) || (task.project && task.project !== t.project)) continue;
    for (const [member, m] of Object.entries(config.members)) {
      if (
        m.kind === 'connector' &&
        m.skills?.includes(task.skill) &&
        m.identity.toLowerCase() !== task.reviewer?.toLowerCase()
      ) {
        return { member, role: m.role, project: t.project, kind: m.kind };
      }
    }
  }
  return undefined;
}

function ChatBrief({ task, channel, teams }: { task: ExchangeTask; channel: string; teams: AppliedView[] }) {
  const member = task.to ? membersOf(teams).get(task.to.toLowerCase()) : offeredChat(task, channel, teams);
  const [brief, setBrief] = useState<Awaited<ReturnType<typeof getWorkBrief>>>();
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const waiting = task.state === 'submitted' && !task.held?.length;
  useEffect(() => {
    setBrief(undefined);
    setCopied(false);
    if (!member || member.kind !== 'connector' || !waiting) return;
    getWorkBrief(member.project, member.member, task.id, channel).then(setBrief, (e: Error) => setError(e.message));
  }, [member?.project, member?.member, member?.kind, task.id, channel, waiting]);
  if (!member || member.kind !== 'connector' || !waiting) return null;
  const copy = () =>
    navigator.clipboard.writeText(brief!.text).then(
      () => setCopied(true),
      () => {
        setShow(true);
        setError('The browser did not allow copying; select the brief below and copy it.');
      },
    );
  return (
    <>
      <h4>For {member.member}&apos;s web chat</h4>
      <p className="meta">
        A web chat works only when someone prompts it. Open {member.member}&apos;s chat, pick the model below, and paste
        the brief. With the agent-handoff connector it claims and finishes the task itself; without, return its answer
        as the notes below say.
      </p>
      {brief ? (
        <>
          <ul className="policy-facts">
            {brief.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
          <div className="row-actions">
            <button type="button" className="primary" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy brief'}
            </button>
            <button type="button" className="link" onClick={() => setShow(!show)}>
              {show ? 'Hide the brief' : 'Show the brief'}
            </button>
          </div>
          {show ? <pre className="brief-text">{brief.text}</pre> : null}
        </>
      ) : error ? null : (
        <p className="meta">Preparing the brief…</p>
      )}
      {error ? <p className="error">{error}</p> : null}
    </>
  );
}

function TaskDrawer(props: {
  room: Room;
  teams: AppliedView[];
  task: ExchangeTask;
  onOpen: (id: number) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { task } = props;
  const [note, setNote] = useState('');
  const [results, setResults] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const open = !FINAL.includes(task.state);
  // People move only their own tasks, and take open ones meant for them or for anyone; reopening is the operator's.
  const mayMove =
    !peopleMode ||
    (open &&
      (sameName(task.owner, myName()) || (task.state !== 'working' && (!task.to || sameName(task.to, myName())))));

  const all = Object.values(props.room.board).flat();
  const stateOf = (id: number) => all.find((t) => t.id === id)?.state;
  const subtasks = all.filter((t) => t.parent === task.id && t.reviewOf === undefined);
  const link = (id: number) => (
    <button key={id} type="button" className="link" onClick={() => props.onOpen(id)}>
      #{id}
    </button>
  );
  const act = (
    label: string,
    input: { action: 'claim' | 'done' | 'update' | 'review'; state?: TaskState; approve?: boolean },
  ) => {
    setBusy(label);
    setError(undefined);
    runTask({
      action: input.action,
      channel: props.room.channel,
      args: [String(task.id)],
      ...(input.state ? { state: input.state } : {}),
      ...(input.action === 'review' ? (input.approve ? { approve: true } : { reject: true }) : {}),
      ...(note.trim() ? { note } : {}),
      ...(input.action === 'done' && results.size ? { results: [...results] } : {}),
    }).then(
      () => {
        setBusy(undefined);
        setNote('');
        setResults(new Set());
        props.onChanged();
      },
      (e: Error) => {
        setBusy(undefined);
        setError(e.message);
      },
    );
  };

  return (
    <aside className="drawer" role="dialog" aria-label={`Task ${task.id}`}>
      <div className="drawer-head">
        <h3>
          <span className="meta">#{task.id}</span> {task.title}
        </h3>
        <button type="button" onClick={props.onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <p className="meta">
        <span className={`state-pill ${task.state}`}>{task.state}</span> · posted by {displayName(task.from)}{' '}
        {time(task.time)}
        {task.to ? ` · for ${displayName(task.to)}` : ' · for anyone'}
        {task.owner ? ` · taken by ${displayName(task.owner)}` : ''}
        {task.remote ? ' · from a remote agent' : ''}
        {task.tier ? ` · tier ${task.tier}` : ''}
      </p>
      {task.text ? <p className="task-text">{task.text}</p> : null}
      {task.criteria?.length ? (
        <>
          <h4>Acceptance criteria</h4>
          <ul className="criteria">
            {task.criteria.map((c, i) => (
              <li key={i}>
                <span aria-hidden="true">{task.state === 'completed' ? '☑' : '☐'}</span> {c}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {task.parent !== undefined || task.dependsOn?.length || subtasks.length || task.reviewer ? (
        <p className="meta plan">
          {task.parent !== undefined ? <>Part of {link(task.parent)}. </> : null}
          {task.dependsOn?.length ? (
            <>
              Waits for{' '}
              {task.dependsOn.map((d) => (
                <span key={d}>
                  {link(d)} ({stateOf(d) ?? 'missing'}){' '}
                </span>
              ))}
              {task.held?.length ? '(held). ' : '(released). '}
            </>
          ) : null}
          {subtasks.length ? <>Subtasks: {subtasks.map((s) => link(s.id))}. </> : null}
          {task.reviewer ? (
            <>
              Reviewed by {displayName(task.reviewer)}
              {task.inReview !== undefined ? <>, in review: {link(task.inReview)}</> : null}.
            </>
          ) : null}
          {task.reviewOf !== undefined ? <>Reviews {link(task.reviewOf)}.</> : null}
          {task.attempts ? <> Attempt {task.attempts}.</> : null}
        </p>
      ) : null}

      <Progress
        task={task}
        run={props.room.runs?.find((r) => r.kind === 'task' && r.id === task.id)}
        chat={!!task.to && membersOf(props.teams).get(task.to.toLowerCase())?.kind === 'connector'}
      />
      {props.room.claims?.some((c) => c.task === task.id) ? (
        <>
          <h4>Claimed paths</h4>
          {props.room.claims
            .filter((c) => c.task === task.id)
            .map((c) => (
              <p key={c.identity} className="meta">
                {displayName(c.identity)}, since {ago(c.time)}: <code>{c.paths.join(', ')}</code>
              </p>
            ))}
        </>
      ) : null}
      <ModelRuns runs={(props.room.routing ?? []).filter((r) => r.kind === 'task' && r.id === task.id)} />
      <h4>History</h4>
      <ol className="history">
        {task.history.map((e, i) => (
          <li key={i}>
            <Avatar name={e.by} small />
            <span>
              <strong>{displayName(e.by)}</strong> → {e.state} <span className="meta">{time(e.time)}</span>
              {e.note ? <span className="note">{e.note}</span> : null}
              {e.files?.length ? (
                <span className="meta"> · {e.files.map((f) => `${f.name} v${f.version}`).join(', ')}</span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>

      {task.files.length ? (
        <>
          <h4>Result files</h4>
          <ul className="files">
            {task.files.map((f) => (
              <li key={`${f.name}@${f.version}`}>
                {f.name} <span className="meta">version {f.version}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <ChatBrief task={task} channel={props.room.channel} teams={props.teams} />
      <Comments task={task} channel={props.room.channel} onChanged={props.onChanged} />

      {task.inReview !== undefined || (task.reviewOf !== undefined && open) ? (
        <>
          <h4>Review</h4>
          <p className="meta">
            Approve to complete {task.reviewOf !== undefined ? `task #${task.reviewOf}` : 'it'}, or reject with a note
            that says what to fix: it goes back to its owner, or to a coordinator after too many attempts.
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="primary"
              disabled={!!busy}
              onClick={() => act('approve', { action: 'review', approve: true })}
            >
              {busy === 'approve' ? 'Approving…' : 'Approve'}
            </button>
            <button
              type="button"
              disabled={!!busy || !note.trim()}
              title={note.trim() ? undefined : 'Write what to fix in the note below first'}
              onClick={() => act('reject', { action: 'review', approve: false })}
            >
              {busy === 'reject' ? 'Rejecting…' : 'Reject'}
            </button>
          </div>
        </>
      ) : null}

      {mayMove ? (
        <>
          <h4>{open ? 'Move it' : 'Reopen it'}</h4>
          <textarea
            rows={2}
            placeholder={open ? 'A note for the history (needed for "Needs input")' : 'Why it is reopened (optional)'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          {open && props.room.files.length ? (
            <details className="results-pick">
              <summary>Attach result files (for Done)</summary>
              {props.room.files.map((f) => (
                <label key={f.name} className="check">
                  <input
                    type="checkbox"
                    checked={results.has(f.name)}
                    onChange={() => {
                      const next = new Set(results);
                      if (next.has(f.name)) next.delete(f.name);
                      else next.add(f.name);
                      setResults(next);
                    }}
                  />{' '}
                  {f.name} <span className="meta">v{f.version}</span>
                </label>
              ))}
            </details>
          ) : null}
          {error ? <p className="error">{error}</p> : null}
          <div className="row-actions wrap">
            {open ? (
              <>
                {task.state === 'submitted' ? (
                  <button type="button" disabled={!!busy} onClick={() => act('claim', { action: 'claim' })}>
                    {busy === 'claim' ? 'Taking…' : 'Take it myself'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={task.inReview === undefined ? 'primary' : undefined}
                  disabled={!!busy}
                  title={task.inReview === undefined ? undefined : 'Completes it without waiting for the review'}
                  onClick={() => act('done', { action: 'done' })}
                >
                  {busy === 'done' ? 'Saving…' : task.inReview === undefined ? 'Mark done' : 'Done without review'}
                </button>
                <button
                  type="button"
                  disabled={!!busy || !note.trim()}
                  title={note.trim() ? undefined : 'Write the question in the note first'}
                  onClick={() => act('input', { action: 'update', state: 'input-required' })}
                >
                  Needs input
                </button>
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => act('failed', { action: 'update', state: 'failed' })}
                >
                  Failed
                </button>
                {peopleMode || task.inReview !== undefined || task.state === 'submitted' ? null : (
                  <button
                    type="button"
                    disabled={!!busy}
                    title={
                      task.state === 'input-required'
                        ? 'Back on the board with your note as the answer'
                        : 'Back on the board for whoever it was meant for; it does not count as an attempt'
                    }
                    onClick={() => act('back', { action: 'update', state: 'submitted' })}
                  >
                    {busy === 'back' ? 'Putting back…' : task.state === 'input-required' ? 'Answer' : 'Put back'}
                  </button>
                )}
                {peopleMode ? null : (
                  <button
                    type="button"
                    className="danger"
                    disabled={!!busy}
                    onClick={() => act('cancel', { action: 'update', state: 'canceled' })}
                  >
                    Cancel task
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={!!busy}
                onClick={() => act('reopen', { action: 'update', state: 'submitted' })}
              >
                {busy === 'reopen' ? 'Reopening…' : 'Reopen'}
              </button>
            )}
          </div>
        </>
      ) : null}
    </aside>
  );
}

function Chat(props: { room: Room; onSent: () => void }) {
  const { room } = props;
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const [replyTo, setReplyTo] = useState<ExchangeMessage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const list = useRef<HTMLOListElement>(null);
  const lastId = room.messages.at(-1)?.id;
  const others = room.participants.filter((p) => p.kind !== 'you');

  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId, room.channel]);

  // "@Name ..." at the start addresses the message to that participant.
  const onText = (value: string) => {
    setText(value);
    const mention = /^@(\S+)\s/.exec(value);
    const match = mention && others.find((p) => sameName(p.name, mention[1]));
    if (match) setTo(match.name);
  };

  const send = () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    sendMessage({
      channel: room.channel,
      text,
      ...(to ? { to } : {}),
      ...(replyTo ? { replyTo: replyTo.id } : {}),
    }).then(
      () => {
        setBusy(false);
        setText('');
        setTo('');
        setReplyTo(undefined);
        props.onSent();
      },
      (e: Error) => {
        setBusy(false);
        setError(e.message);
      },
    );
  };

  return (
    <section className="chat" aria-label="Team chat">
      <h3>Team chat</h3>
      <ol className="chat-lines" ref={list}>
        {room.earlier ? <li className="meta center">{room.earlier} earlier message(s) not shown</li> : null}
        {room.messages.map((m) => {
          const trust = trustOf(m, room.participants);
          return (
            <li key={m.id} className={sameName(m.from, myName()) ? 'line mine' : 'line'}>
              <Avatar name={m.from} small />
              <div className="bubble">
                <div className="line-head">
                  <strong>{displayName(m.from)}</strong>
                  <span className={trust.className}>{trust.label}</span>
                  {m.to ? <span className="meta">→ {displayName(m.to)}</span> : null}
                  <span className="meta right">
                    #{m.id} · {time(m.time)}
                  </span>
                </div>
                {m.replyTo ? <div className="meta">re #{m.replyTo}</div> : null}
                <p>{m.text}</p>
                <div className="line-foot meta">
                  {m.ackedBy?.length ? `Seen by ${m.ackedBy.map(displayName).join(', ')} · ` : ''}
                  <button type="button" className="link" onClick={() => setReplyTo(m)}>
                    Reply
                  </button>
                </div>
              </div>
            </li>
          );
        })}
        {!room.messages.length ? <li className="meta center">No messages yet. Say hello to the team.</li> : null}
      </ol>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {replyTo ? (
          <p className="meta">
            Replying to #{replyTo.id} from {displayName(replyTo.from)}{' '}
            <button type="button" className="link" onClick={() => setReplyTo(undefined)}>
              cancel
            </button>
          </p>
        ) : null}
        <label className="meta">
          To{' '}
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Everyone (wakes nobody)</option>
            {others.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
                {p.kind === 'cli' ? ' (the runner wakes it)' : ''}
              </option>
            ))}
          </select>
        </label>
        <textarea
          rows={3}
          placeholder="Write a message. Start with @Name to address it. Enter sends, Shift+Enter adds a line."
          value={text}
          onChange={(e) => onText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        {error ? <p className="error">{error}</p> : null}
        <button type="submit" className="primary" disabled={busy || !text.trim()}>
          {busy ? 'Sending…' : 'Send'}
        </button>
      </form>
    </section>
  );
}

/** One team room: participants on the left, the board in the middle, the chat on the right. Refreshes every few seconds. */
/** The host of an address, for a short label. */
const hostOf = (address: string) => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

export function TeamRoom({
  channel,
  onEditTeam,
  openTask,
}: {
  channel: string;
  onEditTeam?: (team: AppliedView) => void;
  /** A task to open first (a link from a notice). */
  openTask?: number;
}) {
  const [room, setRoom] = useState<Room>();
  const [error, setError] = useState<string>();
  const [openId, setOpenId] = useState<number>();
  const [filter, setFilter] = useState<string>();
  const [updated, setUpdated] = useState<Date>();
  const [teams, setTeams] = useState<AppliedView[]>([]);
  const [standupOpen, setStandupOpen] = useState(false);

  const load = useMemo(
    () => () =>
      Promise.all([
        getRoom(channel).then(
          (r) => {
            setRoom(r);
            setError(undefined);
            setUpdated(new Date());
          },
          (e: Error) => setError(e.message),
        ),
        // A configuration problem never hides the room.
        getTeamsIn(channel).then(setTeams, () => setTeams([])),
      ]),
    [channel],
  );

  // The linked task opens once, on the first load.
  const linkedTask = useRef(openTask);
  useEffect(() => {
    setRoom(undefined);
    setOpenId(linkedTask.current);
    linkedTask.current = undefined;
    setFilter(undefined);
    void load();
  }, [load]);

  // Reload when this room or the identities change; poll only while events are not live.
  const live = useExchangeEvents((event) => {
    if ((event.type === 'room' && event.channel === channel) || event.type === 'identities') void load();
  });
  usePolling(() => void load(), REFRESH_MS, live);

  if (!room) return error ? <p className="error">{error}</p> : <p>Loading {channel}…</p>;
  const tasks = Object.values(room.board).flat();
  const open = openId === undefined ? undefined : tasks.find((t) => t.id === openId);
  const openCount = tasks.filter((t) => !FINAL.includes(t.state)).length;
  const working = room.board.progress.length;

  return (
    <div className="room">
      <header className="room-head">
        <h2>{room.channel}</h2>
        <span className="meta">
          {room.participants.length} participants · {openCount} open task(s) · {working} in progress ·{' '}
          {room.files.length} file(s)
        </span>
        <span className="meta right">
          {error ? (
            <span className="error">Not refreshed: {error}</span>
          ) : (
            `${live ? 'Live, updated' : 'Updated'} ${updated?.toLocaleTimeString()}`
          )}{' '}
          {teams.length && !peopleMode ? (
            <button type="button" onClick={() => setStandupOpen(true)}>
              Standup
            </button>
          ) : null}{' '}
          <button type="button" onClick={() => void load()}>
            Refresh
          </button>
        </span>
      </header>
      {standupOpen ? (
        <StandupPanel
          projects={teams.map((t) => t.project)}
          onClose={() => setStandupOpen(false)}
          onPosted={() => void load()}
        />
      ) : null}
      <div className="room-grid">
        <Roster
          participants={room.participants}
          teams={teams}
          onEditTeam={onEditTeam}
          filter={filter}
          onFilter={setFilter}
          onOpenTask={setOpenId}
          {...(updated ? { stamp: updated } : {})}
        />
        <Board
          room={room}
          tiers={[...new Set(teams.flatMap((t) => Object.keys((t.effective ?? t.config).tiers)))]}
          filter={filter}
          onOpen={setOpenId}
          onChanged={() => void load()}
        />
        <Chat room={room} onSent={() => void load()} />
      </div>
      {open ? (
        <TaskDrawer
          room={room}
          teams={teams}
          task={open}
          onOpen={setOpenId}
          onClose={() => setOpenId(undefined)}
          onChanged={() => void load()}
        />
      ) : null}
    </div>
  );
}
