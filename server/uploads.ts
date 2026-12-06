// Imagens coladas nos prompts: salvas dentro da pasta do agente (.fabrica/uploads),
// para o Claude abrir com a ferramenta Read sem pedir permissão de leitura fora do projeto.
import { mkdirSync, writeFileSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Coloca `.fabrica/` no .git/info/exclude (local, não vai para o repositório). */
export async function excludeFabricaDir(cwd: string): Promise<void> {
  try {
    const { stdout } = await execFileP('git', ['-C', cwd, 'rev-parse', '--git-common-dir']);
    const exclude = join(resolve(cwd, stdout.trim()), 'info', 'exclude');
    const cur = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!cur.split('\n').includes('.fabrica/')) appendFileSync(exclude, `${cur.endsWith('\n') || !cur ? '' : '\n'}.fabrica/\n`);
  } catch {
    /* não é repositório git */
  }
}

export function safeBaseName(name: string): string {
  const base = name.replace(/\.[a-z0-9]+$/i, '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  return base.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'imagem';
}

export async function saveImage(dir: string, name: string, mime: string, base64: string, gitRoot?: string): Promise<string> {
  const ext = IMAGE_TYPES[mime];
  if (!ext) throw new Error('formato não suportado (use PNG, JPG, GIF ou WebP)');
  const data = Buffer.from(base64, 'base64');
  if (!data.length) throw new Error('imagem vazia');
  if (data.length > MAX_IMAGE_BYTES) throw new Error('imagem maior que 10 MB');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = join(dir, `${stamp}-${randomBytes(3).toString('hex')}-${safeBaseName(name)}.${ext}`);
  writeFileSync(file, data, { mode: 0o600 });
  if (gitRoot) await excludeFabricaDir(gitRoot);
  return file;
}
