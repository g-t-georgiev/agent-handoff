import { useEffect, useMemo, useState } from 'react';
import {
  getAgents,
  getProjects,
  getSession,
  runExport,
  type AgentInfo,
  type ExportResult,
  type ProjectGroup,
  type SessionDetail,
} from './api.ts';
import { McpPanel } from './McpPanel.tsx';

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : 'unknown';
}

/** Installed agents as chips; the rest are listed dimmed so it is clear what was looked for. */
function AgentBar({ agents }: { agents: AgentInfo[] }) {
  return (
    <ul className="agents" aria-label="Agents">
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

function ExportPanel({ project, chosen }: { project: ProjectGroup; chosen: Set<string> }) {
  const [outDir, setOutDir] = useState('handoff-output');
  const [redact, setRedact] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExportResult>();
  const [error, setError] = useState<string>();

  const exportNow = async () => {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const all = chosen.size === 0 || chosen.size === project.sessions.length;
      setResult(
        await runExport({
          projectKeys: [project.key],
          ...(all ? {} : { sessionIds: [...chosen] }),
          outDir,
          redact,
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
    <div className="export">
      <label>
        Output folder
        <input value={outDir} onChange={(e) => setOutDir(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} />
        Redact likely secrets
      </label>
      <button type="button" disabled={busy} onClick={exportNow}>
        {busy ? 'Exporting…' : `Export ${count} session${count === 1 ? '' : 's'}`}
      </button>
      {error ? <p className="error">{error}</p> : null}
      {result?.projects.map((p) => (
        <p key={p.key} className="done">
          Wrote {p.files.length} files to <code>{p.dir}</code>
        </p>
      ))}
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
  // The view lives in the URL hash so a reload or a bookmark keeps it.
  const [view, setViewState] = useState<'sessions' | 'mcp'>(() => (location.hash === '#mcp' ? 'mcp' : 'sessions'));
  const setView = (next: 'sessions' | 'mcp') => {
    setViewState(next);
    history.replaceState(null, '', next === 'mcp' ? '#mcp' : '#');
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
  };
  useEffect(load, []);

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
          <button type="button" className={view === 'mcp' ? 'active' : ''} onClick={() => setView('mcp')}>
            MCP servers
          </button>
        </nav>
        <button type="button" onClick={load}>
          Rescan
        </button>
      </header>
      <AgentBar agents={agents} />
      {error ? <p className="error">Could not reach the local API: {error}</p> : null}
      {view === 'mcp' ? <McpPanel agents={agents} /> : null}
      {view === 'sessions' ? (
        <main className="layout">
          <aside>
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
