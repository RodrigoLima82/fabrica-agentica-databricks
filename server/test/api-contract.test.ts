// Contrato HTTP e WebSocket do servidor (server/main.ts), numa instância isolada.
//
// O servidor sobe como processo filho em 127.0.0.1, numa porta livre entre 8200 e 8299, com
// FABRICA_HOME, FABRICA_CLAUDE_DIR e socket tmux próprios: nada do Fábrica real é tocado.
// Um `claude` falso (sleep) fica em $FABRICA_HOME/bin, que é o primeiro item do PATH de
// cleanEnv(): criar agente passa pelo caminho de verdade (launch.sh, sessão tmux, store),
// mas nunca inicia o Claude nem gasta tokens.
//
// NÃO são chamadas aqui: /api/mestre/ask, /api/residente/summarize, /api/teams/plan com
// objetivo válido e /api/schedules/:id/run (chamam o Claude de verdade) e /api/pick-folder
// (abre o seletor de pastas do macOS e bloqueia até 180 s).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = mkdtempSync(join(tmpdir(), 'fabrica-api-'));
const FABRICA_HOME = join(TMP, 'fabrica');
const CLAUDE_DIR = join(TMP, 'claude');
const SOCK = `fab-api-test-${process.pid}`;

// Antes de importar qualquer módulo do servidor: o banco e o socket vêm do ambiente.
process.env.FABRICA_HOME = FABRICA_HOME;
process.env.FABRICA_CLAUDE_DIR = CLAUDE_DIR;
process.env.FABRICA_TMUX_SOCKET = SOCK;
const db = await import('../db.ts');

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const TMUX = hasTmux();
const SKIP_TMUX = TMUX ? false : 'tmux ausente: rotas com sessão real não testadas';

// Agentes semeados no banco antes de o servidor subir (o store os restaura no construtor).
const SEEDS = [
  { id: 'vivo-api', name: 'Vivo API', live: true }, // sessão tmux `cat` de verdade
  { id: 'morto-api', name: 'Morto API', live: false }, // sessão tmux que nunca existiu: painel morreu
  { id: 'matar-api', name: 'Matar API', live: true }, // para testar kill/forget
];

let PORT = 0;
let TOKEN = '';
let child: ChildProcess | null = null;
let childErr = '';

function tmuxCli(args: string[]): string {
  return execFileSync('tmux', ['-L', SOCK, ...args], { encoding: 'utf8' });
}

async function freePort(): Promise<number> {
  for (let p = 8200; p <= 8299; p++) {
    const free = await new Promise<boolean>((res) => {
      const srv = createServer();
      srv.once('error', () => res(false));
      srv.listen(p, '127.0.0.1', () => srv.close(() => res(true)));
    });
    if (free) return p;
  }
  throw new Error('nenhuma porta livre entre 8200 e 8299');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => Promise<boolean> | boolean, ms = 4000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(100);
  }
  return false;
}

interface Resp {
  status: number;
  json: any;
  text: string;
}

/** Chamada HTTP crua (node:http), para controlar Host, Origin e Sec-Fetch-Site. */
function api(path: string, o: { method?: string; headers?: Record<string, string>; body?: unknown; raw?: string | Buffer } = {}): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const payload = o.raw !== undefined ? Buffer.from(o.raw) : o.body !== undefined ? Buffer.from(JSON.stringify(o.body)) : undefined;
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    let got = false;
    const req = request({ host: '127.0.0.1', port: PORT, path, method: o.method ?? 'GET', headers }, (res) => {
      got = true;
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    // Um 413 chega antes de o corpo terminar de subir: o erro de escrita não importa se a resposta já veio.
    req.on('error', (e) => {
      if (!got) reject(e);
    });
    if (payload) req.end(payload);
    else req.end();
  });
}

const auth = (extra: Record<string, string> = {}) => ({ 'x-fabrica-token': TOKEN, ...extra });
const tokenShapeOk = (t: unknown) => typeof t === 'string' && /^[0-9a-f]{48}$/.test(t);

function wsOpen(path: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; messages: unknown[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers });
    const messages: unknown[] = [];
    ws.on('message', (d: Buffer, isBinary: boolean) => messages.push(isBinary ? d : JSON.parse(String(d))));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

before(async () => {
  for (const dir of [FABRICA_HOME, join(FABRICA_HOME, 'bin'), CLAUDE_DIR]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(FABRICA_HOME, 'bin', 'claude'), '#!/bin/sh\nexec sleep 600\n', { mode: 0o755 });

  db.getDb(join(FABRICA_HOME, 'fabrica.db'));
  for (const s of SEEDS) {
    const sid = randomUUID();
    db.kvPut('agents', s.id, {
      id: s.id,
      name: s.name,
      cwd: TMP,
      sessionId: sid,
      linkedSessionIds: [sid],
      tmuxSession: s.id,
      createdAt: Date.now(),
      emoji: '🧪',
    });
  }
  db.insertEvent({ uid: 'vivo-api:e1', agentKey: 'vivo-api', agentName: 'Vivo API', ts: Date.now(), kind: 'say', title: 'Oi do agente de teste', detail: undefined });

  if (TMUX) {
    for (const s of SEEDS.filter((x) => x.live)) tmuxCli(['new-session', '-d', '-s', s.id, '-x', '100', '-y', '30', '-c', TMP, 'cat']);
  }

  PORT = await freePort();
  child = spawn(process.execPath, ['server/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      FABRICA_PORT: String(PORT),
      FABRICA_HOME,
      FABRICA_CLAUDE_DIR: CLAUDE_DIR,
      FABRICA_TMUX_SOCKET: SOCK,
      FABRICA_TERMINAL: 'tmux', // as sessões semeadas são de tmux (socket de teste próprio)
      FABRICA_NO_NOTIFY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d: Buffer) => (childErr += d.toString()));
  child.stdout?.on('data', () => {});

  const ok = await until(async () => {
    if (child!.exitCode !== null) throw new Error(`servidor saiu cedo (código ${child!.exitCode}): ${childErr.slice(-600)}`);
    try {
      return (await api('/api/bootstrap', { headers: { 'sec-fetch-site': 'same-origin' } })).status === 200;
    } catch {
      return false;
    }
  }, 20000);
  assert.ok(ok, `servidor não respondeu a tempo: ${childErr.slice(-600)}`);
  const boot = await api('/api/bootstrap', { headers: { 'sec-fetch-site': 'same-origin' } });
  TOKEN = boot.json.token;
});

after(async () => {
  // Só o processo que iniciamos e o socket tmux que criamos.
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await until(() => child!.exitCode !== null, 3000);
  }
  if (TMUX) {
    try {
      tmuxCli(['kill-server']);
    } catch {
      /* já tinha encerrado */
    }
  }
  rmSync(TMP, { recursive: true, force: true });
});

// ---------------- borda: token, Host e Origin ----------------

describe('borda HTTP: token, Host e Origin', () => {
  test('bootstrap entrega o token só para pedidos da mesma origem', async () => {
    const ok = await api('/api/bootstrap', { headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(ok.status, 200);
    assert.ok(tokenShapeOk(ok.json.token), 'token deve ter 48 hex');
    assert.equal(ok.json.port, PORT);
    // Build do painel: o nome do bundle (o painel recarrega sozinho quando ele muda); null sem web/dist.
    const dist = join(ROOT, 'web', 'dist', 'index.html');
    if (existsSync(dist)) assert.equal(ok.json.build, readFileSync(dist, 'utf8').match(/\/assets\/index-[\w-]+\.js/)?.[0]);
    else assert.equal(ok.json.build, null);

    const cross = await api('/api/bootstrap', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(cross.status, 403);
    assert.equal(cross.json.error, 'origem não permitida');
  });

  test('arquivo do token existe e é legível só pelo dono (0600)', () => {
    const tokenFile = join(FABRICA_HOME, 'token');
    assert.ok(existsSync(tokenFile));
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  });

  test('Host que não é 127.0.0.1 nem localhost é recusado (proteção contra DNS rebinding)', async () => {
    for (const host of [`evil.example:${PORT}`, '127.0.0.1', `localhost.evil.example:${PORT}`]) {
      const r = await api('/api/bootstrap', { headers: { host, 'sec-fetch-site': 'same-origin' } });
      assert.equal(r.status, 403, `Host ${host}`);
      assert.equal(r.json.error, 'host não permitido', `Host ${host}`);
    }
    const r = await api('/api/agents', { headers: auth({ host: `evil.example:${PORT}` }) });
    assert.equal(r.status, 403, 'Host estranho bloqueia /api mesmo com token');
  });

  test('Origin de outra origem é recusado em /api/* mesmo com token', async () => {
    for (const origin of ['https://evil.example', 'null']) {
      const r = await api('/api/agents', { headers: auth({ origin }) });
      assert.equal(r.status, 403, `Origin ${origin}`);
      assert.equal(r.json.error, 'origem não permitida', `Origin ${origin}`);
    }
    const mine = await api('/api/agents', { headers: auth({ origin: `http://127.0.0.1:${PORT}` }) });
    assert.equal(mine.status, 200);
  });

  test('rotas /api/* exigem token (401), com ou sem método GET', async () => {
    const gets = [
      '/api/agents',
      '/api/alerts',
      '/api/roles',
      '/api/settings/notify',
      '/api/mestre',
      '/api/timeline',
      '/api/cwds',
      '/api/teams',
      '/api/residente/state',
      '/api/schedules',
      '/api/recipes',
      '/api/quadro',
      '/api/agents/vivo-api/feed',
    ];
    for (const p of gets) {
      const r = await api(p);
      assert.equal(r.status, 401, `GET ${p} sem token`);
      assert.equal(r.json.error, 'token inválido', `GET ${p}`);
    }
    const post = await api('/api/agents', { method: 'POST', body: { name: 'x' } });
    assert.equal(post.status, 401, 'POST /api/agents sem token');
    const wrong = await api('/api/agents', { headers: { 'x-fabrica-token': 'deadbeef' } });
    assert.equal(wrong.status, 401, 'token errado');
  });

  test(
    'token na query string (?t=) não deve valer para rotas HTTP, só para o WebSocket',
    {},
    async () => {
      const r = await api(`/api/agents?t=${TOKEN}`);
      assert.equal(r.status, 401);
    },
  );
});

// ---------------- roteamento e métodos ----------------

describe('roteamento e métodos', () => {
  test('rota desconhecida com token devolve 404', async () => {
    const r = await api('/api/nao-existe', { headers: auth() });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'rota não encontrada');
  });

  test(
    'método errado em rota existente deveria devolver 405, não 404',
    {},
    async () => {
      const r = await api('/api/agents', { method: 'DELETE', headers: auth() });
      assert.equal(r.status, 405);
    },
  );

  test('método não-GET fora de /api devolve 405', async () => {
    const r = await api('/', { method: 'POST' });
    assert.equal(r.status, 405);
    assert.equal(r.json.error, 'método não permitido');
  });

  test('traversal pelo estático é barrado (403), sem vazar arquivo do servidor', async () => {
    const r = await api('/..%2F..%2Fserver%2Fconfig.ts');
    assert.equal(r.status, 403);
    assert.ok(!r.text.includes("from 'node:os'"), 'não pode devolver o código de config.ts');
  });

  test(
    'caminho de estático mal codificado não deveria devolver 500',
    {},
    async () => {
      const r = await api('/%E0%A4%A');
      assert.ok(r.status < 500, `status ${r.status}`);
    },
  );

  test('WebSocket /ws/events sem token é recusado com 403', async () => {
    await assert.rejects(wsOpen('/ws/events'), /403/);
  });

  test('WebSocket /ws/events com token recebe o snapshot inicial', async () => {
    const { ws, messages } = await wsOpen('/ws/events', auth());
    try {
      const got = await until(() => messages.length > 0, 3000);
      assert.ok(got, 'snapshot não chegou');
      const snap = messages[0] as { type: string; agents: unknown[]; alerts: unknown[]; teams: unknown[] };
      assert.equal(snap.type, 'snapshot');
      assert.ok(Array.isArray(snap.agents));
      assert.ok(Array.isArray(snap.alerts));
      assert.ok(Array.isArray(snap.teams));
    } finally {
      ws.close();
    }
  });

  test('WebSocket de agente inexistente é recusado com 404', async () => {
    await assert.rejects(wsOpen('/ws/term/nao-existe', auth()), /404/);
  });

  test('WebSocket com caminho desconhecido é derrubado', async () => {
    await assert.rejects(wsOpen('/ws/outro', auth()));
  });
});

// ---------------- agente inexistente e chave mal formada ----------------

describe('agente inexistente', () => {
  test('todas as rotas por chave devolvem 404 "agente não encontrado"', async () => {
    const cases: [string, string, unknown?][] = [
      ['GET', '/api/agents/nao-existe/feed'],
      ['GET', '/api/agents/nao-existe/screen'],
      ['POST', '/api/agents/nao-existe/prompt', { text: 'oi' }],
      ['POST', '/api/agents/nao-existe/interrupt'],
      ['POST', '/api/agents/nao-existe/exit'],
      ['POST', '/api/agents/nao-existe/model', { model: 'sonnet' }],
      ['POST', '/api/agents/nao-existe/nick', { nick: 'x' }],
      ['POST', '/api/agents/nao-existe/kill'],
      ['POST', '/api/agents/nao-existe/forget'],
      ['POST', '/api/agents/nao-existe/open-cmux'],
      ['POST', '/api/agents/nao-existe/focus'],
    ];
    for (const [method, path, body] of cases) {
      const r = await api(path, { method, headers: auth(), body });
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.equal(r.json.error, 'agente não encontrado', `${method} ${path}`);
    }
  });

  test(
    'chave com percent-encoding inválido não deveria devolver 500',
    {},
    async () => {
      const r = await api('/api/agents/%E0%A4%A/feed', { headers: auth() });
      assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
    },
  );
});

// ---------------- criação de agente: validação e caminho feliz ----------------

describe('POST /api/agents: validação', () => {
  test('sem nome devolve 400', async () => {
    const r = await api('/api/agents', { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'nome é obrigatório');
    const blank = await api('/api/agents', { method: 'POST', headers: auth(), body: { name: '   ' } });
    assert.equal(blank.status, 400);
  });

  test('pasta que não existe devolve 400 com o caminho', async () => {
    const r = await api('/api/agents', { method: 'POST', headers: auth(), body: { name: 'Teste', cwd: join(TMP, 'nao-existe') } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /^pasta não existe: /);
  });

  test('JSON inválido devolve 400', async () => {
    const r = await api('/api/agents', { method: 'POST', headers: auth(), raw: '{"name": ' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'JSON inválido');
  });

  test(
    'corpo JSON que não é objeto (null) deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/agents', { method: 'POST', headers: auth(), raw: 'null' });
      assert.equal(r.status, 400);
    },
  );

  test(
    'nome que não é texto deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/agents', { method: 'POST', headers: auth(), body: { name: 5 } });
      assert.equal(r.status, 400);
    },
  );

  test('corpo acima de 4 MB devolve 413', async () => {
    const r = await api('/api/agents', { method: 'POST', headers: auth(), raw: '{"name":"' + 'a'.repeat(4 * 1024 * 1024 + 10) + '"}' });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'corpo grande demais');
  });

  test('permissionMode válido (plan) cria agente com launch.sh correto (sem bypass)', { skip: SKIP_TMUX }, async () => {
    const r = await api('/api/agents', { method: 'POST', headers: auth(), body: { name: 'Plano API', cwd: TMP, permissionMode: 'plan' } });
    assert.equal(r.status, 201);
    assert.equal(r.json.permissionMode, 'plan');
    const launch = join(FABRICA_HOME, 'agents', r.json.id, 'launch.sh');
    const script = readFileSync(launch, 'utf8');
    assert.match(script, /--permission-mode 'plan'/);
    assert.doesNotMatch(script, /bypass/i);
    // limpeza: sessão e registro desta criação de teste
    await api(`/api/agents/${r.json.id}/kill`, { method: 'POST', headers: auth() });
    await api(`/api/agents/${r.json.id}/forget`, { method: 'POST', headers: auth() });
  });

  test(
    'permissionMode inexistente é recusado (no Mac, "Sem perguntas"/bypassPermissions é opção legítima)',
    { skip: SKIP_TMUX },
    async () => {
      const r = await api('/api/agents', { method: 'POST', headers: auth(), body: { name: 'Modo API', cwd: TMP, permissionMode: 'modo-que-nao-existe' } });
      assert.equal(r.status, 400, `esperava 400, veio ${r.status}`);
    },
  );
});

// ---------------- agente vivo (sessão tmux `cat`) ----------------

describe('agente com sessão tmux viva (vivo-api)', { skip: SKIP_TMUX }, () => {
  test('GET /api/agents lista o agente semeado com a sessão tmux', async () => {
    const r = await api('/api/agents', { headers: auth() });
    assert.equal(r.status, 200);
    const a = (r.json as { key: string; tmux?: { session: string; alive: boolean } }[]).find((x) => x.key === 'vivo-api');
    assert.ok(a, 'vivo-api deveria aparecer');
    assert.equal(a!.tmux?.session, 'vivo-api');
    assert.equal(a!.tmux?.alive, true);
  });

  test('screen devolve o texto da tela via tmux', async () => {
    const r = await api('/api/agents/vivo-api/screen', { headers: auth() });
    assert.equal(r.status, 200);
    assert.equal(r.json.via, 'tmux');
    assert.equal(typeof r.json.text, 'string');
  });

  test('prompt vazio ou só com espaços devolve 400', async () => {
    for (const body of [{}, { text: '   ' }]) {
      const r = await api('/api/agents/vivo-api/prompt', { method: 'POST', headers: auth(), body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'texto vazio');
    }
  });

  test(
    'prompt que não é texto deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/agents/vivo-api/prompt', { method: 'POST', headers: auth(), body: { text: 5 } });
      assert.equal(r.status, 400);
    },
  );

  test('prompt chega à sessão: o eco do `cat` aparece na tela', async () => {
    const r = await api('/api/agents/vivo-api/prompt', { method: 'POST', headers: auth(), body: { text: 'eco-api-1' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, via: 'tmux' });
    const seen = await until(async () => (await api('/api/agents/vivo-api/screen', { headers: auth() })).json.text.includes('eco-api-1'), 4000);
    assert.ok(seen, 'o texto enviado deveria aparecer na tela');
  });

  test('interrupt envia Escape e devolve ok', async () => {
    const r = await api('/api/agents/vivo-api/interrupt', { method: 'POST', headers: auth() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });

  test('model rejeita nomes fora do padrão com 400 "modelo inválido"', async () => {
    const bad = ['', 'a', 'x'.repeat(61), 'sonnet; rm -rf /', 'opus $(id)'];
    for (const model of bad) {
      const r = await api('/api/agents/vivo-api/model', { method: 'POST', headers: auth(), body: { model } });
      assert.equal(r.status, 400, `model ${JSON.stringify(model)}`);
      assert.equal(r.json.error, 'modelo inválido');
    }
    const none = await api('/api/agents/vivo-api/model', { method: 'POST', headers: auth(), body: {} });
    assert.equal(none.status, 400);
  });

  test(
    'model que não é texto deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/agents/vivo-api/model', { method: 'POST', headers: auth(), body: { model: 5 } });
      assert.equal(r.status, 400);
    },
  );

  test('model válido envia /model à sessão', async () => {
    const r = await api('/api/agents/vivo-api/model', { method: 'POST', headers: auth(), body: { model: 'sonnet' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    const seen = await until(async () => (await api('/api/agents/vivo-api/screen', { headers: auth() })).json.text.includes('/model sonnet'), 4000);
    assert.ok(seen, '/model sonnet deveria aparecer na tela');
  });

  test('nick é aparado e limitado a 40 caracteres; vazio remove', async () => {
    // A lista é reconstruída pelo tick do store (assíncrono): por isso o polling.
    const nickOf = async () => ((await api('/api/agents', { headers: auth() })).json as { key: string; nick?: string }[]).find((x) => x.key === 'vivo-api')?.nick;
    const setNick = (nick: string) => api('/api/agents/vivo-api/nick', { method: 'POST', headers: auth(), body: { nick } });

    const r = await setNick('  Ana Paula  ');
    assert.equal(r.status, 200);
    assert.ok(await until(async () => (await nickOf()) === 'Ana Paula', 4000), 'nick aparado deveria aparecer na lista');

    await setNick('y'.repeat(100));
    assert.ok(await until(async () => (await nickOf())?.length === 40, 4000), 'nick deveria ter no máximo 40 caracteres');

    await setNick('');
    assert.ok(await until(async () => (await nickOf()) === undefined, 4000), 'nick vazio deveria remover o apelido');
  });

  test(
    'nick que não é texto deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/agents/vivo-api/nick', { method: 'POST', headers: auth(), body: { nick: 5 } });
      assert.equal(r.status, 400);
    },
  );

  test('feed devolve os eventos gravados do agente', async () => {
    const r = await api('/api/agents/vivo-api/feed', { headers: auth() });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json));
    assert.ok(r.json.some((e: { title: string }) => e.title === 'Oi do agente de teste'));
  });
});

describe('agente com sessão tmux morta (morto-api)', { skip: SKIP_TMUX }, () => {
  test(
    'prompt para sessão morta deveria devolver 4xx claro, não 500',
    {},
    async () => {
      const r = await api('/api/agents/morto-api/prompt', { method: 'POST', headers: auth(), body: { text: 'oi' } });
      assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
    },
  );

  test('kill em sessão que já não existe devolve ok (idempotente)', async () => {
    const r = await api('/api/agents/morto-api/kill', { method: 'POST', headers: auth() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });

  test('forget remove o agente da lista', async () => {
    const r = await api('/api/agents/morto-api/forget', { method: 'POST', headers: auth() });
    assert.equal(r.status, 200);
    const gone = await until(async () => {
      const list = (await api('/api/agents', { headers: auth() })).json as { key: string }[];
      return !list.some((x) => x.key === 'morto-api');
    }, 4000);
    assert.ok(gone, 'agente esquecido deveria sair da lista no próximo ciclo');
  });
});

describe('matar duas vezes (matar-api)', { skip: SKIP_TMUX }, () => {
  test('kill é idempotente: a segunda chamada também devolve ok', async () => {
    const first = await api('/api/agents/matar-api/kill', { method: 'POST', headers: auth() });
    assert.equal(first.status, 200);
    const second = await api('/api/agents/matar-api/kill', { method: 'POST', headers: auth() });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, { ok: true });
  });
});

// ---------------- sessões: retomar conversas ----------------

describe('sessões: listar e retomar', { skip: SKIP_TMUX }, () => {
  const SID = randomUUID();
  const encoded = TMP.replace(/[^a-zA-Z0-9]/g, '-');
  let agentId = '';

  before(() => {
    const dir = join(CLAUDE_DIR, 'projects', encoded);
    mkdirSync(dir, { recursive: true });
    const l = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
    writeFileSync(
      join(dir, `${SID}.jsonl`),
      l({ type: 'user', cwd: TMP, sessionId: SID, timestamp: new Date(Date.now() - 3600_000).toISOString(), message: { role: 'user', content: 'Refatorar o módulo de cobrança' }, uuid: randomUUID() }) +
        l({ type: 'assistant', cwd: TMP, sessionId: SID, timestamp: new Date(Date.now() - 3500_000).toISOString(), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'feito' }] }, uuid: randomUUID() }) +
        l({ type: 'custom-title', customTitle: 'cobrança', sessionId: SID }),
    );
  });

  test('GET /api/sessions lista a conversa com o comando para retomar no terminal', async () => {
    const r = await api('/api/sessions', { headers: auth() });
    assert.equal(r.status, 200);
    const s = (r.json as any[]).find((x) => x.id === SID);
    assert.ok(s, 'a sessão semeada deveria aparecer');
    assert.equal(s.cwd, TMP);
    assert.equal(s.customTitle, 'cobrança');
    assert.equal(s.liveAgentKey, undefined);
    assert.equal(s.resumeCommand, `cd '${TMP}' && claude --resume ${SID}`);
  });

  test('GET /api/sessions: limit fora da faixa devolve 400; sem token, 401', async () => {
    assert.equal((await api('/api/sessions?limit=0', { headers: auth() })).status, 400);
    assert.equal((await api('/api/sessions?limit=abc', { headers: auth() })).status, 400);
    assert.equal((await api('/api/sessions')).status, 401);
  });

  test('retomar: id inválido 400, sessão desconhecida 404', async () => {
    assert.equal((await api('/api/sessions/..%2F..%2Fetc/resume', { method: 'POST', headers: auth(), body: {} })).status, 400);
    assert.equal((await api(`/api/sessions/${randomUUID()}/resume`, { method: 'POST', headers: auth(), body: {} })).status, 404);
  });

  test('retomar cria um agente com claude --resume na pasta da conversa', async () => {
    const r = await api(`/api/sessions/${SID}/resume`, { method: 'POST', headers: auth(), body: { permissionMode: 'plan' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.reused, false);
    agentId = r.json.agent.id;
    assert.equal(r.json.agent.cwd, TMP);
    assert.equal(r.json.agent.sessionId, SID);
    assert.match(agentId, /^cobranca-/);
    const script = readFileSync(join(FABRICA_HOME, 'agents', agentId, 'launch.sh'), 'utf8');
    assert.match(script, new RegExp(`--resume '${SID}'`));
    assert.doesNotMatch(script, /--session-id/);
    assert.match(script, /--permission-mode 'plan'/);
  });

  test('a mesma conversa aberta não é retomada de novo (409 com o agente que a usa)', async () => {
    const seen = await until(async () => ((await api('/api/agents', { headers: auth() })).json as any[]).some((a) => a.key === agentId && a.state !== 'ended'), 6000);
    assert.ok(seen, 'o agente retomado deveria aparecer vivo');
    const r = await api(`/api/sessions/${SID}/resume`, { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 409);
    assert.equal(r.json.agentKey, agentId);
    const live = ((await api('/api/sessions', { headers: auth() })).json as any[]).find((x) => x.id === SID);
    assert.equal(live.liveAgentKey, agentId);
    const again = await api(`/api/agents/${agentId}/resume`, { method: 'POST', headers: auth(), body: {} });
    assert.equal(again.status, 409, 'agente rodando não precisa retomar');
  });

  test('encerrado, o agente retoma a própria conversa pelo painel (mesmo id, mesmo modo)', async () => {
    assert.equal((await api(`/api/agents/${agentId}/kill`, { method: 'POST', headers: auth() })).status, 200);
    const r = await api(`/api/agents/${agentId}/resume`, { method: 'POST', headers: auth(), body: { prompt: 'continue' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.reused, true);
    assert.equal(r.json.agent.id, agentId);
    const dir = join(FABRICA_HOME, 'agents', agentId);
    const script = readFileSync(join(dir, 'launch.sh'), 'utf8');
    assert.match(script, new RegExp(`--resume '${SID}'`));
    assert.match(script, /--permission-mode 'plan'/);
    assert.equal(readFileSync(join(dir, 'prompt.md'), 'utf8'), 'continue');
    assert.ok(tmuxCli(['list-sessions', '-F', '#{session_name}']).split('\n').includes(agentId), 'a sessão tmux deveria estar de pé de novo');
  });

  test('pela lista, uma conversa encerrada reaproveita o agente que a usou', async () => {
    await api(`/api/agents/${agentId}/kill`, { method: 'POST', headers: auth() });
    const s = await until(async () => {
      const x = ((await api('/api/sessions', { headers: auth() })).json as any[]).find((y) => y.id === SID);
      return !x.liveAgentKey && x.agentKey === agentId;
    }, 6000);
    assert.ok(s, 'depois de encerrar, a sessão deveria apontar o agente sem estar aberta');
    const r = await api(`/api/sessions/${SID}/resume`, { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 201);
    assert.equal(r.json.reused, true);
    assert.equal(r.json.agent.id, agentId);
  });

  test('agente cuja conversa não está no disco: retomar devolve 404 claro', async () => {
    const r = await api('/api/agents/matar-api/resume', { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 404);
    assert.match(r.json.error, /não está mais no disco/);
  });

  after(async () => {
    if (!agentId) return;
    await api(`/api/agents/${agentId}/kill`, { method: 'POST', headers: auth() });
    await api(`/api/agents/${agentId}/forget`, { method: 'POST', headers: auth() });
  });
});

// ---------------- upload de imagem ----------------

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('POST /api/upload', () => {
  test('sem imagem devolve 400', async () => {
    const r = await api('/api/upload', { method: 'POST', headers: auth(), body: { target: 'mestre' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'imagem ausente');
  });

  test('formato fora da lista (SVG) é recusado', async () => {
    const r = await api('/api/upload', { method: 'POST', headers: auth(), body: { target: 'mestre', mime: 'image/svg+xml', data: PNG_1x1 } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /formato não suportado/);
  });

  test('agente inexistente como destino devolve 404', async () => {
    const r = await api('/api/upload', { method: 'POST', headers: auth(), body: { agentKey: 'nao-existe', mime: 'image/png', data: PNG_1x1 } });
    assert.equal(r.status, 404);
  });

  test('nome com ../ não escapa da pasta de destino', async () => {
    const r = await api('/api/upload', {
      method: 'POST',
      headers: auth(),
      body: { target: 'mestre', mime: 'image/png', name: '../../../etc/passwd', data: PNG_1x1 },
    });
    assert.equal(r.status, 201);
    const dir = join(FABRICA_HOME, 'mestre', 'uploads');
    assert.ok(r.json.path.startsWith(dir + '/'), 'arquivo deve ficar em mestre/uploads');
    assert.ok(existsSync(r.json.path));
    assert.doesNotMatch(r.json.path.slice(dir.length), /\.\./);
  });

  test('corpo acima de 16 MB devolve 413', async () => {
    const r = await api('/api/upload', { method: 'POST', headers: auth(), raw: '{"data":"' + 'A'.repeat(16 * 1024 * 1024 + 10) + '"}' });
    assert.equal(r.status, 413);
  });
});

// ---------------- timeline, cwds, CLI, notificações, hook ----------------

describe('leitura e configuração', () => {
  test('timeline filtra por agente e devolve os eventos gravados', async () => {
    const r = await api('/api/timeline?agent=vivo-api&since=0', { headers: auth() });
    assert.equal(r.status, 200);
    assert.ok(r.json.some((e: { title: string }) => e.title === 'Oi do agente de teste'));
  });

  test(
    'timeline com limit não numérico não deveria devolver 500',
    {},
    async () => {
      const r = await api('/api/timeline?limit=abc', { headers: auth() });
      assert.ok(r.status < 500, `status ${r.status}`);
    },
  );

  test('cwds devolve as pastas dos agentes, sem repetição e em ordem', async () => {
    const r = await api('/api/cwds', { headers: auth() });
    assert.equal(r.status, 200);
    assert.ok(r.json.includes(TMP));
    assert.equal(new Set(r.json).size, r.json.length);
    assert.deepEqual(r.json, [...r.json].sort());
  });

  test('cli fora do Mestre: comandos exclusivos recusam com texto, sem erro', async () => {
    const r = await api('/api/cli', { method: 'POST', headers: auth(), body: { agent: '', cmd: 'agents' } });
    assert.equal(r.status, 200);
    assert.match(r.json.out, /exclusivo do Mestre/);
  });

  test('notificações: GET traz os booleanos; POST aplica só booleanos', async () => {
    const g = await api('/api/settings/notify', { headers: auth() });
    assert.equal(g.status, 200);
    for (const k of Object.keys(g.json)) assert.equal(typeof g.json[k], 'boolean', k);

    const p = await api('/api/settings/notify', { method: 'POST', headers: auth(), body: { needsYou: false, waiting: 'sim' } });
    assert.equal(p.status, 200);
    assert.equal(p.json.needsYou, false);
    assert.notEqual(p.json.waiting, 'sim', 'valor que não é booleano deve ser ignorado');
  });

  test(
    'notificações com corpo null deveriam devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/settings/notify', { method: 'POST', headers: auth(), raw: 'null' });
      assert.equal(r.status, 400);
    },
  );
});

// ---------------- residente ----------------

describe('residente', () => {
  test('state responde 200', async () => {
    const r = await api('/api/residente/state', { headers: auth() });
    assert.equal(r.status, 200);
  });

  test('dismiss sem id devolve 400; id desconhecido devolve 404', async () => {
    const none = await api('/api/residente/dismiss', { method: 'POST', headers: auth(), body: {} });
    assert.equal(none.status, 400);
    assert.equal(none.json.error, 'id do aviso é obrigatório');
    const unknown = await api('/api/residente/dismiss', { method: 'POST', headers: auth(), body: { id: 'nao-existe' } });
    assert.equal(unknown.status, 404);
  });

  test('seen: "close" grava lastSeen; "open" só lê (devolve o mesmo valor)', async () => {
    const close = await api('/api/residente/seen', { method: 'POST', headers: auth(), body: { phase: 'close' } });
    assert.equal(close.status, 200);
    assert.equal(typeof close.json.lastSeen, 'number');
    const open = await api('/api/residente/seen', { method: 'POST', headers: auth(), body: { phase: 'open' } });
    assert.equal(open.json.lastSeen, close.json.lastSeen);
  });

  test('teto diário: fora da faixa US$ 0,50 a 10.000 devolve 400', async () => {
    for (const dailyCapUSD of [0.1, 10001, 'abc', undefined]) {
      const r = await api('/api/residente/settings', { method: 'POST', headers: auth(), body: { dailyCapUSD } });
      assert.equal(r.status, 400, `dailyCapUSD ${String(dailyCapUSD)}`);
    }
    const ok = await api('/api/residente/settings', { method: 'POST', headers: auth(), body: { dailyCapUSD: 25 } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.dailyCapUSD, 25);
  });

  test(
    'teto diário com booleano (true) deveria ser recusado',
    {},
    async () => {
      const r = await api('/api/residente/settings', { method: 'POST', headers: auth(), body: { dailyCapUSD: true } });
      assert.equal(r.status, 400);
    },
  );

  test('capAction aceita warn/pause e rejeita valor inválido; budget/resume libera crédito extra', async () => {
    const bad = await api('/api/residente/settings', { method: 'POST', headers: auth(), body: { capAction: 'kill' } });
    assert.equal(bad.status, 400);
    const ok = await api('/api/residente/settings', { method: 'POST', headers: auth(), body: { capAction: 'pause' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.capAction, 'pause');

    const badResume = await api('/api/residente/budget/resume', { method: 'POST', headers: auth(), body: { addUSD: 0.1 } });
    assert.equal(badResume.status, 400);
    const resumed = await api('/api/residente/budget/resume', { method: 'POST', headers: auth(), body: { addUSD: 5 } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.spend.bonusToday, 5);
  });
});

describe('traces (unificados)', () => {
  test('GET /api/traces, /api/traces/summary e /api/traces/:id respondem corretamente', async () => {
    const list = await api('/api/traces', { headers: auth() });
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.json));

    const badLimit = await api('/api/traces?limit=999', { headers: auth() });
    assert.equal(badLimit.status, 400);

    const sum = await api('/api/traces/summary', { headers: auth() });
    assert.equal(sum.status, 200);
    assert.equal(typeof sum.json.totalTraces, 'number');

    const missing = await api('/api/traces/inexistente', { headers: auth() });
    assert.equal(missing.status, 404);
  });
});

// ---------------- times ----------------

describe('times (teams)', () => {
  test('lista começa vazia', async () => {
    const r = await api('/api/teams', { headers: auth() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, []);
  });

  test('plan sem objetivo devolve 400 (sem chamar o Claude)', async () => {
    for (const body of [{}, { goal: '   ' }]) {
      const r = await api('/api/teams/plan', { method: 'POST', headers: auth(), body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'descreva o objetivo do time');
    }
  });

  test('plan com pasta inexistente devolve 400 antes de qualquer chamada', async () => {
    const r = await api('/api/teams/plan', { method: 'POST', headers: auth(), body: { goal: 'algo', cwd: join(TMP, 'nao-existe') } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /^pasta não existe/);
  });

  test(
    'plan com objetivo que não é texto deveria devolver 400, não 500',
    {},
    async () => {
      const r = await api('/api/teams/plan', { method: 'POST', headers: auth(), body: { goal: 5 } });
      assert.equal(r.status, 400);
    },
  );

  test('criar time sem plano ou pasta devolve 400', async () => {
    const r = await api('/api/teams', { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'plano e pasta são obrigatórios');
  });

  test('criar time com pasta inexistente devolve 400', async () => {
    const r = await api('/api/teams', { method: 'POST', headers: auth(), body: { plan: { roles: [] }, cwd: join(TMP, 'nao-existe') } });
    assert.equal(r.status, 400);
  });

  test(
    'plano sem papéis devolve 400 (erro de validação do domínio), não 500',
    {},
    async () => {
      const r = await api('/api/teams', { method: 'POST', headers: auth(), body: { plan: {}, cwd: TMP } });
      assert.equal(r.status, 400);
    },
  );

  test('answer com resposta vazia devolve 400', async () => {
    const r = await api('/api/teams/qualquer/answer', { method: 'POST', headers: auth(), body: { qid: 'q', answer: '   ' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'resposta vazia');
  });

  test(
    'answer para time inexistente deveria devolver 404, não 500',
    {},
    async () => {
      const r = await api('/api/teams/nao-existe/answer', { method: 'POST', headers: auth(), body: { qid: 'q', answer: 'ok' } });
      assert.equal(r.status, 404);
    },
  );

  test(
    'stop de time inexistente deveria devolver 404, não 500',
    {},
    async () => {
      const r = await api('/api/teams/nao-existe/stop', { method: 'POST', headers: auth() });
      assert.equal(r.status, 404);
    },
  );

  test('forget de time inexistente é idempotente (200)', async () => {
    const r = await api('/api/teams/nao-existe/forget', { method: 'POST', headers: auth() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });
});

// ---------------- agendados ----------------

describe('agendados (schedules)', () => {
  test('listas de leitura respondem 200', async () => {
    const list = await api('/api/schedules', { headers: auth() });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json, []);
    const recipes = await api('/api/recipes', { headers: auth() });
    assert.equal(recipes.status, 200);
    assert.ok(Array.isArray(recipes.json) && recipes.json.length > 0);
    const quadro = await api('/api/quadro', { headers: auth() });
    assert.equal(quadro.status, 200);
    assert.deepEqual(quadro.json, []);
  });

  test('validação do agendado: cada campo obrigatório com mensagem própria', async () => {
    const cases: [unknown, string][] = [
      [{}, 'dê um nome ao agendado'],
      [{ name: 'x' }, 'escreva a missão do agente'],
      [{ name: 'x', mission: 'y' }, 'escolha a pasta de trabalho'],
      [{ name: 'x', mission: 'y', cwd: join(TMP, 'nao-existe') }, 'pasta não existe'],
      [{ name: 'x', mission: 'y', cwd: TMP, model: 'sonnet; rm' }, 'modelo inválido'],
    ];
    for (const [body, msg] of cases) {
      const r = await api('/api/schedules', { method: 'POST', headers: auth(), body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.json.error, new RegExp(msg));
    }
  });

  test('missão com mais de 4000 caracteres devolve 400', async () => {
    const r = await api('/api/schedules', { method: 'POST', headers: auth(), body: { name: 'x', mission: 'y'.repeat(4001), cwd: TMP } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /missão muito longa/);
  });

  test('criar, editar e apagar agendado (desligado, para não disparar nada)', async () => {
    const created = await api('/api/schedules', {
      method: 'POST',
      headers: auth(),
      body: { name: 'Teste API', mission: 'Resumir a pasta', cwd: TMP, enabled: false },
    });
    assert.equal(created.status, 201);
    const id = created.json.id as string;
    assert.ok(id);

    const edited = await api(`/api/schedules/${id}`, { method: 'POST', headers: auth(), body: { name: 'Teste API 2', mission: 'Resumir de novo', cwd: TMP, enabled: false } });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.name, 'Teste API 2');

    const runs = await api(`/api/schedules/${id}/runs`, { headers: auth() });
    assert.equal(runs.status, 200);
    assert.deepEqual(runs.json, []);

    const del = await api(`/api/schedules/${id}/delete`, { method: 'POST', headers: auth() });
    assert.equal(del.status, 200);
    const after = await api('/api/schedules', { headers: auth() });
    assert.deepEqual(after.json, []);
  });

  test('agendado inexistente devolve 404 em editar, apagar, rodar e listar execuções', async () => {
    const edit = await api('/api/schedules/nao-existe', { method: 'POST', headers: auth(), body: { name: 'x', mission: 'y', cwd: TMP } });
    assert.equal(edit.status, 404);
    const del = await api('/api/schedules/nao-existe/delete', { method: 'POST', headers: auth() });
    assert.equal(del.status, 404);
    const run = await api('/api/schedules/nao-existe/run', { method: 'POST', headers: auth() });
    assert.equal(run.status, 404);
    const runs = await api('/api/schedules/nao-existe/runs', { headers: auth() });
    assert.equal(runs.status, 404);
    assert.equal(runs.json.error, 'agendado não encontrado');
  });

  test('chave de agendado com percent-encoding inválido devolve 400 (o guard do scheduler converte)', async () => {
    const r = await api('/api/schedules/%E0%A4%A/runs', { headers: auth() });
    assert.equal(r.status, 400);
  });
});

// ---------------- hook ----------------

describe('hook de sessão', () => {
  test('POST /api/hook com token e payload vazio responde 200', async () => {
    const r = await api('/api/hook', { method: 'POST', headers: auth(), body: {} });
    assert.equal(r.status, 200);
  });

  test('POST /api/hook sem token é recusado com 401', async () => {
    const r = await api('/api/hook', { method: 'POST', body: {} });
    assert.equal(r.status, 401);
  });
});

// ---------------- WebSocket do terminal (tmux) ----------------

describe('WebSocket do terminal de um agente vivo', { skip: SKIP_TMUX }, () => {
  test('/ws/term/vivo-api manda o tamanho e repassa o que o navegador digita', async () => {
    const { ws, messages } = await wsOpen('/ws/term/vivo-api', auth());
    try {
      const gotSize = await until(() => messages.some((m) => typeof m === 'object' && m !== null && (m as { t?: string }).t === 'size'), 4000);
      assert.ok(gotSize, 'deveria mandar {t:"size"} ao abrir');
      ws.send(JSON.stringify({ t: 'i', d: 'ws-eco-1' }));
      const echoed = await until(async () => (await api('/api/agents/vivo-api/screen', { headers: auth() })).json.text.includes('ws-eco-1'), 4000);
      assert.ok(echoed, 'entrada pelo WebSocket deveria chegar à sessão');
    } finally {
      ws.close();
    }
  });
});
