// Volume do UC como pasta de trabalho: caminhos seguros, espelho (download) e devolução das mudanças,
// contra um "workspace" falso que imita /oidc/v1/token e a Files API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'fabrica-vol-'));
process.env.HOME = HOME;
process.env.FABRICA_HOME = join(HOME, '.fabrica');
process.env.DATABRICKS_CLIENT_ID = 'sp-teste';
process.env.DATABRICKS_CLIENT_SECRET = 'segredo-teste';

// Volume falso: caminho → conteúdo (diretórios terminam em '/').
const store = new Map<string, Buffer | null>();
const calls: string[] = [];
let server: Server;
let vol: typeof import('../volumes.ts');

const dirOf = (p: string) => p.replace(/\/[^/]+$/, '');
function children(dir: string) {
  const out: { path: string; is_directory: boolean; file_size?: number; name: string }[] = [];
  for (const [p, v] of store) {
    if (dirOf(p) !== dir) continue;
    out.push({ path: p, is_directory: v === null, file_size: v?.length, name: p.split('/').pop()! });
  }
  return out;
}

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls.push(`${req.method} ${decodeURIComponent(url.pathname)}`);
      if (url.pathname === '/oidc/v1/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
      }
      const m = /^\/api\/2\.0\/fs\/(files|directories)(\/Volumes\/.*)$/.exec(decodeURIComponent(url.pathname));
      if (!m) return res.writeHead(404).end();
      const [, kind, path] = m;
      if (kind === 'directories') {
        if (req.method === 'PUT') {
          store.set(path, null);
          return res.writeHead(200).end();
        }
        if (req.method === 'DELETE') {
          store.delete(path);
          return res.writeHead(200).end();
        }
        if (!store.has(path)) return res.writeHead(404).end();
        if (req.method === 'HEAD') return res.writeHead(200).end();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ contents: children(path) }));
      }
      if (req.method === 'PUT') {
        store.set(path, Buffer.concat(chunks));
        return res.writeHead(204).end();
      }
      if (req.method === 'DELETE') {
        if (!store.has(path)) return res.writeHead(404).end();
        store.delete(path);
        return res.writeHead(204).end();
      }
      const v = store.get(path);
      if (!v) return res.writeHead(404).end();
      res.writeHead(200).end(v);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  process.env.DATABRICKS_HOST = `http://127.0.0.1:${port}`;
  vol = await import('../volumes.ts');
});

after(() => {
  server.close();
  rmSync(HOME, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('caminhos: Volume vira espelho em ~/volumes e não escapa de lá nem da pasta da pessoa', () => {
  assert.equal(vol.isVolumePath('/Volumes/cat/sch/vol'), true);
  assert.equal(vol.isVolumePath('/Volumes/cat/sch/vol/a/b'), true);
  assert.equal(vol.isVolumePath('/Volumes/cat/sch'), false);
  assert.equal(vol.isVolumePath('/tmp/x'), false);
  assert.equal(vol.mirrorDirFor('/Volumes/cat/sch/vol/a'), join(HOME, 'volumes', 'cat', 'sch', 'vol', 'a'));
  assert.throws(() => vol.mirrorDirFor('/Volumes/../../../etc'), /inválido/);
  assert.equal(vol.localPath('~/proj'), join(HOME, 'proj'));
  assert.throws(() => vol.localPath('/etc'), /só pastas dentro/);
  assert.throws(() => vol.localPath('~/../outra-pessoa'), /só pastas dentro/);
  assert.equal(vol.ignored('.claude/settings.local.json'), true);
  assert.equal(vol.ignored('app/node_modules/x/index.js'), true);
  assert.equal(vol.ignored('src/main.py'), false);
});

test('espelho: baixa a pasta do Volume e devolve o que o agente cria, altera e apaga', async () => {
  const root = '/Volumes/cat/sch/vol/projeto';
  store.set('/Volumes/cat/sch/vol', null);
  store.set(root, null);
  store.set(`${root}/README.md`, Buffer.from('# oi'));
  store.set(`${root}/dados`, null);
  store.set(`${root}/dados/a.csv`, Buffer.from('x,y\n1,2\n'));
  store.set(`${root}/.claude`, null);
  store.set(`${root}/.claude/settings.local.json`, Buffer.from('{}'));

  const pulled = await vol.pullVolume(root);
  assert.equal(pulled.local, join(HOME, 'volumes', 'cat', 'sch', 'vol', 'projeto'));
  assert.equal(pulled.files, 2, 'baixa README e a.csv, ignora .claude');
  assert.equal(readFileSync(join(pulled.local, 'dados', 'a.csv'), 'utf8'), 'x,y\n1,2\n');
  assert.equal(existsSync(join(pulled.local, '.claude', 'settings.local.json')), false);

  vol.startSync('ag-1', root, pulled.local, pulled);
  await sleep(300);
  writeFileSync(join(pulled.local, 'novo.txt'), 'criado pelo agente');
  writeFileSync(join(pulled.local, 'README.md'), '# alterado');
  unlinkSync(join(pulled.local, 'dados', 'a.csv'));
  mkdirSync(join(pulled.local, 'node_modules'), { recursive: true });
  writeFileSync(join(pulled.local, 'node_modules', 'lixo.js'), 'nao sobe');

  const t0 = Date.now();
  while (Date.now() - t0 < 8000 && !(store.get(`${root}/novo.txt`) && !store.has(`${root}/dados/a.csv`))) await sleep(200);
  assert.equal(store.get(`${root}/novo.txt`)?.toString(), 'criado pelo agente');
  assert.equal(store.get(`${root}/README.md`)?.toString(), '# alterado');
  assert.equal(store.has(`${root}/dados/a.csv`), false, 'apagado no Volume');
  assert.equal(store.has(`${root}/node_modules/lixo.js`), false, 'node_modules não sobe');

  const st = vol.syncStatus('ag-1');
  assert.ok(st && st.uploaded >= 2 && st.deleted >= 1, JSON.stringify(st));

  // Última mudança antes de encerrar: o stopSync grava o pendente.
  writeFileSync(join(pulled.local, 'ultimo.txt'), 'antes de encerrar');
  await sleep(100);
  await vol.stopSync('ag-1');
  assert.equal(store.get(`${root}/ultimo.txt`)?.toString(), 'antes de encerrar');
  assert.equal(vol.syncStatus('ag-1'), null);
});

test('espelho: pasta nova no Volume é criada; pasta grande demais é recusada', async () => {
  store.set('/Volumes/cat/sch/vol', null);
  const pulled = await vol.pullVolume('/Volumes/cat/sch/vol/nova');
  assert.equal(pulled.files, 0);
  assert.equal(store.get('/Volumes/cat/sch/vol/nova'), null, 'criada no Volume');

  const big = '/Volumes/cat/sch/vol/grande';
  store.set(big, null);
  for (let i = 0; i <= vol.MAX_FILES; i++) store.set(`${big}/f${i}.txt`, Buffer.from('x'));
  await assert.rejects(() => vol.pullVolume(big), /mais de 2000 arquivos/);
});
