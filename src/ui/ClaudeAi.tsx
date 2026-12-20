import { useRef, useState } from 'react';
import { importExport, linkProject, unlinkProject, type ProjectGroup } from './api.ts';

/** Header button that imports a data export: claude.ai, ChatGPT or a Google Takeout of the Gemini app (one or more zips). */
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
        result.source === 'chatgpt'
          ? `Imported the ChatGPT export of ${result.exportDate}: ${result.conversations} conversations.`
          : result.source === 'gemini-web'
            ? `Imported the Gemini app's Takeout of ${result.exportDate}: about ${result.conversations} conversations (best effort).`
            : `Imported the claude.ai export of ${result.exportDate}: ${result.conversations} conversations, ${result.projects} projects.`,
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
        title="A zip from claude.ai (Settings → Privacy → Export data), ChatGPT (Settings → Data controls → Export data) or Google Takeout (My Activity → Gemini Apps)"
        onClick={() => input.current?.click()}
      >
        {busy ? 'Importing…' : 'Import an export'}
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

  const isWebProject = ['claude-ai:', 'chatgpt:', 'gemini-web:'].some((p) => project.key.startsWith(p));
  if (!isWebProject && !project.linked?.length) return null;

  return (
    <div className="links">
      {project.linked?.map((l) => (
        <p key={l.key} className="meta">
          Includes the web project <strong>{l.name}</strong>: its chats, instructions and documents.{' '}
          <button type="button" disabled={busy} onClick={() => run(() => unlinkProject(l.key))}>
            Unlink
          </button>
        </p>
      ))}
      {isWebProject ? (
        <div className="export">
          <label>
            Link to the local folder (or group:&lt;name&gt;) where this work happens
            <input
              list="link-folders"
              value={folder}
              placeholder="C:\Users\you\projects\racing-game"
              onChange={(e) => setFolder(e.target.value)}
            />
            <datalist id="link-folders">
              {props.folders.map((f) => (
                <option key={f.key} value={f.folders ? f.key : f.path} />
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
