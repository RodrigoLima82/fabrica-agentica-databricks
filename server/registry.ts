// Descobre as sessões vivas do Claude Code a partir de ~/.claude/sessions/<pid>.json,
// e enriquece com dados do cmux (~/.cmuxterm/claude-hook-sessions.json) e da árvore de processos.
import { readdir, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { SESSIONS_DIR, CMUX_SESSIONS_FILE } from './config.ts';
import type { AgentSource } from '../shared/types.ts';

const execFileP = promisify(execFile);

export interface RegistrySession {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  status?: string; // busy | idle | shell | ...
  kind?: string;
  entrypoint?: string;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  version?: string;
  alive: boolean;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readRegistry(dir = SESSIONS_DIR): Promise<RegistrySession[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const out: RegistrySession[] = [];
  await Promise.all(
    files.map(async (f) => {
      try {
        const d = JSON.parse(await readFile(join(dir, f), 'utf8'));
        if (typeof d.pid !== 'number' || !d.sessionId) return;
        out.push({
          pid: d.pid,
          sessionId: d.sessionId,
          cwd: d.cwd ?? '',
          name: d.name,
          status: d.status,
          kind: d.kind,
          entrypoint: d.entrypoint,
          startedAt: d.startedAt,
          updatedAt: d.updatedAt,
          statusUpdatedAt: d.statusUpdatedAt,
          version: d.version,
          alive: isAlive(d.pid),
        });
      } catch {
        /* arquivo em escrita; tenta no próximo ciclo */
      }
    }),
  );
  return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

// ---------- cmux ----------

export interface CmuxInfo {
  workspaceId?: string;
  surfaceId?: string;
  transcriptPath?: string;
}

let cmuxCache: { mtime: number; byPid: Map<number, CmuxInfo>; bySession: Map<string, CmuxInfo> } | null = null;

export async function readCmuxSessions(file = CMUX_SESSIONS_FILE): Promise<{ byPid: Map<number, CmuxInfo>; bySession: Map<string, CmuxInfo> }> {
  const empty = { byPid: new Map(), bySession: new Map() };
  let mtime: number;
  try {
    mtime = (await stat(file)).mtimeMs;
  } catch {
    return empty;
  }
  if (cmuxCache && cmuxCache.mtime === mtime) return cmuxCache;
  try {
    const d = JSON.parse(await readFile(file, 'utf8'));
    const byPid = new Map<number, CmuxInfo & { updatedAt: number }>();
    const bySession = new Map<string, CmuxInfo>();
    for (const [sid, v] of Object.entries<Record<string, unknown>>(d.sessions ?? {})) {
      const info = {
        workspaceId: v.workspaceId as string | undefined,
        surfaceId: v.surfaceId as string | undefined,
        transcriptPath: v.transcriptPath as string | undefined,
        updatedAt: Number(v.updatedAt ?? 0),
      };
      bySession.set(sid, info);
      const pid = Number(v.pid);
      if (pid && (!byPid.has(pid) || byPid.get(pid)!.updatedAt < info.updatedAt)) byPid.set(pid, info);
    }
    cmuxCache = { mtime, byPid, bySession };
    return cmuxCache;
  } catch {
    return cmuxCache ?? empty;
  }
}

// ---------- origem (qual app hospeda a sessão) ----------

const sourceCache = new Map<number, AgentSource>();

function classify(comm: string): AgentSource | null {
  if (/cmux\.app/i.test(comm)) return 'cmux';
  if (/(^|\/)tmux/.test(comm)) return 'tmux';
  if (/Visual Studio Code|Code Helper|Cursor\.app|Cursor Helper|\/code$/i.test(comm)) return 'vscode';
  if (/Terminal\.app|iTerm|ghostty|Warp|Alacritty|kitty|WezTerm/i.test(comm)) return 'terminal';
  return null;
}

export async function detectSources(pids: number[]): Promise<Map<number, AgentSource>> {
  const missing = pids.filter((p) => !sourceCache.has(p));
  if (missing.length) {
    try {
      const { stdout } = await execFileP('ps', ['-axo', 'pid=,ppid=,comm='], { maxBuffer: 8 * 1024 * 1024 });
      const table = new Map<number, { ppid: number; comm: string }>();
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
        if (m) table.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
      }
      for (const pid of missing) {
        let cur = table.get(pid)?.ppid;
        let found: AgentSource = 'unknown';
        for (let i = 0; i < 25 && cur && cur > 1; i++) {
          const row = table.get(cur);
          if (!row) break;
          const c = classify(row.comm);
          if (c) {
            found = c;
            break;
          }
          cur = row.ppid;
        }
        sourceCache.set(pid, found);
      }
    } catch {
      for (const pid of missing) sourceCache.set(pid, 'unknown');
    }
  }
  const out = new Map<number, AgentSource>();
  for (const p of pids) out.set(p, sourceCache.get(p) ?? 'unknown');
  return out;
}

export function forgetPid(pid: number): void {
  sourceCache.delete(pid);
}
