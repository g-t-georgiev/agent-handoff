import { useEffect, useState } from 'react';
import { createRoom, getRooms, type AppliedView, type RoomSummary } from './api.ts';
import { useExchangeEvents, usePolling } from './events.ts';
import { TeamRoom } from './TeamRoom.tsx';
import { TeamSetup, useSignIns } from './TeamSetup.tsx';
import { TeamWizard } from './TeamWizard.tsx';

const SETUP = '#setup';
const NEW_TEAM = '#new-team';
const SETTINGS = '#team-settings';

/** The Teams tab: team rooms (one per exchange channel) on the left, the open room or setup on the right. */
export function TeamsPanel() {
  const [rooms, setRooms] = useState<RoomSummary[]>();
  const [error, setError] = useState<string>();
  const signIns = useSignIns();
  const [selected, setSelected] = useState<string>();
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AppliedView>();
  const [back, setBack] = useState<string>();

  const load = () =>
    getRooms().then(
      (r) => {
        setRooms(r.rooms);
        setError(undefined);
        setSelected((current) => current ?? r.rooms[0]?.channel ?? SETUP);
      },
      (e: Error) => setError(e.message),
    );

  useEffect(() => {
    void load();
  }, []);
  // Room list counts change with every message and task; poll only while events are not live.
  const live = useExchangeEvents((event) => {
    if (event.type !== 'identities') void load();
  });
  usePolling(() => void load(), 15000, live);

  const create = (event: React.FormEvent) => {
    event.preventDefault();
    setCreating(true);
    createRoom(name.trim().toLowerCase()).then(
      (r) => {
        setCreating(false);
        setName('');
        setSelected(r.room.channel);
        void load();
      },
      (e: Error) => {
        setCreating(false);
        setError(e.message);
      },
    );
  };

  return (
    <main className="teams">
      <aside className="rooms" data-tour="rooms">
        <h2>Team rooms</h2>
        {error ? <p className="error">{error}</p> : null}
        {rooms ? (
          <ul>
            {rooms.map((r) => (
              <li key={r.channel}>
                <button
                  type="button"
                  className={selected === r.channel ? 'project selected' : 'project'}
                  onClick={() => setSelected(r.channel)}
                >
                  <span className="name">{r.channel}</span>
                  <span className="meta">
                    {r.openTasks} open · {r.working} in progress · {r.messages} message(s)
                  </span>
                </button>
              </li>
            ))}
            {!rooms.length ? <li className="meta">No rooms yet. Make the first one below.</li> : null}
          </ul>
        ) : (
          <p>Loading…</p>
        )}
        <button
          type="button"
          className={selected === NEW_TEAM ? 'project selected setup-link' : 'project setup-link'}
          data-tour="new-team"
          onClick={() => setSelected(NEW_TEAM)}
        >
          <span className="name">New team</span>
          <span className="meta">A project with members, rules, tiers and review</span>
        </button>
        <form className="room-create" onSubmit={create}>
          <input
            placeholder="New room, e.g. racing-game"
            value={name}
            pattern="[a-zA-Z0-9][a-zA-Z0-9\-]{0,39}"
            title="Letters, numbers and hyphens, up to 40"
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" disabled={creating || !name.trim()}>
            {creating ? 'Creating…' : 'Create'}
          </button>
        </form>
        <button
          type="button"
          className={selected === SETUP ? 'project selected setup-link' : 'project setup-link'}
          data-tour="team-setup"
          onClick={() => setSelected(SETUP)}
        >
          <span className="name">Team setup</span>
          <span className="meta">
            {signIns.pending.some((p) => !p.decision) ? (
              <span className="badge">
                {signIns.pending.filter((p) => !p.decision).length} sign-in request(s) waiting
              </span>
            ) : (
              'Identities, sign-ins, runner, tunnel'
            )}
          </span>
        </button>
      </aside>
      {selected === SETUP ? (
        <TeamSetup onChanged={() => void load()} />
      ) : selected === NEW_TEAM ? (
        <TeamWizard
          onDone={(channel) => {
            void load();
            setSelected(channel ?? rooms?.[0]?.channel ?? SETUP);
          }}
        />
      ) : selected === SETTINGS && editing ? (
        <TeamWizard
          key={`${editing.project}:${editing.version}`}
          editing={editing}
          onDone={() => {
            setEditing(undefined);
            setSelected(back ?? SETUP);
          }}
        />
      ) : selected ? (
        <TeamRoom
          key={selected}
          channel={selected}
          onEditTeam={(team) => {
            setEditing(team);
            setBack(selected);
            setSelected(SETTINGS);
          }}
        />
      ) : null}
    </main>
  );
}
