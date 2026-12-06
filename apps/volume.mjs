// Arquivos de cada pessoa num Volume do Unity Catalog: as conversas do Claude (~/.claude) e as pastas
// onde os agentes trabalham ficam na pasta dela (/home/app/users/<pessoa>), que é efêmera. O roteador
// restaura um snapshot (tar.gz) na primeira visita depois de uma subida, salva de tempos em tempos e
// no desligamento. O sqlite fica de fora: o estado vem do Lakebase. Usa o service principal do app
// (recurso do Volume com WRITE_VOLUME), pela Files API.
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import os from 'node:os';

const VOLUME = (process.env.FABRICA_VOLUME ?? '').replace(/\/+$/, '');
export const volumeEnabled = () => VOLUME.startsWith('/Volumes/') && process.env.FABRICA_VOLUME_SNAPSHOTS !== 'off';

/** O que não vai para o snapshot: plugins (compartilhados), caches, dependências e o sqlite. */
const EXCLUDES = ['./.claude/plugins', './.claude/debug', './.claude/shell-snapshots', './.claude/statsig', './.claude/telemetry', './.cache', './.npm', './.fabrica/fabrica.db', './.fabrica/fabrica.db-wal', './.fabrica/fabrica.db-shm', './.fabrica/plugins', 'node_modules', '.venv', '__pycache__'];

let cred = null;
async function spToken() {
  if (cred && Date.now() < cred.expiresAt - 5 * 60_000) return cred.token;
  const host = workspaceUrl();
  const r = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${process.env.DATABRICKS_CLIENT_ID}:${process.env.DATABRICKS_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=all-apis',
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`oidc ${r.status}`);
  const j = await r.json();
  cred = { token: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
  return cred.token;
}

function workspaceUrl() {
  const h = process.env.DATABRICKS_HOST ?? '';
  return (h.startsWith('http') ? h : `https://${h}`).replace(/\/+$/, '');
}

const filesUrl = (path) => `${workspaceUrl()}/api/2.0/fs/files${path.split('/').map(encodeURIComponent).join('/')}`;
const snapshotPath = (slug) => `${VOLUME}/${slug}/home.tar.gz`;

function tar(args, cwd) {
  return new Promise((done, fail) =>
    execFile('tar', args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => {
      // GNU tar sai com 1 quando um arquivo muda durante a leitura (agente trabalhando): o resto foi salvo.
      if (err && err.code !== 1) fail(new Error(`tar: ${String(stderr || err.message).trim().slice(-300)}`));
      else done();
    }),
  );
}

/** Restaura o último snapshot da pessoa em `home`, se existir. Devolve o tamanho (bytes) ou 0. */
export async function restoreHome(home, slug) {
  const r = await fetch(filesUrl(snapshotPath(slug)), { headers: { Authorization: `Bearer ${await spToken()}` }, signal: AbortSignal.timeout(120_000) });
  if (r.status === 404) return 0;
  if (!r.ok) throw new Error(`download do snapshot: HTTP ${r.status}`);
  const tmp = join(os.tmpdir(), `fabrica-restore-${slug}-${Date.now()}.tar.gz`);
  try {
    await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp));
    await tar(['-xzf', tmp, '-C', home], home);
    return statSync(tmp).size;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Assinatura barata da pasta (caminho, tamanho e data de cada arquivo, sem o que fica de fora). */
export function homeSignature(home) {
  const h = createHash('sha1');
  const skip = (rel, name) =>
    EXCLUDES.some((e) => (e.startsWith('./') ? `./${rel}` === e || `./${rel}`.startsWith(`${e}/`) : name === e));
  const walk = (dir, rel) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r, e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile()) {
        try {
          const st = statSync(full);
          h.update(`${r}\0${st.size}\0${st.mtimeMs}\n`);
        } catch {}
      }
    }
  };
  walk(home, '');
  return h.digest('hex');
}

/**
 * Salva a pasta da pessoa no Volume (substitui o snapshot anterior), só se mudou desde `ultimaAssinatura`.
 * gzip rápido (nível 1): o snapshot do desligamento precisa caber nos ~15 s que o Apps dá.
 */
export async function snapshotHome(home, slug, ultimaAssinatura = null) {
  if (!existsSync(home)) return { bytes: 0, skipped: true };
  const sig = homeSignature(home);
  if (sig === ultimaAssinatura) return { bytes: 0, skipped: true, sig };
  const tmp = join(os.tmpdir(), `fabrica-snap-${slug}-${Date.now()}.tar.gz`);
  try {
    await tar(['-cf', tmp, '--use-compress-program=gzip -1', ...EXCLUDES.map((e) => `--exclude=${e}`), '-C', home, '.'], home);
    const size = statSync(tmp).size;
    const r = await fetch(`${filesUrl(snapshotPath(slug))}?overwrite=true`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      body: Readable.toWeb(createReadStream(tmp)),
      duplex: 'half',
      signal: AbortSignal.timeout(300_000),
    });
    if (!r.ok) throw new Error(`upload do snapshot: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return { bytes: size, skipped: false, sig };
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Teste do diagnóstico: grava e lê um arquivo pequeno no Volume. */
export async function volumeProbe() {
  if (!volumeEnabled()) return { ok: false, error: 'FABRICA_VOLUME não configurado' };
  const t0 = Date.now();
  try {
    const path = `${VOLUME}/_diagnostico/ping.txt`;
    const body = `fabrica ${new Date().toISOString()}`;
    const put = await fetch(`${filesUrl(path)}?overwrite=true`, { method: 'PUT', headers: { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/octet-stream' }, body, signal: AbortSignal.timeout(30_000) });
    if (!put.ok) return { ok: false, error: `PUT ${put.status}: ${(await put.text()).slice(0, 200)}` };
    const get = await fetch(filesUrl(path), { headers: { Authorization: `Bearer ${await spToken()}` }, signal: AbortSignal.timeout(30_000) });
    const back = get.ok ? await get.text() : '';
    return { ok: back === body, volume: VOLUME, ms: Date.now() - t0, error: back === body ? undefined : `GET ${get.status}` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
