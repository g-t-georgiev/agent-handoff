import { useState } from 'react';
import { installSelfMcp, uninstallSelfMcp, type McpAddResult, type McpChange, type McpConnection } from './api.ts';

type Action = 'connect' | 'disconnect';

const STATE_LABEL: Record<McpConnection['state'], string> = {
  connected: 'Connected',
  stale: 'Needs repair',
  'not-connected': 'Not connected',
  unsupported: 'Not supported',
  error: 'Unreadable config',
};

const writes = (c: McpChange) => ['add', 'create', 'update', 'remove'].includes(c.status) && c.after !== undefined;

/** One agent's preview: what the dry run says will change, with Confirm and Cancel. */
function Preview(props: {
  action: Action;
  plan: McpAddResult;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const writable = props.plan.changes.some(writes);
  return (
    <div className="preview" role="region" aria-label="Preview of the change">
      {props.plan.changes.map((c) => (
        <div key={`${c.agent}:${c.path}`}>
          <p className={c.status === 'error' ? 'error' : 'meta'}>
            {c.message} {c.path ? <code>{c.path}</code> : null}
          </p>
          {c.snippet ? <pre className={c.status === 'remove' ? 'snippet removed' : 'snippet'}>{c.snippet}</pre> : null}
        </div>
      ))}
      <p className="meta">
        {writable
          ? 'The file is backed up next to itself before it is changed. Restart the agent afterwards.'
          : 'Nothing to change.'}
      </p>
      <div className="row-actions">
        {writable ? (
          <button type="button" className="primary" disabled={props.busy} onClick={props.onConfirm}>
            {props.busy ? 'Applying…' : props.action === 'connect' ? 'Confirm connect' : 'Confirm disconnect'}
          </button>
        ) : null}
        <button type="button" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * One row per installed MCP client, showing whether it can start agent-handoff's
 * MCP server, with Connect / Repair / Disconnect. Every button runs a dry run first
 * and writes only after Confirm.
 */
export function AgentsPanel(props: { connections?: McpConnection[]; error?: string; onChanged: () => void }) {
  const [open, setOpen] = useState<{ agent: string; action: Action; plan: McpAddResult }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();

  const run = (action: Action, agent: string, apply: boolean) =>
    (action === 'connect' ? installSelfMcp : uninstallSelfMcp)({ agents: [agent], apply });

  const preview = async (agent: string, action: Action) => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      setOpen({ agent, action, plan: await run(action, agent, false) });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!open) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await run(open.action, open.agent, true);
      const backups = result.result?.written.filter((w) => w.backup).length ?? 0;
      setDone(
        `${open.action === 'connect' ? 'Connected' : 'Disconnected'}. Wrote ${result.result?.written.length ?? 0} file(s)` +
          `${backups ? `, ${backups} backed up first` : ''}. Restart the agent to pick up the change.`,
      );
      setOpen(undefined);
      props.onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="detail agents-panel" data-tour="agents-panel">
      <h2>Agents that can use agent-handoff</h2>
      <p className="meta">
        Connecting adds an <code>agent-handoff</code> entry to the agent's MCP config, so the agent can list your
        projects and read and write handovers. Nothing is changed until you confirm, and you can disconnect at any time.
      </p>
      {props.error ? <p className="error">{props.error}</p> : null}
      {!props.connections && !props.error ? <p className="empty">Loading…</p> : null}
      {props.connections?.length === 0 ? (
        <p className="empty">No MCP client agents were found on this computer.</p>
      ) : null}
      <ul className="connections">
        {props.connections?.map((c) => {
          const isOpen = open?.agent === c.agent;
          const actions: Array<[Action, string]> =
            c.state === 'connected'
              ? [['disconnect', 'Disconnect']]
              : c.state === 'stale'
                ? [
                    ['connect', 'Repair'],
                    ['disconnect', 'Disconnect'],
                  ]
                : c.state === 'not-connected'
                  ? [['connect', 'Connect']]
                  : [];
          return (
            <li key={c.agent}>
              <div className="connection">
                <span className="name">{c.agentName}</span>
                <span className={`state ${c.state}`}>{STATE_LABEL[c.state]}</span>
                <span className="row-actions">
                  {actions.map(([action, label]) => (
                    <button
                      key={action}
                      type="button"
                      className={action === 'connect' ? 'primary' : undefined}
                      disabled={busy}
                      onClick={() => preview(c.agent, action)}
                    >
                      {label}
                    </button>
                  ))}
                </span>
                <span className="path">{c.path}</span>
                {c.state === 'error' || c.state === 'unsupported' || c.state === 'stale' ? (
                  <span className={c.state === 'error' ? 'error' : 'meta'}>{c.message}</span>
                ) : null}
              </div>
              {isOpen ? (
                <Preview
                  action={open.action}
                  plan={open.plan}
                  busy={busy}
                  onConfirm={confirm}
                  onCancel={() => setOpen(undefined)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {error ? <p className="error">{error}</p> : null}
      {done ? <p className="done">{done}</p> : null}
    </section>
  );
}
