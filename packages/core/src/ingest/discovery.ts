import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type SupportedPlatform = 'win32' | 'darwin' | 'linux' | (string & {});

export interface DiscoveryEnv {
  readonly platform: SupportedPlatform;
  readonly homedir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function defaultDiscoveryEnv(): DiscoveryEnv {
  return { platform: process.platform, homedir: homedir(), env: process.env };
}

/**
 * Candidate roots for VS Code's `workspaceStorage`, across editions
 * (Stable and Insiders) and OSes. Pure and injectable (see
 * {@link DiscoveryEnv}) so every platform's path shape is unit-testable
 * regardless of which OS the test actually runs on.
 */
export function candidateWorkspaceStorageRoots(
  discoveryEnv: DiscoveryEnv = defaultDiscoveryEnv(),
): string[] {
  const { platform, homedir: home, env } = discoveryEnv;

  if (platform === 'win32') {
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return [
      join(appData, 'Code', 'User', 'workspaceStorage'),
      join(appData, 'Code - Insiders', 'User', 'workspaceStorage'),
    ];
  }

  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support');
    return [
      join(appSupport, 'Code', 'User', 'workspaceStorage'),
      join(appSupport, 'Code - Insiders', 'User', 'workspaceStorage'),
    ];
  }

  // Linux and other POSIX platforms: XDG Base Directory spec.
  const configHome = env.XDG_CONFIG_HOME ?? join(home, '.config');
  return [
    join(configHome, 'Code', 'User', 'workspaceStorage'),
    join(configHome, 'Code - Insiders', 'User', 'workspaceStorage'),
  ];
}

export interface DiscoveredWorkspace {
  /** The workspace-storage folder name, an opaque VS Code-assigned hash. */
  readonly workspaceId: string;
  /** `<root>/<workspaceId>` itself, where `workspace.json` lives. */
  readonly workspaceDir: string;
  /** Legacy core chat journal dir. Absent on newer VS Code installs. */
  readonly chatSessionsDir?: string;
  /**
   * Copilot harness transcript dir
   * (`GitHub.copilot-chat/transcripts`). Since VS Code 1.142 made the
   * harness the default for new sessions, this is where new sessions
   * land; a workspace can have transcripts and no `chatSessions` at all.
   */
  readonly transcriptsDir?: string;
}

async function dirExists(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scans every candidate root for workspaces that hold chat history in
 * either store: the legacy `<workspaceId>/chatSessions/` journal, the
 * harness `<workspaceId>/GitHub.copilot-chat/transcripts/` event log, or
 * both. Missing roots (e.g. Insiders not installed) are skipped silently,
 * that is the expected, common case, not an error.
 */
export async function discoverChatSessionDirs(
  roots: readonly string[] = candidateWorkspaceStorageRoots(),
): Promise<DiscoveredWorkspace[]> {
  const discovered: DiscoveredWorkspace[] = [];

  for (const root of roots) {
    let workspaceIds: string[];
    try {
      workspaceIds = await readdir(root);
    } catch {
      continue; // root does not exist on this machine, expected, not an error
    }

    for (const workspaceId of workspaceIds) {
      const workspaceDir = join(root, workspaceId);
      const chatSessionsDir = join(workspaceDir, 'chatSessions');
      const transcriptsDir = join(workspaceDir, 'GitHub.copilot-chat', 'transcripts');
      const [hasChatSessions, hasTranscripts] = await Promise.all([
        dirExists(chatSessionsDir),
        dirExists(transcriptsDir),
      ]);
      if (!hasChatSessions && !hasTranscripts) continue;
      discovered.push({
        workspaceId,
        workspaceDir,
        ...(hasChatSessions ? { chatSessionsDir } : {}),
        ...(hasTranscripts ? { transcriptsDir } : {}),
      });
    }
  }

  return discovered;
}

/**
 * Session dirs that live outside any workspace, under
 * `User/globalStorage`: empty-window chats and sessions transferred
 * between windows. Both hold the same journal format as `chatSessions`.
 * Derived from the workspaceStorage roots (siblings under `User/`), so
 * the injectable-roots test seam keeps working.
 */
export async function discoverGlobalChatSessionDirs(
  roots: readonly string[] = candidateWorkspaceStorageRoots(),
): Promise<string[]> {
  const dirs: string[] = [];
  for (const root of roots) {
    const globalStorage = join(dirname(root), 'globalStorage');
    for (const name of ['emptyWindowChatSessions', 'transferredChatSessions']) {
      const dir = join(globalStorage, name);
      if (await dirExists(dir)) dirs.push(dir);
    }
  }
  return dirs;
}
