import { useState } from 'react';
import { addToGroup, deleteGroup, removeFromGroup, type ProjectGroup } from './api.ts';

const GROUP_PREFIX = 'group:';
const HISTORY = /^(reference|deprecated|archive|archived|legacy|old)\b/i;

/**
 * Project groups: one project made of several folders. On a group it lists the
 * folders with their roles and lets you add, remove or delete; on a folder's
 * project it offers "Add to a group".
 */
export function GroupControls(props: {
  project: ProjectGroup;
  groups: ProjectGroup[];
  onChanged: (selectKey?: string) => void;
}) {
  const { project } = props;
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const run = async (action: () => Promise<unknown>, selectKey?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setFolder('');
      setRole('');
      props.onChanged(selectKey);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const groupName = project.key.startsWith(GROUP_PREFIX) ? project.key.slice(GROUP_PREFIX.length) : undefined;
  const withRole = (path: string) => (role.trim() ? { path, role: role.trim() } : { path });

  if (groupName) {
    return (
      <div className="links">
        <table className="folders">
          <thead>
            <tr>
              <th>Folder</th>
              <th>Role</th>
              <th>Sessions</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {project.folders?.map((f) => (
              <tr key={f.path}>
                <td className="path">{f.path}</td>
                <td>
                  {f.role ?? ''}
                  {HISTORY.test(f.role ?? '') ? ' (history only)' : ''}
                </td>
                <td>{f.sessions}</td>
                <td>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run(() => removeFromGroup(groupName, [f.path]), project.key)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="export">
          <label>
            Add a folder
            <input
              value={folder}
              placeholder="C:\Users\you\projects\game-engine"
              onChange={(e) => setFolder(e.target.value)}
            />
          </label>
          <label>
            Role
            <input value={role} placeholder="core, unreal, reference…" onChange={(e) => setRole(e.target.value)} />
          </label>
          <button
            type="button"
            disabled={busy || !folder.trim()}
            onClick={() => run(() => addToGroup(groupName, [withRole(folder.trim())]), project.key)}
          >
            Add
          </button>
          <button type="button" disabled={busy} onClick={() => run(() => deleteGroup(groupName))}>
            Delete group
          </button>
        </div>
        {error ? <p className="error">{error}</p> : null}
      </div>
    );
  }

  const isWebProject = ['claude-ai:', 'chatgpt:', 'gemini-web:'].some((p) => project.key.startsWith(p));
  if (!project.path || isWebProject) return null;
  return (
    <div className="links">
      <div className="export">
        <label>
          Add this folder to a group
          <input list="group-names" value={name} placeholder="My game" onChange={(e) => setName(e.target.value)} />
          <datalist id="group-names">
            {props.groups.map((g) => (
              <option key={g.key} value={g.name} />
            ))}
          </datalist>
        </label>
        <label>
          Role
          <input value={role} placeholder="core, unreal, reference…" onChange={(e) => setRole(e.target.value)} />
        </label>
        <button
          type="button"
          disabled={busy || !name.trim()}
          onClick={() => run(() => addToGroup(name.trim(), [withRole(project.path!)]), `${GROUP_PREFIX}${name.trim()}`)}
        >
          Add to group
        </button>
        <p className="meta">
          A group joins several folders (repositories) into one project, so their sessions and notes export as one
          handover.
        </p>
      </div>
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}
