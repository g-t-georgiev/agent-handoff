import { useRef, useState } from 'react';
import { importExport, linkProject, unlinkProject, type ProjectGroup } from './api.ts';

/** Header button that imports a claude.ai data export (one or more zips). */
export function ImportButton({ onImported }: { onImported: (message: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await importExport([...files]);
      onImported(
        `Imported the claude.ai export of ${result.exportDate}: ${result.conversations} conversations, ${result.projects} projects.`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <span className="import">
      <input
        ref={input}
        type="file"
        accept=".zip,application/zip"
        multiple
        hidden
        onChange={(e) => upload(e.target.files)}
      />
      <button
        type="button"
        disabled={busy}
        title="The zip from claude.ai Settings → Privacy → Export data"
        onClick={() => input.current?.click()}
      >
        {busy ? 'Importing…' : 'Import claude.ai export'}
      </button>
      {error ? <span className="error">{error}</span> : null}
    </span>
  );
}

/**
 * Link and Unlink for claude.ai Projects. A claude.ai project can be joined with a
 * local folder's project; a folder project lists what is linked into it.
 */
export function LinkControls(props: { project: ProjectGroup; folders: ProjectGroup[]; onChanged: () => void }) {
  const { project } = props;
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      props.onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isWebProject = project.key.startsWith('claude-ai:') || project.key.startsWith('chatgpt:');
  if (!isWebProject && !project.linked?.length) return null;

  return (
    <div className="links">
      {project.linked?.map((l) => (
        <p key={l.key} className="meta">
          Includes the claude.ai project <strong>{l.name}</strong>: its chats, instructions and documents.{' '}
          <button type="button" disabled={busy} onClick={() => run(() => unlinkProject(l.key))}>
            Unlink
          </button>
        </p>
      ))}
      {isWebProject ? (
        <div className="export">
          <label>
            Link to the local folder where this work happens
            <input
              list="link-folders"
              value={folder}
              placeholder="C:\Users\you\projects\racing-game"
              onChange={(e) => setFolder(e.target.value)}
            />
            <datalist id="link-folders">
              {props.folders.map((f) => (
                <option key={f.key} value={f.path} />
              ))}
            </datalist>
          </label>
          <button
            type="button"
            disabled={busy || !folder.trim()}
            onClick={() => run(() => linkProject(project.key, folder.trim()))}
          >
            Link
          </button>
          <p className="meta">
            Linking puts this project's chats, instructions and documents in the same handover as the folder's agent
            sessions.
          </p>
        </div>
      ) : null}
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}
