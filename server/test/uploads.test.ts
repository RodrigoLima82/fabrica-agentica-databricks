// Imagens coladas nos prompts (server/uploads.ts): tipos aceitos, tamanho, nome seguro e git.
// Tudo em pastas temporárias; nenhum repositório real é tocado.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IMAGE_TYPES, MAX_IMAGE_BYTES, excludeFabricaDir, safeBaseName, saveImage } from '../uploads.ts';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-uploads-'));
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

before(() => {
  mkdirSync(TMP, { recursive: true });
});
after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('nome do arquivo', () => {
  test('safeBaseName tira caminho, acento e símbolo: nunca sai "/" nem ".."', () => {
    const cases: [string, string][] = [
      ['../../etc/passwd.png', 'etc-passwd'],
      ['Captura de Tela 2026-12-05.png', 'Captura-de-Tela-2026-12-05'],
      ['ação final.jpg', 'acao-final'],
    ];
    for (const [input, out] of cases) {
      assert.equal(safeBaseName(input), out, input);
      assert.doesNotMatch(safeBaseName(input), /[/.]/);
    }
  });

  test('nome vazio ou só com símbolos vira "imagem"; nome longo é cortado em 40', () => {
    assert.equal(safeBaseName(''), 'imagem');
    assert.equal(safeBaseName('!!!.png'), 'imagem');
    assert.equal(safeBaseName('a'.repeat(100)).length, 40);
  });
});

describe('saveImage', () => {
  test('grava o PNG dentro da pasta, com permissão 0600 e o conteúdo decodificado', async () => {
    const dir = join(TMP, 'uploads-png');
    const file = await saveImage(dir, 'print', 'image/png', PNG_1x1);
    assert.equal(dirname(file), dir);
    assert.match(file, /\.png$/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(file), Buffer.from(PNG_1x1, 'base64'));
  });

  test('os tipos aceitos viram a extensão certa', async () => {
    assert.deepEqual(IMAGE_TYPES, { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' });
    const dir = join(TMP, 'uploads-jpg');
    const file = await saveImage(dir, 'foto', 'image/jpeg', PNG_1x1);
    assert.match(file, /\.jpg$/);
  });

  test('SVG e outros formatos fora da lista são recusados', async () => {
    await assert.rejects(saveImage(join(TMP, 'x'), 'a', 'image/svg+xml', PNG_1x1), /formato não suportado/);
    await assert.rejects(saveImage(join(TMP, 'x'), 'a', 'text/html', PNG_1x1), /formato não suportado/);
  });

  test('dado vazio ou que não é base64 válido vira "imagem vazia"', async () => {
    await assert.rejects(saveImage(join(TMP, 'x'), 'a', 'image/png', ''), /imagem vazia/);
    await assert.rejects(saveImage(join(TMP, 'x'), 'a', 'image/png', '!!!!'), /imagem vazia/);
  });

  test('imagem acima de 10 MB é recusada', async () => {
    assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64');
    await assert.rejects(saveImage(join(TMP, 'x'), 'a', 'image/png', big), /maior que 10 MB/);
  });

  test('nome com ../ não faz o arquivo sair da pasta de destino', async () => {
    const dir = join(TMP, 'uploads-trav');
    const file = await saveImage(dir, '../../../../tmp/evil', 'image/png', PNG_1x1);
    assert.equal(dirname(file), dir);
    assert.ok(!existsSync(join(TMP, 'evil.png')));
  });

  test('pasta que não é repositório git não faz a gravação falhar', async () => {
    const dir = join(TMP, 'sem-git');
    mkdirSync(dir, { recursive: true });
    const file = await saveImage(dir, 'x', 'image/png', PNG_1x1, dir);
    assert.ok(existsSync(file));
  });

  test('em repositório git, .fabrica/ entra no .git/info/exclude uma só vez', async () => {
    const repo = join(TMP, 'repo-temp');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    await saveImage(repo, 'a', 'image/png', PNG_1x1, repo);
    await excludeFabricaDir(repo);
    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(exclude.split('\n').filter((l) => l === '.fabrica/').length, 1);
  });
});
