import { useEffect, useMemo, useState } from 'react';
import {
  getAgents,
  getMcpStatus,
  getProjects,
  getPrompt,
  getSession,
  prepareBundle,
  runExport,
  type AgentInfo,
  type ExportResult,
  type McpConnection,
  type ProjectGroup,
  type SessionDetail,
} from './api.ts';
import { AgentsPanel } from './AgentsPanel.tsx';
import { ImportButton, LinkControls } from './ClaudeAi.tsx';
import { GroupControls } from './GroupControls.tsx';
import { MeshyPanel } from './MeshyPanel.tsx';
import { McpPanel } from './McpPanel.tsx';
import { TeamsPanel } from './TeamsPanel.tsx';
import { Tour } from './Tour.tsx';
import { TOUR_KEY } from './tour.ts';

type View = 'sessions' | 'teams' | 'agents' | 'mcp' | 'meshy';
const VIEWS: readonly View[] = ['sessions', 'teams', 'agents', 'mcp', 'meshy'];
const BANNER_KEY = 'agent-handoff:connect-banner-dismissed';

function viewFromHash(): View {
  const hash = location.hash.slice(1);
  return VIEWS.includes(hash as View) ? (hash as View) : 'sessions';
}

/** First-run suggestion to connect the agents found. Dismissal is remembered in localStorage. */
function ConnectBanner(props: { count: number; onOpen: () => void }) {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(BANNER_KEY) === '1');
  if (dismissed || props.count === 0) return null;
  const dismiss = () => {
    localStorage.setItem(BANNER_KEY, '1');
    setDismissed(true);
  };
  return (
    <div className="banner" role="status">
      <span>
        agent-handoff found {props.count} agent{props.count === 1 ? '' : 's'}. Connect them so they can read your
        projects?
      </span>
      <button type="button" className="primary" onClick={props.onOpen}>
        Review agents
      </button>
      <button type="button" aria-label="Dismiss" onClick={dismiss}>
        Not now
      </button>
    </div>
  );
}

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : 'unknown';
}

/** Installed agents as chips; the rest are listed dimmed so it is clear what was looked for. */
function AgentBar({ agents }: { agents: AgentInfo[] }) {
  return (
    <ul className="agents" aria-label="Agents" data-tour="agent-bar">
      {agents.map((a) => (
        <li
          key={a.id}
          className={a.installed ? 'agent installed' : 'agent'}
          title={a.installed ? a.foundPaths.join('\n') : (a.notes ?? 'Not found')}
        >
          {a.name}
          {a.installed && a.sessionsSupported ? <span className="badge">sessions</span> : null}
        </li>
      ))}
    </ul>
  );
}

function ProjectList(props: { projects: ProjectGroup[]; selected?: string; onSelect: (key: string) => void }) {
  if (props.projects.length === 0) return <p className="empty">No sessions found on this machine.</p>;
  return (
    <ul className="projects">
      {props.projects.map((p) => (
        <li key={p.key}>
          <button
            type="button"
            className={p.key === props.selected ? 'project selected' : 'project'}
            onClick={() => props.onSelect(p.key)}
          >
            <span className="name">{p.name}</span>
            <span className="meta">
              {p.sessions.length} sessions · {p.agents.join(', ')}
            </span>
            <span className="path">{p.path ?? p.key}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function SessionPreview({ id }: { id: string }) {
  const [session, setSession] = useState<SessionDetail>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    setSession(undefined);
    setError(undefined);
    getSession(id).then(setSession, (e: Error) => setError(e.message));
  }, [id]);
  if (error) return <p className="error">{error}</p>;
  if (!session) return <p className="empty">Loading…</p>;
  return (
    <article className="transcript">
      <h3>{session.title}</h3>
      <p className="meta">
        {session.gitBranch ? `${session.gitBranch} · ` : ''}
        {formatDate(session.startedAt)} → {formatDate(session.updatedAt)}
      </p>
      {session.messages.map((m, i) => (
        <section key={i} className={`message ${m.role}`}>
          <header>{m.role}</header>
          {m.text ? <p>{m.text}</p> : null}
          {m.toolCalls?.length ? <p className="tools">Tools: {m.toolCalls.join(', ')}</p> : null}
        </section>
      ))}
    </article>
  );
}

/** Copies a paste-ready handover prompt for any agent's coordinator or thread. */
function CopyPrompt({ kind, label }: { kind: 'coordinator' | 'thread'; label: string }) {
  const [state, setState] = useState<string>();
  const copy = async () => {
    try {
      const { prompt } = await getPrompt(kind);
      await navigator.clipboard.writeText(prompt);
      setState('Copied');
    } catch (e) {
      setState((e as Error).message);
    }
  };
  return (
    <button type="button" onClick={copy} title="Paste it into the coordinator or thread session">
      {state ?? label}
    </button>
  );
}

function ExportPanel({ project, chosen }: { project: ProjectGroup; chosen: Set<string> }) {
  const [outDir, setOutDir] = useState('handoff-output');
  const [redact, setRedact] = useState(true);
  const [raw, setRaw] = useState(false);
  const [config, setConfig] = useState(false);
  const [userConfig, setUserConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExportResult>();
  const [error, setError] = useState<string>();
  const [prepared, setPrepared] = useState<string>();

  const [target, setTarget] = useState<string>('claude-ai');
  const [projectFolder, setProjectFolder] = useState('');
  const [zip, setZip] = useState(false);
  const uploadTarget = ['claude-ai', 'claude-desktop', 'chatgpt', 'gemini-web'].includes(target);

  const prepare = async (dir: string, apply = false) => {
    setBusy(true);
    setError(undefined);
    try {
      const done = await prepareBundle(
        uploadTarget
          ? {
              bundle: dir,
              target,
              // A fresh folder each time, so a second click never trips over the first one.
              out: `${dir}-${target}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`,
              zip,
            }
          : { bundle: dir, target, out: projectFolder, apply, sessions: raw, memory: raw, config, userConfig },
      );
      const blank = done.handoverIsTemplate
        ? ' The handover still has TO FILL sections: fill them first for the best start.'
        : '';
      if (done.kind === 'upload') {
        setPrepared(
          `Wrote ${done.files.length} files to ${done.outDir}${done.zip ? ` and ${done.zip}` : ''}. Follow HOW_TO_IMPORT.md there.${blank}`,
        );
      } else {
        const lines = done.changes.map((c) => `${c.action}: ${c.message}`).join(' · ');
        setPrepared(`${done.applied ? 'Done' : 'Preview, nothing written'}: ${lines}${blank}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const exportNow = async () => {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    setPrepared(undefined);
    try {
      const all = chosen.size === 0 || chosen.size === project.sessions.length;
      setResult(
        await runExport({
          projectKeys: [project.key],
          zip,
          ...(all ? {} : { sessionIds: [...chosen] }),
          outDir,
          redact,
          raw,
          config,
          userConfig,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const count = chosen.size || project.sessions.length;
  return (
    <div className="export" data-tour="export">
      <label>
        Output folder
        <input value={outDir} onChange={(e) => setOutDir(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} />
        Redact likely secrets
      </label>
      <label
        className="check"
        title="Original transcripts (JSONL), subagent transcripts and memory files, so Claude Code can resume the sessions elsewhere"
      >
        <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} />
        Include Claude Code transcripts and memory
      </label>
      <label
        className="check"
        title="CLAUDE.md, .claude/ (settings, rules, skills, agents, commands) and .mcp.json. Never CLAUDE.local.md, settings.local.json or .env"
      >
        <input type="checkbox" checked={config} onChange={(e) => setConfig(e.target.checked)} />
        Include the project's Claude configuration
      </label>
      <label className="check" title="~/.claude: CLAUDE.md, rules, skills, agents and commands">
        <input type="checkbox" checked={userConfig} onChange={(e) => setUserConfig(e.target.checked)} />
        Include my user-level Claude configuration
      </label>
      <label className="check" title="Also write each bundle as one .zip file, and the prepared folder too">
        <input type="checkbox" checked={zip} onChange={(e) => setZip(e.target.checked)} />
        Also make a .zip
      </label>
      <button type="button" disabled={busy} onClick={exportNow}>
        {busy ? 'Exporting…' : `Export ${count} session${count === 1 ? '' : 's'}`}
      </button>
      {error ? <p className="error">{error}</p> : null}
      {result ? (
        <div className="prepare">
          <label>
            Prepare for
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="claude-ai">a claude.ai Project</option>
              <option value="claude-desktop">a Project in the Claude desktop app</option>
              <option value="claude-code">Claude Code in a project folder</option>
              <option value="chatgpt">a ChatGPT project or custom GPT</option>
              <option value="gemini-web">a Gemini Gem or NotebookLM</option>
              <option value="codex">Codex, Cursor or Copilot (AGENTS.md)</option>
              <option value="gemini-cli">Gemini CLI (GEMINI.md)</option>
            </select>
          </label>
          {uploadTarget ? null : (
            <label>
              Project folder
              <input value={projectFolder} onChange={(e) => setProjectFolder(e.target.value)} />
            </label>
          )}
        </div>
      ) : null}
      {result?.projects.map((p) => (
        <div key={p.key}>
          <p className="done">
            Start with <code>PROJECT_HANDOVER/START_HERE.md</code>; <code>MIGRATION_VERIFICATION.md</code> lists what is
            filled and what is missing.{' '}
            {p.toFill ? (
              <>
                {p.toFill} section(s) still say TO FILL. Fill them on this computer with{' '}
                <code>agent-handoff handover fill "{p.dir}"</code>, or paste a prompt into any agent (Claude, ChatGPT,
                Gemini, Codex...) and bring its files back with <code>agent-handoff handover import</code>:{' '}
                <CopyPrompt kind="coordinator" label="Copy the coordinator prompt" />{' '}
                <CopyPrompt kind="thread" label="Copy the thread prompt" />
              </>
            ) : (
              'Every section is filled in.'
            )}
            {p.secretsLeft ? (
              <strong> The secret check still found {p.secretsLeft} likely secret(s): review before sharing.</strong>
            ) : null}
          </p>
          <p className="done">
            Wrote {p.files.length} files to <code>{p.dir}</code>
            {p.zip ? (
              <>
                {' '}
                and <code>{p.zip}</code>
              </>
            ) : null}{' '}
            {uploadTarget ? (
              <button type="button" disabled={busy} onClick={() => prepare(p.dir)}>
                Prepare
              </button>
            ) : (
              <>
                <button type="button" disabled={busy || !projectFolder} onClick={() => prepare(p.dir)}>
                  Preview
                </button>{' '}
                <button type="button" disabled={busy || !projectFolder} onClick={() => prepare(p.dir, true)}>
                  Apply
                </button>
              </>
            )}
          </p>
        </div>
      ))}
      {prepared ? <p className="done">{prepared}</p> : null}
    </div>
  );
}

/** The whole UI: agents on top, projects on the left, sessions and export on the right. */
export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [projects, setProjects] = useState<ProjectGroup[]>();
  const [error, setError] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [connections, setConnections] = useState<McpConnection[]>();
  const [statusError, setStatusError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // The view lives in the URL hash so a reload or a bookmark keeps it.
  const [view, setViewState] = useState<View>(viewFromHash);
  // The tour starts by itself the first time; the ? button starts it again.
  const [touring, setTouring] = useState(() => localStorage.getItem(TOUR_KEY) !== 'done');
  const endTour = () => {
    localStorage.setItem(TOUR_KEY, 'done');
    setTouring(false);
  };
  const setView = (next: View) => {
    setViewState(next);
    history.replaceState(null, '', next === 'sessions' ? '#' : `#${next}`);
  };

  const loadStatus = () => {
    setStatusError(undefined);
    getMcpStatus().then(setConnections, (e: Error) => setStatusError(e.message));
  };

  const load = () => {
    setError(undefined);
    Promise.all([getAgents(), getProjects()]).then(
      ([a, p]) => {
        setAgents(a);
        setProjects(p);
        setSelectedKey((current) => current ?? p[0]?.key);
      },
      (e: Error) => setError(e.message),
    );
    loadStatus();
  };
  useEffect(load, []);
  const connectable = connections?.filter((c) => c.state === 'not-connected' || c.state === 'stale').length ?? 0;

  const project = useMemo(() => projects?.find((p) => p.key === selectedKey), [projects, selectedKey]);

  const selectProject = (key: string) => {
    setSelectedKey(key);
    setPreviewId(undefined);
    setChosen(new Set());
  };

  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="app">
      <header className="top">
        <h1>agent-handoff</h1>
        <nav className="tabs">
          <button type="button" className={view === 'sessions' ? 'active' : ''} onClick={() => setView('sessions')}>
            Sessions
          </button>
          <button type="button" className={view === 'teams' ? 'active' : ''} onClick={() => setView('teams')}>
            Teams
          </button>
          <button type="button" className={view === 'agents' ? 'active' : ''} onClick={() => setView('agents')}>
            Agents
          </button>
          <button type="button" className={view === 'mcp' ? 'active' : ''} onClick={() => setView('mcp')}>
            MCP servers
          </button>
          <button type="button" className={view === 'meshy' ? 'active' : ''} onClick={() => setView('meshy')}>
            Meshy
          </button>
        </nav>
        <span className="top-actions" data-tour="import">
          <ImportButton
            onImported={(message) => {
              setNotice(message);
              load();
            }}
          />
          <button type="button" onClick={load}>
            Rescan
          </button>
        </span>
        <button
          type="button"
          className="tour-button"
          data-tour="tour-button"
          aria-label="Show the tour of the app"
          title="Show the tour of the app"
          onClick={() => setTouring(true)}
        >
          ?
        </button>
      </header>
      {touring ? <Tour view={view} setView={setView} onClose={endTour} /> : null}
      <AgentBar agents={agents} />
      {view !== 'agents' ? <ConnectBanner count={connectable} onOpen={() => setView('agents')} /> : null}
      {error ? <p className="error">Could not reach the local API: {error}</p> : null}
      {notice ? <p className="done">{notice}</p> : null}
      {view === 'agents' ? <AgentsPanel connections={connections} error={statusError} onChanged={loadStatus} /> : null}
      {view === 'mcp' ? <McpPanel agents={agents} onChanged={loadStatus} /> : null}
      {view === 'meshy' ? <MeshyPanel /> : null}
      {view === 'teams' ? <TeamsPanel /> : null}
      {view === 'sessions' ? (
        <main className="layout">
          <aside data-tour="projects">
            <h2>Projects</h2>
            {projects ? (
              <ProjectList projects={projects} selected={selectedKey} onSelect={selectProject} />
            ) : (
              <p>Scanning…</p>
            )}
          </aside>
          {project ? (
            <section className="detail">
              <h2>{project.name}</h2>
              <LinkControls
                project={project}
                folders={projects?.filter((p) => p.path) ?? []}
                onChanged={() => {
                  setSelectedKey(undefined);
                  load();
                }}
              />
              <GroupControls
                project={project}
                groups={projects?.filter((p) => p.folders) ?? []}
                onChanged={(key) => {
                  setSelectedKey(key);
                  load();
                }}
              />
              <ExportPanel project={project} chosen={chosen} />
              {project.notes.length ? (
                <p className="meta">Notes: {project.notes.map((n) => n.name).join(', ')}</p>
              ) : null}
              <ul className="sessions">
                {project.sessions.map((s) => (
                  <li key={s.id} className={s.id === previewId ? 'selected' : undefined}>
                    <input
                      type="checkbox"
                      aria-label={`Include ${s.title}`}
                      checked={chosen.has(s.id)}
                      onChange={() => toggle(s.id)}
                    />
                    <button type="button" onClick={() => setPreviewId(s.id)}>
                      <span className="name">{s.title}</span>
                      <span className="meta">
                        {formatDate(s.updatedAt)} · {s.messageCount} messages
                        {s.gitBranch ? ` · ${s.gitBranch}` : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {previewId ? <SessionPreview id={previewId} /> : null}
            </section>
          ) : null}
        </main>
      ) : null}
    </div>
  );
}
