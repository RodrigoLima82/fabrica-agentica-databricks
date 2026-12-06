// Bundle do front-end: build num diretório temporário (o repo não é alterado), tamanhos brutos, gzip e brotli,
// comparação com o web/dist que está no repo, e o que de fato sai da app (download de /assets/* com 3 repetições).
// Uso: node tests/performance/07-bundle.mjs
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { req, save, stamp, APP } from './lib.mjs';

const execFileP = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const ignorar = (src) => !/[\\/](node_modules|\.git|tests|dist)([\\/]|$)/.test(src);

const tmp = await mkdtemp(join(tmpdir(), 'fabrica-bundle-'));
const resultado = { quando: stamp(), app: APP, build: null, repo: null, ao_vivo: null };
try {
  await cp(REPO, tmp, { recursive: true, filter: ignorar });
  await symlink(join(REPO, 'node_modules'), join(tmp, 'node_modules'));
  const t0 = performance.now();
  const { stdout, stderr } = await execFileP('npm', ['run', 'build'], { cwd: tmp, maxBuffer: 16 * 1024 * 1024, timeout: 300_000 });
  const buildMs = performance.now() - t0;
  const dist = join(tmp, 'web', 'dist', 'assets');
  const arquivos = await medir(dist);
  resultado.build = { ms: Math.round(buildMs), arquivos, saida: (stdout + stderr).split('\n').filter((l) => /built in|dist\//.test(l)).slice(-6) };
  console.log(`build temporário em ${(buildMs / 1000).toFixed(1)} s`);
  for (const a of arquivos) console.log(`  ${a.nome.padEnd(28)} ${kb(a.bruto)} bruto | ${kb(a.gzip)} gzip | ${kb(a.brotli)} brotli`);

  // O que está no repo agora (pode ter sido gerado em outro momento).
  const distRepo = join(REPO, 'web', 'dist', 'assets');
  if (existsSync(distRepo)) {
    const rep = await medir(distRepo);
    resultado.repo = { arquivos: rep, modificadoEm: statSync(join(REPO, 'web', 'dist')).mtime.toISOString() };
    console.log(`web/dist do repo: ${rep.map((a) => `${a.nome} ${kb(a.bruto)}`).join(', ')}`);
  }

  // Ao vivo: o que o navegador baixa de fato (com a codificação que a app devolver).
  const html = await req('GET', '/', { fabricaAuth: false, headers: { Accept: 'text/html' } });
  const ativos = [...html.text.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  const vivo = [];
  for (const path of ativos) {
    const reps = [];
    let bytes = 0;
    let enc = null;
    for (let i = 0; i < 3; i++) {
      const r = await req('GET', path, { fabricaAuth: false });
      reps.push(r.ms);
      bytes = r.bytes;
      enc = r.encoding ?? 'nenhuma';
    }
    vivo.push({ path, bytes, encoding: enc, ms: reps, status: 200 });
    console.log(`ao vivo ${path}: ${kb(bytes)} transferidos (codificação ${enc}), 3 downloads em ${reps.map((x) => Math.round(x)).join(', ')} ms`);
  }
  resultado.ao_vivo = { html: { bytes: html.bytes, ms: html.ms }, ativos: vivo };
} finally {
  await rm(tmp, { recursive: true, force: true });
}
const file = save('07-bundle', resultado);
console.log(`resultados em ${file}`);

async function medir(dir) {
  const nomes = (await readdir(dir)).filter((n) => /\.(js|css)$/.test(n));
  const out = [];
  for (const nome of nomes) {
    const buf = await readFile(join(dir, nome));
    out.push({
      nome,
      bruto: buf.length,
      gzip: gzipSync(buf, { level: 9 }).length,
      brotli: brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
    });
  }
  return out;
}

function kb(n) {
  return n === undefined ? '-' : `${(n / 1024).toFixed(1)} KB`;
}
