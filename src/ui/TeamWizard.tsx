import { useEffect, useMemo, useState } from 'react';
import {
  getHubPolicy,
  getIdentities,
  getProjects,
  getWorkers,
  runIdentity,
  runTeam,
  type ApiWorkerResult,
  type AppliedView,
  type TeamApplyResult,
  type TeamCheckResult,
  type TeamInitResult,
} from './api.ts';
import { leftOut } from './left-out.ts';
import { ConfirmButton, KeyOnce } from './TeamSetup.tsx';

// The new-team wizard and team settings (docs/TEAM_ORCHESTRATION.md, section 9.2).
// The form only assembles a team.json; every check, write and apply goes through
// the same team commands the CLI runs (team init, check, save, apply).

const VENDORS = ['claude', 'openai', 'google'] as const;
/** Where the hub reads each vendor's key (core/workers/vendors.ts); the app only shows set or missing. */
const API_KEY_ENV_UI = { claude: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', google: 'GEMINI_API_KEY' } as const;
const KINDS = [
  ['cli', 'CLI agent'],
  ['api', 'API worker'],
  ['connector', 'Web chat or cloud session'],
  ['person', 'Person'],
  ['a2a', 'Outside agent (A2A)'],
] as const;
const RULE_FILES = ['AGENTS.md', 'CONTRIBUTING.md', 'CLAUDE.md'];
const STEPS = ['Project', 'Members', 'Rules', 'Tiers and budget', 'Review', 'Preview'] as const;

interface MemberForm {
  name: string;
  identity: string;
  kind: string;
  /** API members: whose API. */
  vendor: string;
  /** A2A members: its agent card address, and the variable on the hub holding its token. */
  agent: string;
  keyEnv: string;
  role: string;
  write: boolean;
  tiers: string[];
  skills: string;
  paths: string;
  rules: string;
}

interface Form {
  folder: string;
  project: string;
  channels: string;
  lead: string;
  rulesAll: string;
  ruleFiles: string[];
  tiers: Record<string, Record<string, string>>;
  daily: string;
  perTask: Record<string, string>;
  review: Record<string, { by: string; tier: string }>;
  members: MemberForm[];
  /** Keys of the file the form does not edit, kept as they are (leadWait, escalation, $schema). */
  rest: Record<string, unknown>;
}

const list = (text: string) =>
  text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
const lines = (text: string) =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

/** A team.json (parsed) into the form. */
function toForm(config: Record<string, any>, folder: string): Form {
  const {
    project = '',
    channels = [],
    lead,
    rules = {},
    tiers = {},
    budget = {},
    members = {},
    review = {},
    version: _v,
    ...rest
  } = config;
  return {
    folder,
    project,
    channels: (channels as string[]).join(', '),
    lead: lead ?? '',
    rulesAll: ((rules.all ?? []) as string[]).join('\n'),
    ruleFiles: rules.files ?? [],
    tiers: structuredClone(tiers),
    daily: budget.daily?.tokens ? String(budget.daily.tokens) : '',
    perTask: Object.fromEntries(Object.entries(budget.perTask ?? {}).map(([k, v]) => [k, String(v)])),
    review: Object.fromEntries(
      Object.entries(review as Record<string, string | { by: string; tier?: string } | null>).map(([k, v]) => [
        k,
        v !== null && typeof v === 'object' ? { by: v.by, tier: v.tier ?? '' } : { by: v ?? '', tier: '' },
      ]),
    ),
    members: Object.entries(members as Record<string, any>).map(([name, m]) => ({
      name,
      identity: m.identity ?? name,
      kind: m.kind ?? 'cli',
      vendor: m.vendor ?? '',
      agent: m.agent ?? '',
      keyEnv: m.keyEnv ?? '',
      role: m.role ?? 'worker',
      write: Boolean(m.write),
      tiers: m.tiers ?? [],
      skills: (m.skills ?? []).join(', '),
      paths: (m.paths ?? []).join(', '),
      rules: (m.rules ?? []).join('\n'),
    })),
    rest,
  };
}

/** The form into a team.json (parsed). Empty fields are left out, so the schema's defaults apply. */
function toConfig(form: Form): Record<string, unknown> {
  const tiers = Object.fromEntries(
    Object.entries(form.tiers)
      .map(([tier, byVendor]) => [tier, Object.fromEntries(Object.entries(byVendor).filter(([, alias]) => alias))])
      .filter(([, byVendor]) => Object.keys(byVendor as object).length),
  );
  const perTask = Object.fromEntries(
    Object.entries(form.perTask)
      .filter(([tier, v]) => v.trim() && tiers[tier])
      .map(([tier, v]) => [tier, Number(v)]),
  );
  const budget = {
    ...(form.daily.trim() ? { daily: { tokens: Number(form.daily) } } : {}),
    ...(Object.keys(perTask).length ? { perTask } : {}),
  };
  const review = Object.fromEntries(
    Object.entries(form.review)
      .filter(([tier]) => tiers[tier])
      .map(([tier, { by, tier: on }]) => [tier, !by ? null : on && on !== tier && tiers[on] ? { by, tier: on } : by]),
  );
  const members = Object.fromEntries(
    form.members
      .filter((m) => m.name.trim())
      .map((m) => [
        m.name.trim(),
        {
          identity: m.identity.trim() || m.name.trim(),
          kind: m.kind,
          ...(m.kind === 'api' && m.vendor ? { vendor: m.vendor } : {}),
          ...(m.kind === 'a2a' && m.agent.trim() ? { agent: m.agent.trim() } : {}),
          ...(m.kind === 'a2a' && m.keyEnv.trim() ? { keyEnv: m.keyEnv.trim() } : {}),
          role: m.role,
          ...(m.kind === 'cli' && m.write ? { write: true } : {}),
          ...(m.tiers.filter((t) => tiers[t]).length ? { tiers: m.tiers.filter((t) => tiers[t]) } : {}),
          ...(list(m.skills).length ? { skills: list(m.skills) } : {}),
          ...(list(m.paths).length ? { paths: list(m.paths) } : {}),
          ...(lines(m.rules).length ? { rules: lines(m.rules) } : {}),
        },
      ]),
  );
  return {
    ...('$schema' in form.rest ? { $schema: form.rest.$schema } : {}),
    version: 1,
    project: form.project.trim(),
    channels: list(form.channels),
    ...(form.lead ? { lead: form.lead } : {}),
    ...Object.fromEntries(Object.entries(form.rest).filter(([k]) => k !== '$schema')),
    rules: { all: lines(form.rulesAll), files: form.ruleFiles },
    tiers,
    ...(Object.keys(budget).length ? { budget } : {}),
    members,
    ...(Object.keys(review).length ? { review } : {}),
  };
}

const fileOf = (folder: string) =>
  `${folder.replace(/[\\/]+$/, '')}${folder.includes('\\') ? '\\' : '/'}.agent-handoff${folder.includes('\\') ? '\\' : '/'}team.json`;

/**
 * Teams → New team, and a team's settings: the same form, a preview of the team.json with
 * the hub's check beside it, and Start team (save, apply, first message) or Save and apply.
 */
export function TeamWizard(props: { editing?: AppliedView; onDone: (channel?: string) => void }) {
  const editing = props.editing;
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<Form>(() =>
    editing
      ? toForm(editing.config, editing.source ? editing.source.replace(/[\\/]\.agent-handoff[\\/]team\.json$/, '') : '')
      : toForm({ channels: [], members: {} }, ''),
  );
  const [aliases, setAliases] = useState<Array<{ alias: string; vendor: string }>>([]);
  const [keys, setKeys] = useState<ApiWorkerResult['keys']>();
  useEffect(() => {
    getWorkers().then(
      (r) => setKeys(r.keys),
      () => setKeys(undefined),
    );
  }, []);
  const [identities, setIdentities] = useState<Array<{ name: string; channels: string[] }>>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [edited, setEdited] = useState(false);
  const [check, setCheck] = useState<TeamCheckResult>();
  const [goal, setGoal] = useState('');
  const [newIdentity, setNewIdentity] = useState('');
  const [key, setKey] = useState<{ name: string; value: string }>();

  const loadIdentities = () =>
    getIdentities().then((r) =>
      setIdentities((r.identities ?? []).map((i) => ({ name: i.name, channels: i.channels }))),
    );
  useEffect(() => {
    getHubPolicy().then(
      (r) =>
        setAliases(
          Object.entries(r.policy?.models ?? {})
            .filter(([alias, m]) => {
              const allow = r.policy?.allow;
              return (
                (!allow?.vendors || allow.vendors.includes(m.vendor)) &&
                (!allow?.aliases || allow.aliases.includes(alias))
              );
            })
            .map(([alias, m]) => ({ alias, vendor: m.vendor })),
        ),
      () => setAliases([]),
    );
    void loadIdentities();
    getProjects().then(
      (groups) => setFolders([...new Set(groups.map((g) => g.path).filter((p): p is string => Boolean(p)))]),
      () => setFolders([]),
    );
  }, []);

  const set = (change: Partial<Form>) => setForm((f) => ({ ...f, ...change }));
  const setMember = (index: number, change: Partial<MemberForm>) =>
    setForm((f) => ({ ...f, members: f.members.map((m, i) => (i === index ? { ...m, ...change } : m)) }));
  const tierNames = Object.keys(form.tiers);
  const file = editing?.source ?? (form.folder.trim() ? fileOf(form.folder.trim()) : '');
  const generated = useMemo(() => `${JSON.stringify(toConfig(form), null, 2)}\n`, [form]);

  const fail = (e: Error) => {
    setBusy(false);
    setError(e.message);
  };

  /** Step 1 → 2 for a new team: the hub's starter (team init, a preview) fills the form. */
  const draft = () => {
    setBusy(true);
    setError(undefined);
    runTeam<TeamInitResult>({
      action: 'init',
      file,
      project: form.project.trim(),
      ...(list(form.channels).length ? { channels: list(form.channels) } : {}),
    }).then((r) => {
      setBusy(false);
      setForm(toForm(JSON.parse(r.text) as Record<string, unknown>, form.folder));
      setStep(1);
    }, fail);
  };

  const runCheck = (value: string) => {
    setError(undefined);
    runTeam<TeamCheckResult>({ action: 'check', text: value }).then(setCheck, (e: Error) => setError(e.message));
  };
  useEffect(() => {
    if (STEPS[step] !== 'Preview') return;
    const value = edited ? text : generated;
    if (!edited) setText(generated);
    runCheck(value);
    // Checking again on every keystroke would flood the server; the Check button does that for edits.
  }, [step]);

  const finish = () => {
    setBusy(true);
    setError(undefined);
    runTeam({ action: 'save', file, text, force: Boolean(editing) })
      .then(() =>
        runTeam<TeamApplyResult>({ action: 'apply', file, apply: true, ...(!editing && goal.trim() ? { goal } : {}) }),
      )
      .then((r) => {
        setBusy(false);
        if (!r.ok) {
          setError(`Saved, but not applied: ${r.notes.find((n) => n.level === 'error')?.message ?? 'see the check'}`);
          return;
        }
        props.onDone(JSON.parse(text).channels?.[0] as string | undefined);
      }, fail);
  };

  const addIdentity = () => {
    const name = newIdentity.trim();
    setBusy(true);
    runIdentity({ action: 'add', name, channels: list(form.channels).join(','), key: true }).then((r) => {
      setBusy(false);
      setNewIdentity('');
      if (r.key) setKey({ name, value: r.key });
      set({ members: [...form.members, blankMember(name)] });
      void loadIdentities();
    }, fail);
  };

  const warnings = leftOut(form).map((text) => (
    <p key={text} className="error" role="status">
      {text}
    </p>
  ));

  const canNext =
    STEPS[step] === 'Project'
      ? Boolean(form.project.trim() && (editing || form.folder.trim()))
      : STEPS[step] === 'Members'
        ? form.members.some((m) => m.name.trim())
        : true;

  return (
    <section className="wizard" aria-label={editing ? `Team settings for ${editing.project}` : 'New team'}>
      <header className="wizard-head">
        <h2>{editing ? `Team settings · ${editing.project}` : 'New team'}</h2>
        <button type="button" onClick={() => props.onDone()}>
          Close
        </button>
      </header>
      <ol className="wizard-steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? 'current' : i < step ? 'done' : undefined}>
            <button type="button" disabled={(!editing && i > 0 && step === 0) || busy} onClick={() => setStep(i)}>
              {i + 1}. {s}
            </button>
          </li>
        ))}
      </ol>
      {error ? <p className="error">{error}</p> : null}
      {key ? <KeyOnce name={key.name} value={key.value} onDone={() => setKey(undefined)} /> : null}

      {STEPS[step] === 'Project' ? (
        <div className="wizard-body">
          <label>
            Project folder (the repository; team.json goes in its .agent-handoff folder){' '}
            <input
              list="team-folders"
              value={form.folder}
              disabled={Boolean(editing)}
              placeholder="C:\path\to\repo"
              onChange={(e) => set({ folder: e.target.value })}
            />
            <datalist id="team-folders">
              {folders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </label>
          <label>
            Project name{' '}
            <input
              value={form.project}
              disabled={Boolean(editing)}
              placeholder="racing-game"
              onChange={(e) => set({ project: e.target.value.toLowerCase() })}
            />
          </label>
          <label>
            Channels (rooms; the first gets the team chat){' '}
            <input
              value={form.channels}
              placeholder={form.project || 'racing-game'}
              onChange={(e) => set({ channels: e.target.value })}
            />
          </label>
          {file ? <p className="meta">Writes {file}</p> : null}
        </div>
      ) : null}

      {STEPS[step] === 'Members' ? (
        <div className="wizard-body">
          <p className="meta">
            Each member works as a hub identity. Coordinators plan and assign; the lead decides when they disagree.
          </p>
          {form.members.map((m, i) => (
            <fieldset key={i} className="member-form">
              <legend>
                <input
                  aria-label="Member name"
                  value={m.name}
                  placeholder="Name, e.g. Frontend"
                  onChange={(e) => setMember(i, { name: e.target.value })}
                />
              </legend>
              <label>
                Identity{' '}
                <input
                  list="team-identities"
                  value={m.identity}
                  onChange={(e) => setMember(i, { identity: e.target.value })}
                />
              </label>
              <label>
                Kind{' '}
                <select value={m.kind} onChange={(e) => setMember(i, { kind: e.target.value })}>
                  {KINDS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Role{' '}
                <select value={m.role} onChange={(e) => setMember(i, { role: e.target.value })}>
                  <option value="worker">Worker</option>
                  <option value="coordinator">Coordinator</option>
                </select>
              </label>
              {m.role === 'coordinator' ? (
                <label className="check">
                  <input
                    type="radio"
                    name="team-lead"
                    checked={form.lead === m.name}
                    onChange={() => set({ lead: m.name })}
                  />{' '}
                  Lead
                </label>
              ) : null}
              {m.kind === 'api' ? (
                <label>
                  Vendor{' '}
                  <select value={m.vendor} onChange={(e) => setMember(i, { vendor: e.target.value })}>
                    <option value="">choose</option>
                    {VENDORS.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>{' '}
                  {m.vendor && keys ? (
                    <span className={`meta${keys[m.vendor as keyof typeof keys] === 'missing' ? ' error' : ''}`}>
                      {API_KEY_ENV_UI[m.vendor as keyof typeof API_KEY_ENV_UI]} {keys[m.vendor as keyof typeof keys]} on
                      the hub
                    </span>
                  ) : null}
                </label>
              ) : null}
              {m.kind === 'a2a' ? (
                <>
                  <label>
                    Agent card{' '}
                    <input
                      placeholder="https://agent.example.com"
                      value={m.agent}
                      onChange={(e) => setMember(i, { agent: e.target.value })}
                    />
                  </label>
                  <label>
                    Token variable on the hub{' '}
                    <input
                      placeholder="PARTNER_A2A_TOKEN (if it needs one)"
                      value={m.keyEnv}
                      onChange={(e) => setMember(i, { keyEnv: e.target.value.toUpperCase() })}
                    />
                  </label>
                </>
              ) : null}
              {m.kind === 'cli' ? (
                <label className="check">
                  <input
                    type="checkbox"
                    checked={m.write}
                    onChange={(e) => setMember(i, { write: e.target.checked })}
                  />{' '}
                  May change files (for trusted work)
                </label>
              ) : null}
              {tierNames.length ? (
                <span className="tier-picks">
                  Tiers:{' '}
                  {tierNames.map((t) => (
                    <label key={t} className="check">
                      <input
                        type="checkbox"
                        checked={m.tiers.includes(t)}
                        onChange={(e) =>
                          setMember(i, { tiers: e.target.checked ? [...m.tiers, t] : m.tiers.filter((x) => x !== t) })
                        }
                      />{' '}
                      {t}
                    </label>
                  ))}
                  <span className="meta"> (none ticked: all)</span>
                </span>
              ) : null}
              <label>
                Skills{' '}
                <input
                  value={m.skills}
                  placeholder="ui, css"
                  onChange={(e) => setMember(i, { skills: e.target.value })}
                />
              </label>
              {m.write ? (
                <label>
                  Paths it may change{' '}
                  <input
                    value={m.paths}
                    placeholder="src/ui/**"
                    onChange={(e) => setMember(i, { paths: e.target.value })}
                  />
                </label>
              ) : null}
              <label>
                Its own rules (one per line)
                <textarea rows={2} value={m.rules} onChange={(e) => setMember(i, { rules: e.target.value })} />
              </label>
              <button
                type="button"
                className="danger"
                onClick={() => set({ members: form.members.filter((_, j) => j !== i) })}
              >
                Remove {m.name || 'member'}
              </button>
            </fieldset>
          ))}
          <datalist id="team-identities">
            {identities.map((i) => (
              <option key={i.name} value={i.name} />
            ))}
          </datalist>
          <div className="row-actions left">
            <select
              aria-label="Add an identity as a member"
              value=""
              onChange={(e) => e.target.value && set({ members: [...form.members, blankMember(e.target.value)] })}
            >
              <option value="">Add a member from an identity…</option>
              {identities
                .filter((i) => !form.members.some((m) => m.identity.toLowerCase() === i.name.toLowerCase()))
                .map((i) => (
                  <option key={i.name} value={i.name}>
                    {i.name}
                  </option>
                ))}
            </select>
            <input
              placeholder="Or a new identity, e.g. Codex"
              value={newIdentity}
              onChange={(e) => setNewIdentity(e.target.value)}
            />
            <button
              type="button"
              disabled={!newIdentity.trim() || busy || !list(form.channels).length}
              onClick={addIdentity}
            >
              Make identity and key
            </button>
          </div>
          {!list(form.channels).length ? (
            <p className="meta">Name the channels first to make an identity for them.</p>
          ) : null}
        </div>
      ) : null}

      {STEPS[step] === 'Rules' ? (
        <div className="wizard-body">
          <label>
            Rules for everyone (one per line)
            <textarea rows={5} value={form.rulesAll} onChange={(e) => set({ rulesAll: e.target.value })} />
          </label>
          <p>Repository files added to every brief:</p>
          {[...new Set([...RULE_FILES, ...form.ruleFiles])].map((f) => (
            <label key={f} className="check">
              <input
                type="checkbox"
                checked={form.ruleFiles.includes(f)}
                onChange={(e) =>
                  set({ ruleFiles: e.target.checked ? [...form.ruleFiles, f] : form.ruleFiles.filter((x) => x !== f) })
                }
              />{' '}
              {f}
            </label>
          ))}
          <p className="meta">They are read when the configuration is applied, and must exist in the project folder.</p>
        </div>
      ) : null}

      {STEPS[step] === 'Tiers and budget' ? (
        <div className="wizard-body">
          {aliases.length ? null : (
            <p className="error">
              The hub has no model aliases yet. Add them in Team setup → Models and policy before naming tiers.
            </p>
          )}
          <table className="policy-models">
            <thead>
              <tr>
                <th>Tier</th>
                {VENDORS.map((v) => (
                  <th key={v}>{v}</th>
                ))}
                <th>Per task (tokens)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tierNames.map((tier) => (
                <tr key={tier}>
                  <td>{tier}</td>
                  {VENDORS.map((v) => (
                    <td key={v}>
                      <select
                        aria-label={`${tier} ${v} model`}
                        value={form.tiers[tier]?.[v] ?? ''}
                        onChange={(e) =>
                          set({ tiers: { ...form.tiers, [tier]: { ...form.tiers[tier], [v]: e.target.value } } })
                        }
                      >
                        <option value="">none</option>
                        {aliases
                          .filter((a) => a.vendor === v)
                          .map((a) => (
                            <option key={a.alias} value={a.alias}>
                              {a.alias}
                            </option>
                          ))}
                      </select>
                    </td>
                  ))}
                  <td>
                    <input
                      aria-label={`${tier} budget per task`}
                      inputMode="numeric"
                      value={form.perTask[tier] ?? ''}
                      onChange={(e) => set({ perTask: { ...form.perTask, [tier]: e.target.value.replace(/\D/g, '') } })}
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      onClick={() => {
                        const { [tier]: _gone, ...tiers } = form.tiers;
                        set({ tiers });
                      }}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <AddTier onAdd={(t) => set({ tiers: { ...form.tiers, [t]: form.tiers[t] ?? {} } })} />
          <label>
            Daily budget for the team (tokens){' '}
            <input
              inputMode="numeric"
              value={form.daily}
              onChange={(e) => set({ daily: e.target.value.replace(/\D/g, '') })}
            />
          </label>
        </div>
      ) : null}

      {STEPS[step] === 'Review' ? (
        <div className="wizard-body">
          {warnings}
          {tierNames.length ? (
            tierNames.map((tier) => (
              <div key={tier} className="review-row">
                <label>
                  {tier} tasks are reviewed by{' '}
                  <select
                    value={form.review[tier]?.by ?? ''}
                    onChange={(e) =>
                      set({
                        review: { ...form.review, [tier]: { tier: '', ...form.review[tier], by: e.target.value } },
                      })
                    }
                  >
                    <option value="">nobody</option>
                    {form.members
                      .filter((m) => m.name.trim())
                      .map((m) => (
                        <option key={m.name} value={m.name}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </label>
                {form.review[tier]?.by ? (
                  <label>
                    {' '}
                    on{' '}
                    <select
                      aria-label={`Tier for reviews of ${tier} tasks`}
                      value={form.review[tier].tier}
                      onChange={(e) =>
                        set({ review: { ...form.review, [tier]: { by: form.review[tier]!.by, tier: e.target.value } } })
                      }
                    >
                      <option value="">the same tier</option>
                      {tierNames
                        .filter((t) => t !== tier)
                        .map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                    </select>
                  </label>
                ) : null}
              </div>
            ))
          ) : (
            <p className="meta">Add tiers first; review is set per tier.</p>
          )}
          {tierNames.length ? (
            <p className="meta">The tier decides which model reviews. A lighter one costs less and checks less.</p>
          ) : null}
        </div>
      ) : null}

      {STEPS[step] === 'Preview' ? (
        <div className="wizard-preview">
          <div>
            <label>
              team.json{edited ? ' (edited by hand; the form no longer changes it)' : ''}
              <textarea
                className="json"
                rows={24}
                spellCheck={false}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setEdited(true);
                }}
              />
            </label>
            <div className="row-actions left">
              <button type="button" onClick={() => runCheck(text)}>
                Check again
              </button>
              {edited ? (
                <button
                  type="button"
                  onClick={() => {
                    setEdited(false);
                    setText(generated);
                    runCheck(generated);
                  }}
                >
                  Back to the form&apos;s version
                </button>
              ) : null}
            </div>
          </div>
          <div>
            {edited ? null : warnings}
            <h3>Check against this hub</h3>
            {check ? (
              <>
                <p className={check.ok ? 'done' : 'error'}>
                  {check.ok ? 'It can be applied.' : 'It cannot be applied yet.'}
                </p>
                <ul className="notes">
                  {check.notes.map((n) => (
                    <li key={`${n.path}:${n.message}`} className={`note ${n.level}`}>
                      {n.level === 'error' ? 'Error' : n.level === 'narrowed' ? 'Narrowed' : 'Warning'}:{' '}
                      <code>{n.path}</code> {n.message}
                    </li>
                  ))}
                </ul>
                {check.current && check.changes ? (
                  <>
                    <h3>Changes to version {check.current}</h3>
                    <ul className="notes">
                      {check.changes.length ? (
                        check.changes.map((c) => (
                          <li key={c.path}>
                            {c.change === 'added' ? '+' : c.change === 'removed' ? '−' : '~'} <code>{c.path}</code>
                          </li>
                        ))
                      ) : (
                        <li className="meta">No changes.</li>
                      )}
                    </ul>
                  </>
                ) : null}
              </>
            ) : (
              <p className="meta">Checking…</p>
            )}
            {editing ? (
              <ConfirmButton
                label="Save and apply"
                confirm={`Apply ${editing.project} version ${editing.version + 1}`}
                explain={`Replaces ${file} and applies it on this hub: members, rules and limits change for every agent of this team from their next task.`}
                disabled={busy || !check?.ok || !check.changes?.length}
                onConfirm={finish}
              />
            ) : (
              <>
                <label>
                  A goal for the lead (optional, posted as the first message)
                  <textarea rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />
                </label>
                <ConfirmButton
                  label="Start team"
                  confirm="Save and apply"
                  explain={`Writes ${file}, applies it on this hub as ${form.project} version 1${goal.trim() ? ', and posts the goal to the lead' : ''}.`}
                  disabled={busy || !check?.ok}
                  onConfirm={finish}
                />
              </>
            )}
          </div>
        </div>
      ) : null}

      <footer className="row-actions">
        <button type="button" disabled={step === 0 || busy} onClick={() => setStep(step - 1)}>
          Back
        </button>
        {step < STEPS.length - 1 ? (
          <button
            type="button"
            className="primary"
            disabled={!canNext || busy}
            onClick={() => (step === 0 && !editing ? draft() : setStep(step + 1))}
          >
            {step === 0 && !editing ? (busy ? 'Drafting…' : 'Next: draft from this hub') : 'Next'}
          </button>
        ) : null}
      </footer>
    </section>
  );
}

function blankMember(identity: string): MemberForm {
  return {
    name: identity,
    identity,
    kind: 'cli',
    vendor: '',
    agent: '',
    keyEnv: '',
    role: 'worker',
    write: false,
    tiers: [],
    skills: '',
    paths: '',
    rules: '',
  };
}

function AddTier({ onAdd }: { onAdd: (tier: string) => void }) {
  const [name, setName] = useState('');
  const valid = /^[a-z][a-z0-9-]{0,39}$/.test(name);
  return (
    <div className="row-actions left">
      <input
        placeholder="New tier, e.g. standard"
        value={name}
        onChange={(e) => setName(e.target.value.toLowerCase())}
      />
      <button
        type="button"
        disabled={!valid}
        onClick={() => {
          onAdd(name);
          setName('');
        }}
      >
        Add tier
      </button>
    </div>
  );
}
