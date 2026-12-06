// Pastas de trabalho no Databricks Apps: a pasta da pessoa no container e os Volumes do Unity Catalog.
//
// O container do Apps não monta /Volumes. Um Volume escolhido como pasta de trabalho vira um espelho
// local (~/volumes/<catálogo>/<schema>/<volume>/…): a Fábrica baixa a pasta quando o agente sobe e
// devolve ao Volume, em ~2 s, cada arquivo que ele criar, alterar ou apagar. Tudo pela Files API com a
// identidade do dono (o token do gateway: o da pessoa enquanto for válido). Se outra pessoa mexer no
// mesmo arquivo do Volume ao mesmo tempo, vale a última gravação.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import { HOME } from './config.ts';
import { gatewayToken, spCredential, workspaceUrl } from './gateway.ts';

export const MIRROR_ROOT = join(HOME, 'volumes');
export const MAX_FILES = 2000;
export const MAX_BYTES = 500 * 1024 * 1024;
/** Fica fora do espelho (nos dois sentidos): config local do Claude, dependências, git e temporários. */
const IGNORE = [/(^|\/)\.claude(\/|$)/, /(^|\/)node_modules(\/|$)/, /(^|\/)\.git(\/|$)/, /(^|\/)__pycache__(\/|$)/, /(^|\/)\.venv(\/|$)/, /\.sw[po]$/, /~$/, /(^|\/)\.DS_Store$/];
export const ignored = (rel: string) => IGNORE.some((r) => r.test(rel));

export interface BrowseEntry {
  name: string;
  path: string;
  kind: 'dir' | 'catalog' | 'schema' | 'volume' | 'file';
}
export interface BrowseResult {
  path: string;
  parent: string | null;
  /** Pode ser usada como pasta de trabalho (a sua pasta, ou dentro de um Volume). */
  selectable: boolean;
  /** Aviso para a pessoa (ex.: lista parcial porque falta um escopo). */
  aviso?: string;
  entries: BrowseEntry[];
}

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');

async function call(path: string, init: { method?: string; body?: Buffer | string; headers?: Record<string, string>; token?: string } = {}): Promise<Response> {
  return fetch(`${workspaceUrl()}${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${init.token ?? (await gatewayToken())}`, ...(init.headers ?? {}) },
    body: init.body,
    signal: AbortSignal.timeout(120_000),
  });
}

async function callJson<T>(path: string, token?: string): Promise<T> {
  const r = await call(path, { token });
  if (!r.ok) throw new Error(`${path.split('?')[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
  return (await r.json()) as T;
}

export function isVolumePath(p: string): boolean {
  return /^\/Volumes\/[^/]+\/[^/]+\/[^/]+(\/|$)/.test(p);
}

/** "/Volumes/cat/sch/vol/a" → "~/volumes/cat/sch/vol/a" (nunca fora de ~/volumes). */
export function mirrorDirFor(volumePath: string): string {
  const rel = volumePath.replace(/^\/Volumes\/?/, '').replace(/\/+$/, '');
  const local = resolve(MIRROR_ROOT, rel);
  if (!local.startsWith(MIRROR_ROOT + sep)) throw new Error('caminho de Volume inválido');
  return local;
}

/** Caminho local dentro da pasta da pessoa (aceita ~), nunca fora dela. */
export function localPath(p: string): string {
  const abs = resolve(p.replace(/^~(?=$|\/)/, HOME));
  if (abs !== HOME && !abs.startsWith(HOME + sep)) throw new Error('só pastas dentro da sua pasta no app');
  return abs;
}

// ---------------- navegação (seletor de pastas) ----------------

export async function browse(path: string): Promise<BrowseResult> {
  const p = (path ?? '').trim().replace(/\/+$/, '');
  if (!p) {
    return {
      path: '',
      parent: null,
      selectable: false,
      entries: [
        { name: 'Minha pasta no app', path: HOME, kind: 'dir' },
        { name: 'Volumes do Unity Catalog', path: '/Volumes', kind: 'dir' },
      ],
    };
  }
  if (p === '/Volumes' || p.startsWith('/Volumes/')) {
    const parts = p.split('/').filter(Boolean); // Volumes, catálogo, schema, volume, …
    const parent = parts.length === 1 ? '' : '/' + parts.slice(0, -1).join('/');
    if (parts.length <= 3) {
      // Catálogos → schemas → volumes, com paginação (a API do Unity Catalog devolve em páginas).
      const [url, key, kind] =
        parts.length === 1
          ? ['/api/2.1/unity-catalog/catalogs?max_results=1000', 'catalogs', 'catalog' as const]
          : parts.length === 2
            ? [`/api/2.1/unity-catalog/schemas?catalog_name=${encodeURIComponent(parts[1])}&max_results=1000`, 'schemas', 'schema' as const]
            : [`/api/2.1/unity-catalog/volumes?catalog_name=${encodeURIComponent(parts[1])}&schema_name=${encodeURIComponent(parts[2])}&max_results=1000`, 'volumes', 'volume' as const];
      const list = async (token?: string) => {
        const names: string[] = [];
        let pageToken = '';
        do {
          const j = await callJson<Record<string, unknown>>(pageToken ? `${url}&page_token=${encodeURIComponent(pageToken)}` : url, token);
          for (const it of (j[key] as { name: string }[] | undefined) ?? []) names.push(it.name);
          pageToken = String(j.next_page_token ?? '');
        } while (pageToken && names.length < 5000);
        return names;
      };
      let names: string[];
      let aviso: string | undefined;
      try {
        names = await list();
      } catch (err) {
        // A API de volumes exige o escopo `unity-catalog`, que apps não podem pedir. Com o escopo `sql` da
        // pessoa, SHOW VOLUMES no warehouse do app lista os volumes que ela enxerga; senão, os do app.
        if (!/required scopes/i.test((err as Error).message) || kind !== 'volume') throw err;
        const viaSql = await showVolumes(parts[1], parts[2]).catch(() => null);
        if (viaSql) names = viaSql;
        else {
          names = await list((await spCredential()).token);
          aviso = 'Lista parcial (só os volumes que o app enxerga). Você pode digitar o caminho do Volume no campo: /Volumes/catálogo/schema/volume/…';
        }
      }
      const entries = names
        .filter((n) => !(kind === 'schema' && n === 'information_schema'))
        .map((n) => ({ name: n, path: `${p}/${n}`, kind }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { path: p, parent, selectable: false, entries, aviso };
    }
    const entries: BrowseEntry[] = [];
    let pageToken = '';
    do {
      const q = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
      const j = await callJson<{ contents?: { path: string; is_directory: boolean; name?: string }[]; next_page_token?: string }>(`/api/2.0/fs/directories${enc(p)}${q}`);
      for (const c of j.contents ?? []) {
        const name = c.name ?? c.path.split('/').pop() ?? c.path;
        entries.push({ name, path: c.path.replace(/\/+$/, ''), kind: c.is_directory ? 'dir' : 'file' });
      }
      pageToken = j.next_page_token ?? '';
    } while (pageToken && entries.length < 1000);
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
    return { path: p, parent, selectable: true, entries };
  }
  const abs = localPath(p);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`pasta não existe: ${abs}`);
  const entries = readdirSync(abs, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({ name: e.name, path: join(abs, e.name), kind: 'dir' as const }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: abs, parent: abs === HOME ? '' : dirname(abs), selectable: true, entries };
}

/** Cria uma pasta (na sua pasta ou num Volume). */
export async function makeDir(path: string): Promise<string> {
  const p = path.trim().replace(/\/+$/, '');
  if (isVolumePath(p)) {
    const r = await call(`/api/2.0/fs/directories${enc(p)}`, { method: 'PUT' });
    if (!r.ok) throw new Error(`não consegui criar ${p}: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    return p;
  }
  const abs = localPath(p);
  mkdirSync(abs, { recursive: true });
  return abs;
}

/** Volumes de um schema por SQL (SHOW VOLUMES), com a identidade da pessoa, no warehouse do app. */
async function showVolumes(catalog: string, schema: string): Promise<string[] | null> {
  const warehouse = process.env.FABRICA_SQL_WAREHOUSE_ID;
  if (!warehouse) return null;
  const q = (n: string) => '`' + n.replace(/`/g, '``') + '`';
  const r = await call('/api/2.0/sql/statements', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ warehouse_id: warehouse, statement: `SHOW VOLUMES IN ${q(catalog)}.${q(schema)}`, wait_timeout: '30s', format: 'JSON_ARRAY', disposition: 'INLINE' }),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { status?: { state?: string }; manifest?: { schema?: { columns?: { name: string }[] } }; result?: { data_array?: string[][] } };
  if (j.status?.state !== 'SUCCEEDED') return null;
  const idx = (j.manifest?.schema?.columns ?? []).findIndex((c) => /volume/i.test(c.name));
  return (j.result?.data_array ?? []).map((row) => row[idx >= 0 ? idx : row.length - 1]).filter(Boolean);
}

// ---------------- espelho de um Volume ----------------

export interface SyncStatus {
  agentId: string;
  volume: string;
  local: string;
  downloaded: { files: number; bytes: number };
  uploaded: number;
  deleted: number;
  pending: number;
  lastSyncAt: number | null;
  errors: string[];
}

interface SyncState extends SyncStatus {
  watcher?: FSWatcher;
  timer?: NodeJS.Timeout;
  dirty: Set<string>;
  flushing: Promise<void> | null;
}

const syncs = new Map<string, SyncState>();

async function listTree(root: string, at: string, files: { path: string; size: number }[], dirs: string[]): Promise<void> {
  let pageToken = '';
  do {
    const q = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
    const j = await callJson<{ contents?: { path: string; is_directory: boolean; file_size?: number }[]; next_page_token?: string }>(`/api/2.0/fs/directories${enc(at)}${q}`);
    for (const c of j.contents ?? []) {
      const path = c.path.replace(/\/+$/, '');
      if (ignored(path.slice(root.length + 1))) continue;
      if (c.is_directory) {
        dirs.push(path);
        await listTree(root, path, files, dirs);
      } else {
        files.push({ path, size: c.file_size ?? 0 });
        if (files.length > MAX_FILES) throw new Error(`a pasta do Volume tem mais de ${MAX_FILES} arquivos — escolha uma subpasta`);
      }
    }
    pageToken = j.next_page_token ?? '';
  } while (pageToken);
}

/** Baixa a pasta do Volume para o espelho local (antes de o agente subir). Cria a pasta no Volume se não existir. */
export async function pullVolume(volumePath: string): Promise<{ local: string; files: number; bytes: number }> {
  const volume = volumePath.replace(/\/+$/, '');
  if (!isVolumePath(volume)) throw new Error('escolha uma pasta dentro de um Volume (/Volumes/catálogo/schema/volume/…)');
  const local = mirrorDirFor(volume);
  mkdirSync(local, { recursive: true });
  const head = await call(`/api/2.0/fs/directories${enc(volume)}`, { method: 'HEAD' });
  if (head.status === 404) await makeDir(volume);
  else if (!head.ok) throw new Error(`sem acesso ao Volume ${volume}: HTTP ${head.status}`);
  const files: { path: string; size: number }[] = [];
  const dirs: string[] = [];
  await listTree(volume, volume, files, dirs);
  const bytes = files.reduce((n, f) => n + f.size, 0);
  if (bytes > MAX_BYTES) throw new Error(`a pasta do Volume tem ${(bytes / 1e6).toFixed(0)} MB (limite ${MAX_BYTES / 1e6} MB) — escolha uma subpasta`);
  for (const d of dirs) mkdirSync(join(local, d.slice(volume.length + 1)), { recursive: true });
  // Baixa em paralelo (6 por vez).
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      const r = await call(`/api/2.0/fs/files${enc(f.path)}`);
      if (!r.ok) throw new Error(`download de ${f.path}: HTTP ${r.status}`);
      const dest = join(local, f.path.slice(volume.length + 1));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
  return { local, files: files.length, bytes };
}

/** Liga a devolução ao Volume: cada mudança no espelho vai para o Volume em ~2 s. */
export function startSync(agentId: string, volumePath: string, local: string, downloaded: { files: number; bytes: number }): void {
  void stopSync(agentId, false);
  const s: SyncState = {
    agentId,
    volume: volumePath.replace(/\/+$/, ''),
    local,
    downloaded,
    uploaded: 0,
    deleted: 0,
    pending: 0,
    lastSyncAt: null,
    errors: [],
    dirty: new Set(),
    flushing: null,
  };
  s.watcher = watch(local, { recursive: true }, (_ev, name) => {
    if (!name) return;
    const rel = String(name).split(sep).join('/');
    if (ignored(rel)) return;
    s.dirty.add(rel);
    s.pending = s.dirty.size;
    if (!s.timer) s.timer = setTimeout(() => void flushSync(s), 2000);
  });
  s.watcher.on('error', (e) => pushError(s, `observador: ${e.message}`));
  syncs.set(agentId, s);
}

function pushError(s: SyncState, msg: string): void {
  s.errors.push(`${new Date().toISOString()} ${msg}`);
  if (s.errors.length > 10) s.errors.shift();
}

function flushSync(s: SyncState): Promise<void> {
  s.timer = undefined;
  s.flushing ??= (async () => {
    while (s.dirty.size) {
      const batch = [...s.dirty];
      s.dirty.clear();
      for (const rel of batch) {
        const abs = join(s.local, rel);
        const remote = `${s.volume}/${rel}`;
        try {
          if (existsSync(abs)) {
            const st = statSync(abs);
            if (st.isDirectory()) {
              const r = await call(`/api/2.0/fs/directories${enc(remote)}`, { method: 'PUT' });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
            } else {
              const r = await call(`/api/2.0/fs/files${enc(remote)}?overwrite=true`, {
                method: 'PUT',
                body: readFileSync(abs),
                headers: { 'Content-Type': 'application/octet-stream' },
              });
              if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
              s.uploaded++;
            }
          } else {
            let r = await call(`/api/2.0/fs/files${enc(remote)}`, { method: 'DELETE' });
            if (r.status === 404) r = await call(`/api/2.0/fs/directories${enc(remote)}`, { method: 'DELETE' });
            if (r.ok) s.deleted++;
            else if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
          }
        } catch (e) {
          pushError(s, `${rel}: ${(e as Error).message}`);
        }
      }
      s.lastSyncAt = Date.now();
    }
  })().finally(() => {
    s.flushing = null;
    s.pending = s.dirty.size;
  });
  return s.flushing;
}

/** Para a devolução (no fim do agente), gravando antes o que estiver pendente. */
export async function stopSync(agentId: string, flush = true): Promise<void> {
  const s = syncs.get(agentId);
  if (!s) return;
  syncs.delete(agentId);
  s.watcher?.close();
  if (s.timer) clearTimeout(s.timer);
  if (flush) await flushSync(s);
}

export function syncStatus(agentId: string): SyncStatus | null {
  const s = syncs.get(agentId);
  if (!s) return null;
  const { watcher: _w, timer: _t, dirty: _d, flushing: _f, ...status } = s;
  return { ...status, pending: s.dirty.size };
}

/** Grava o pendente de todos os espelhos (desligamento). */
export async function flushAllSyncs(): Promise<void> {
  await Promise.all([...syncs.values()].map((s) => flushSync(s)));
}
