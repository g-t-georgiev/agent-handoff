import { useEffect, useState } from 'react';
import { addMcp, getMcp, installSelfMcp, type AgentInfo, type McpAddResult, type McpConfigState } from './api.ts';

const SELF = 'agent-handoff';
const PRESETS = [
  { label: 'agent-handoff (this tool: projects, sessions, handovers)', name: SELF, url: '' },
  { label: 'Meshy (3D generation)', name: 'meshy', url: 'https://mcp.meshy.ai/mcp' },
];

/**
 * Shows each agent's MCP servers and adds a server to chosen agents, preview first:
 * a remote one by URL, or agent-handoff's own local server.
 */
export function McpPanel({ agents, onChanged }: { agents: AgentInfo[]; onChanged?: () => void }) {
  const clients = agents.filter((a) => a.installed && a.mcpClient);
  const [states, setStates] = useState<McpConfigState[]>();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<McpAddResult>();
  const [done, setDone] = useState<McpAddResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const self = name === SELF && !url;

  const load = () => {
    getMcp().then(setStates, (e: Error) => setError(e.message));
  };
  useEffect(load, []);
  useEffect(() => setChosen(new Set(clients.map((a) => a.id))), [agents]);

  const reset = () => {
    setPreview(undefined);
    setDone(undefined);
    setError(undefined);
  };

  const run = async (apply: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      const agentIds = [...chosen];
      const result = self
        ? await installSelfMcp({ agents: agentIds, apply })
        : await addMcp({ spec: { name, transport: 'http', url }, agents: agentIds, apply });
      if (apply) {
        setDone(result);
        setPreview(undefined);
        load();
        onChanged?.();
      } else {
        setPreview(result);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) => {
    reset();
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const writable = preview?.changes.some((c) => ['add', 'create', 'update', 'remove'].includes(c.status));

  return (
    <section className="detail mcp" data-tour="mcp-panel">
      <h2>MCP servers per agent</h2>
      {states ? (
        <ul className="mcp-states">
          {states.map((s) => (
            <li key={`${s.agent}:${s.path}`}>
              <span className="name">{s.agentName}</span>
              <span className={s.error ? 'error' : 'meta'}>
                {s.error ?? (s.servers.length ? s.servers.join(', ') : 'none')}
              </span>
              <span className="path">{s.path}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">Loading…</p>
      )}

      <h2>Add a server</h2>
      <div className="export">
        <label>
          Preset
          <select
            value=""
            onChange={(e) => {
              const preset = PRESETS.find((p) => p.name === e.target.value);
              if (preset) {
                setName(preset.name);
                setUrl(preset.url);
                reset();
              }
            }}
          >
            <option value="">Choose…</option>
            {PRESETS.map((p) => (
              <option key={p.name} value={p.name}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              reset();
            }}
          />
        </label>
        <label>
          URL
          <input
            value={url}
            placeholder={self ? 'Runs locally, no URL needed' : 'https://…'}
            onChange={(e) => {
              setUrl(e.target.value);
              reset();
            }}
          />
        </label>
      </div>
      <fieldset className="agents-pick">
        <legend>Add to</legend>
        {clients.length === 0 ? <p className="empty">No MCP client agents found.</p> : null}
        {clients.map((a) => (
          <label key={a.id} className="check">
            <input type="checkbox" checked={chosen.has(a.id)} onChange={() => toggle(a.id)} />
            {a.name}
          </label>
        ))}
      </fieldset>
      <div className="export actions">
        <button
          type="button"
          disabled={busy || !name || (!url && !self) || chosen.size === 0}
          onClick={() => run(false)}
        >
          Preview changes
        </button>
        {writable ? (
          <button type="button" disabled={busy} onClick={() => run(true)}>
            Apply
          </button>
        ) : null}
      </div>
      {error ? <p className="error">{error}</p> : null}
      {(done ?? preview)?.changes.map((c) => (
        <p key={`${c.agent}:${c.path}`} className={c.status === 'error' ? 'error' : 'meta'}>
          <strong>{c.agentName}</strong> · {c.status}: {c.message} {c.path ? <code>{c.path}</code> : null}
        </p>
      ))}
      {done ? (
        <p className="done">
          Wrote {done.result?.written.length ?? 0} file(s), each backed up first. Restart the agents to load the server,
          then sign in to it from the agent if it asks.
        </p>
      ) : null}
    </section>
  );
}
