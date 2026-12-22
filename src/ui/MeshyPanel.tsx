// The Meshy tab: credits, tasks and a catalog export. The key stays in the
// MESHY_API_KEY environment variable of the process that runs `serve`.

import { useEffect, useState } from 'react';
import type { MeshyTaskSummary } from '../core/index.ts';
import { getMeshyBalance, getMeshyTasks, runMeshyExport } from './api.ts';

export function MeshyPanel() {
  const [balance, setBalance] = useState<number>();
  const [tasks, setTasks] = useState<MeshyTaskSummary[]>();
  const [error, setError] = useState<string>();
  const [out, setOut] = useState('meshy-export');
  const [since, setSince] = useState('');
  const [linksOnly, setLinksOnly] = useState(false);
  const [zip, setZip] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();

  const load = () => {
    setError(undefined);
    Promise.all([getMeshyBalance(), getMeshyTasks({ limit: 50 })]).then(
      ([b, t]) => {
        setBalance(b.balance);
        setTasks(t);
      },
      (e: Error) => setError(e.message),
    );
  };
  useEffect(load, []);

  const exportNow = async () => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      const result = await runMeshyExport({ out, linksOnly, zip, ...(since ? { since } : {}) });
      setDone(
        `Saved ${result.tasks} task(s) and ${result.downloaded} file(s) to ${result.outDir}${result.zip ? ` and ${result.zip}` : ''}.` +
          (result.problems.length ? ` ${result.problems.length} file(s) could not be saved; see CATALOG.md.` : ''),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="detail meshy" data-tour="meshy-panel">
      <h2>Meshy</h2>
      <p className="meta">
        Reads your Meshy account through its API with the key in the <code>MESHY_API_KEY</code> environment variable of
        the terminal that started this app. Listing and exporting are free; files of API tasks expire 3 days after the
        task finishes.
      </p>
      {error ? (
        <p className="error">
          {error}{' '}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      ) : null}
      {balance !== undefined ? <p>Credits left: {balance}</p> : null}
      <div className="export">
        <label>
          Output folder
          <input value={out} onChange={(e) => setOut(e.target.value)} />
        </label>
        <label>
          Since (optional date)
          <input value={since} placeholder="2026-12-01" onChange={(e) => setSince(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={linksOnly} onChange={(e) => setLinksOnly(e.target.checked)} />
          Links only (no downloads)
        </label>
        <label className="check">
          <input type="checkbox" checked={zip} onChange={(e) => setZip(e.target.checked)} />
          Also make a .zip
        </label>
        <button type="button" disabled={busy} onClick={exportNow}>
          {busy ? 'Exporting…' : 'Export catalog'}
        </button>
      </div>
      {done ? <p className="done">{done}</p> : null}
      <p className="meta">
        To create models or bring a model into Meshy, which spends credits, use the command line: it previews the credit
        cost first and waits for Meshy to finish. <code>agent-handoff meshy upload car.glb</code>, or{' '}
        <code>agent-handoff meshy run meshy-requests.json</code> (an agent writes that spec with the{' '}
        <code>meshy_brief</code> MCP prompt).
      </p>
      {tasks ? (
        tasks.length ? (
          <table className="tasks">
            <thead>
              <tr>
                <th>Created</th>
                <th>Type</th>
                <th>Status</th>
                <th>Prompt</th>
                <th>Formats</th>
                <th>Files until</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => (
                <tr key={t.id}>
                  <td>{t.createdAt?.slice(0, 16).replace('T', ' ')}</td>
                  <td>{t.type}</td>
                  <td>{t.status}</td>
                  <td>{t.prompt ?? t.id}</td>
                  <td>{t.formats.join(', ')}</td>
                  <td>{t.expiresAt?.slice(0, 16).replace('T', ' ') ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p>No tasks yet.</p>
        )
      ) : null}
    </section>
  );
}
