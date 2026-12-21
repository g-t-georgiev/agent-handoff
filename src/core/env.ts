import os from 'node:os';
import path from 'node:path';

/**
 * Where to look for agent data. Everything that touches the user's machine goes
 * through this, so tests and the `--home` flag can point the tool at a fixture.
 */
export interface Environment {
  homeDir: string;
  platform: NodeJS.Platform;
  /** Roaming app data on Windows, Application Support on macOS, XDG config on Linux. */
  appDataDir: string;
  /** Local (non-roaming) app data. Same as appDataDir outside Windows. */
  localAppDataDir: string;
  /** Claude Code's config directory: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  claudeDir: string;
  /**
   * agent-handoff's own data: imported exports, project links, the exchange, identities
   * and the live link's sign-ins. `AGENT_HANDOFF_DATA_DIR`, else `~/.agent-handoff`.
   */
  dataDir: string;
}

/** Names the folder for agent-handoff's own data, e.g. a persistent volume on a hosted hub. */
export const DATA_DIR_ENV = 'AGENT_HANDOFF_DATA_DIR';

/** Overrides accepted by {@link resolveEnvironment}. */
export interface EnvironmentOptions {
  homeDir?: string;
  claudeDir?: string;
  /** agent-handoff's own data folder; wins over `AGENT_HANDOFF_DATA_DIR`. */
  dataDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

/**
 * Builds the environment from the real machine, with overrides. When `homeDir`
 * is overridden, every other directory is derived from it instead of the real
 * environment variables, so a fixture home stays self-contained.
 */
export function resolveEnvironment(options: EnvironmentOptions = {}): Environment {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeOverridden = options.homeDir !== undefined;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());

  let appDataDir: string;
  let localAppDataDir: string;
  if (platform === 'win32') {
    appDataDir = (!homeOverridden && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    localAppDataDir = (!homeOverridden && env.LOCALAPPDATA) || path.join(homeDir, 'AppData', 'Local');
  } else if (platform === 'darwin') {
    appDataDir = path.join(homeDir, 'Library', 'Application Support');
    localAppDataDir = appDataDir;
  } else {
    appDataDir = (!homeOverridden && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
    localAppDataDir = appDataDir;
  }

  const claudeDir = path.resolve(
    options.claudeDir ?? ((!homeOverridden && env.CLAUDE_CONFIG_DIR) || path.join(homeDir, '.claude')),
  );

  // Like the other variables, AGENT_HANDOFF_DATA_DIR is ignored when the home is overridden,
  // so a fixture home never writes to the real data folder. A relative path is taken from
  // the current directory.
  const fromEnv = homeOverridden ? undefined : env[DATA_DIR_ENV]?.trim() || undefined;
  const dataDir = path.resolve(options.dataDir ?? fromEnv ?? path.join(homeDir, '.agent-handoff'));

  return { homeDir, platform, appDataDir, localAppDataDir, claudeDir, dataDir };
}
