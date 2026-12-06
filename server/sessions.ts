// Sessões do Claude Code guardadas em ~/.claude/projects/<pasta>/<sessionId>.jsonl, para retomar
// uma conversa depois de fechar o terminal (ou o agente) sem precisar lembrar o id nem a pasta.
//
// Cada arquivo é lido só no começo (pasta, início, primeiro pedido) e no fim (título, último
// pedido, última atividade); o resultado fica em cache por tamanho + data de modificação, então
// listar de novo custa só um stat por arquivo. Transcripts de subagentes (<sessionId>/subagents)
// não são sessões e ficam de fora.
import { open, readdir, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { FABRICA_HOME, ON_APPS, PROJECTS_DIR } from './config.ts';
import { isNoiseUserText, textFromContent, unwrapPasted } from './transcripts.ts';

export interface SessionInfo {
  id: string;
  cwd: string;
  project: string;
  /** Nome dado com /rename ou `claude -n` (o mais recente). */
  customTitle?: string;
  /** Título gerado pelo Claude Code (ou o resumo antigo). */
  aiTitle?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  startedAt?: number;
  lastActivityAt: number;
  gitBranch?: string;
  model?: string;
  sizeBytes: number;
  path: string;
  /** A pasta ainda existe (sem ela não dá para retomar). */
  cwdExists: boolean;
  /** Sessão interna da própria Fábrica (Mestre, Residente, agendados) ou, no Apps, de pasta temporária do container. */
  internal: boolean;
}

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const TAIL_MAX_BYTES = 4 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isSessionId = (s: string): boolean => UUID_RE.test(s);

interface Cached {
  key: string;
  info: SessionInfo | null;
}
const cache = new Map<string, Cached>();

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** Texto de um pedido do usuário, ou '' se for ruído (comando, lembrete do sistema, resultado de ferramenta). */
function promptOf(o: Record<string, unknown>): string {
  if (o.type !== 'user' || o.isMeta === true || o.isSidechain === true) return '';
  const msg = o.message as Record<string, unknown> | undefined;
  if (!msg) return '';
  const text = unwrapPasted(textFromContent(msg.content));
  if (isNoiseUserText(text) || /<command-name>/.test(text)) return '';
  return clip(text, 240);
}

/** Linhas JSON completas de um trecho do arquivo (a primeira linha de um trecho do meio é descartada). */
function parseLines(chunk: string, dropFirst: boolean): Record<string, unknown>[] {
  const lines = chunk.split('\n');
  if (dropFirst) lines.shift();
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      /* linha cortada no fim do trecho */
    }
  }
  return out;
}

async function readRange(path: string, start: number, length: number): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

/** Lê o essencial de um transcript. Exportada para os testes. */
export async function readSessionFile(path: string, size: number, mtimeMs: number): Promise<SessionInfo | null> {
  const id = basename(path, '.jsonl');
  if (!isSessionId(id)) return null;
  const head = parseLines(await readRange(path, 0, Math.min(size, HEAD_BYTES)), false);

  let cwd = '';
  let startedAt: number | undefined;
  let firstPrompt = '';
  let gitBranch = '';
  for (const o of head) {
    if (!cwd && str(o.cwd)) cwd = str(o.cwd);
    if (!startedAt && str(o.timestamp)) {
      const t = Date.parse(str(o.timestamp));
      if (!Number.isNaN(t)) startedAt = t;
    }
    if (!gitBranch && str(o.gitBranch)) gitBranch = str(o.gitBranch);
    if (!firstPrompt) firstPrompt = promptOf(o);
    if (cwd && startedAt && firstPrompt) break;
  }

  // O fim do arquivo: aumenta a janela se as últimas linhas forem enormes (blobs de requisição).
  let tail: Record<string, unknown>[] = size <= HEAD_BYTES ? head : [];
  let customTitle = '';
  let aiTitle = '';
  let lastPrompt = '';
  let lastTs: number | undefined;
  let model = '';
  for (let win = TAIL_BYTES; size > HEAD_BYTES; win *= 4) {
    const start = Math.max(0, size - win);
    tail = parseLines(await readRange(path, start, size - start), start > 0);
    if (tail.some((o) => o.type === 'user' || o.type === 'assistant') || start === 0 || win >= TAIL_MAX_BYTES) break;
  }
  for (const o of tail) {
    if (o.type === 'custom-title' && str(o.customTitle)) customTitle = str(o.customTitle);
    else if (o.type === 'ai-title' && str(o.aiTitle)) aiTitle = str(o.aiTitle);
    else if (o.type === 'summary' && str(o.summary) && !aiTitle) aiTitle = str(o.summary);
    else if (o.type === 'last-prompt' && str(o.lastPrompt)) lastPrompt = clip(unwrapPasted(str(o.lastPrompt)), 240);
    if (!cwd && str(o.cwd)) cwd = str(o.cwd);
    const p = promptOf(o);
    if (p) lastPrompt = p;
    if ((o.type === 'user' || o.type === 'assistant' || o.type === 'system') && str(o.timestamp)) {
      const t = Date.parse(str(o.timestamp));
      if (!Number.isNaN(t)) lastTs = Math.max(lastTs ?? 0, t);
    }
    if (o.type === 'assistant' && o.isSidechain !== true) {
      const m = str((o.message as Record<string, unknown> | undefined)?.model);
      if (m && m !== '<synthetic>') model = m;
    }
  }
  // Sem pasta ou sem nenhum pedido: sessão vazia (abriu e fechou), nada para retomar.
  if (!cwd || (!firstPrompt && !lastPrompt)) return null;

  let cwdExists = false;
  try {
    cwdExists = statSync(cwd).isDirectory();
  } catch {
    cwdExists = false;
  }
  return {
    id,
    cwd,
    project: basename(cwd) || cwd,
    customTitle: customTitle || undefined,
    aiTitle: aiTitle || undefined,
    firstPrompt: firstPrompt || undefined,
    lastPrompt: lastPrompt || firstPrompt || undefined,
    startedAt,
    lastActivityAt: lastTs ?? mtimeMs,
    gitBranch: gitBranch || undefined,
    model: model || undefined,
    sizeBytes: size,
    path,
    cwdExists,
    internal: isInternalCwd(cwd),
  };
}

/**
 * Fica fora da lista por padrão: a pasta da própria Fábrica e, no Databricks Apps, o /tmp do container
 * (testes e sondagens rodam lá; ele não vai para o Volume e some quando o container troca).
 */
function isInternalCwd(cwd: string): boolean {
  const under = (root: string) => cwd === root || cwd.startsWith(root + '/');
  return under(FABRICA_HOME) || (ON_APPS && under('/tmp'));
}

let scanning: Promise<SessionInfo[]> | null = null;

/** Todas as sessões no disco (cache por arquivo). Chamadas simultâneas dividem a mesma varredura. */
export function scanSessions(): Promise<SessionInfo[]> {
  scanning ??= (async () => {
    const out: SessionInfo[] = [];
    const seen = new Set<string>();
    let dirs: string[] = [];
    try {
      dirs = await readdir(PROJECTS_DIR);
    } catch {
      return out; // ainda não existe ~/.claude/projects
    }
    for (const d of dirs) {
      let files: string[] = [];
      try {
        files = (await readdir(join(PROJECTS_DIR, d))).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const f of files) {
        const path = join(PROJECTS_DIR, d, f);
        seen.add(path);
        try {
          const st = await stat(path);
          if (!st.isFile()) continue;
          const key = `${st.size}:${st.mtimeMs}`;
          let c = cache.get(path);
          if (!c || c.key !== key) {
            c = { key, info: await readSessionFile(path, st.size, st.mtimeMs) };
            cache.set(path, c);
          }
          if (c.info) out.push(c.info);
        } catch {
          /* apagado no meio da varredura */
        }
      }
    }
    for (const p of cache.keys()) if (!seen.has(p)) cache.delete(p);
    return out;
  })().finally(() => {
    scanning = null;
  });
  return scanning;
}

export interface SessionQuery {
  q?: string;
  cwd?: string;
  /** Inclui as sessões internas da Fábrica (Mestre, Residente, agendados). */
  all?: boolean;
  limit?: number;
}

/** Sessões mais recentes primeiro, com busca simples por título, pedidos, pasta e id. */
export async function listSessions(query: SessionQuery = {}): Promise<SessionInfo[]> {
  const terms = (query.q ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
  return (await scanSessions())
    .filter((s) => query.all || !s.internal)
    .filter((s) => !query.cwd || s.cwd === query.cwd)
    .filter((s) => {
      if (!terms.length) return true;
      const hay = norm([s.customTitle, s.aiTitle, s.firstPrompt, s.lastPrompt, s.cwd, s.id, s.gitBranch].filter(Boolean).join(' '));
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, limit);
}

/** Uma sessão pelo id (procura em todas as pastas). */
export async function getSession(id: string): Promise<SessionInfo | undefined> {
  if (!isSessionId(id)) return undefined;
  return (await scanSessions()).find((s) => s.id === id);
}
