// Uma Fábrica por pessoa dentro do container do Databricks Apps.
//
// O proxy do Apps já autentica (SSO) e manda, em toda requisição, quem é a pessoa (X-Forwarded-Email)
// e um token dela (X-Forwarded-Access-Token). Este roteador escuta na porta pública e repassa cada
// requisição (e cada WebSocket) para o servidor da Fábrica *daquela pessoa*, criado na primeira visita:
// server/main.ts com HOME próprio (/home/app/users/<pessoa>: ~/.claude e ~/.fabrica separados), porta
// interna só no loopback e FABRICA_USER = e-mail dela. Assim cada um tem os seus agentes, times,
// Mestre, Residente, agendados e MCPs, e os agentes de cada um falam com o gateway com o token do dono.
//
// Limite: todos dividem o mesmo container e o mesmo usuário Unix. Isso separa dados e identidade, mas
// não é uma barreira contra um agente que tente ler arquivos de outra pessoa.
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { existsSync, mkdirSync, symlinkSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { homeSignature, restoreHome, snapshotHome, volumeEnabled } from './volume.mjs';
import { atualizarSkills, carregar as carregarConfig, descrever, efetivo, isAdmin, salvar as salvarConfig, skillsStatus, versao as versaoConfig } from './config.mjs';
import { SquadManager } from './squads.mjs';

const USERS_DIR = join(os.homedir(), 'users');
const FIRST_USER_PORT = 9100;
/** A cada minuto, só se a pasta mudou (assinatura): no máximo ~1 min de arquivos perdidos se o container cair. */
const SNAPSHOT_EVERY_MS = 60_000;

/** e-mail → nome de pasta seguro. */
export function slug(email) {
  return email.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

function waitPort(port, ms) {
  const t0 = Date.now();
  return new Promise((done) => {
    const tryOnce = () => {
      const s = connect(port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        done(true);
      });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > ms) done(false);
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

/** Alguém já escuta nesta porta do loopback? */
function atende(port) {
  return new Promise((ok) => {
    const s = connect(port, '127.0.0.1');
    s.once('connect', () => {
      s.destroy();
      ok(true);
    });
    s.once('error', () => {
      s.destroy();
      ok(false);
    });
  });
}

/** Dá para escutar nesta porta do loopback agora? */
function escutavel(port) {
  return new Promise((ok) => {
    const s = createNetServer();
    s.once('error', () => ok(false));
    s.listen(port, '127.0.0.1', () => s.close(() => ok(true)));
  });
}

/**
 * Primeira porta livre a partir de `from`. O container do Apps tem outros serviços no loopback (na AWS,
 * um node exporter do Prometheus na 9100): sem esta checagem, o waitPort conectava nele, a Fábrica da
 * pessoa caía com EADDRINUSE e o roteador entregava a página do exporter no lugar do painel.
 */
export async function portaLivre(from, limite = 200) {
  for (let p = from; p < from + limite; p++) if (!(await atende(p)) && (await escutavel(p))) return p;
  throw new Error(`nenhuma porta livre entre ${from} e ${from + limite - 1}`);
}

/**
 * Sobe um server/main.ts. `name` aparece no log de cada linha; `env` completa o ambiente do processo
 * (que tem as credenciais do service principal: o servidor precisa delas para o fallback, e o
 * cleanEnv() as tira dos agentes).
 */
export function startFabrica({ root, nodeFlags, name, port, home, user, log, routerUrl }) {
  const env = {
    ...process.env,
    // As Fábricas buscam aqui as Configurações do menu (/_interno/config, só no loopback).
    FABRICA_ROUTER_URL: routerUrl ?? '',
    HOME: home,
    FABRICA_HOME: join(home, '.fabrica'),
    FABRICA_ON_APPS: '1',
    FABRICA_PORT: String(port),
    FABRICA_HOST: '127.0.0.1',
    FABRICA_USER: user ?? '',
  };
  const child = spawn(process.execPath, [...nodeFlags, join(root, 'server', 'main.ts')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const info = { name, port, home, user, child, startedAt: Date.now(), exit: null, ready: waitPort(port, 30_000) };
  for (const stream of [child.stdout, child.stderr]) {
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) log(`[${name}] ${l}`);
    });
  }
  child.on('exit', (code, signal) => {
    info.exit = { code, signal, at: new Date().toISOString() };
    log(`[${name}] servidor saiu`, info.exit);
  });
  return info;
}

/** Pasta da pessoa, com os plugins do Claude Code (instalados uma vez pelo boot) compartilhados. */
function prepareHome(home) {
  mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 });
  const shared = join(os.homedir(), '.claude', 'plugins');
  const link = join(home, '.claude', 'plugins');
  if (existsSync(shared)) {
    try {
      lstatSync(link);
    } catch {
      symlinkSync(shared, link);
    }
  }
}

const localSemProxy = (req) => {
  const ip = req.socket.remoteAddress ?? '';
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) && !Object.keys(req.headers).some((h) => h.startsWith('x-forwarded-'));
};

function lerCorpo(req, limite = 256 * 1024) {
  return new Promise((ok, falha) => {
    let n = 0;
    const partes = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limite) {
        falha(new Error('corpo grande demais'));
        req.destroy();
      } else partes.push(c);
    });
    req.on('end', () => {
      try {
        ok(partes.length ? JSON.parse(Buffer.concat(partes).toString('utf8')) : {});
      } catch {
        falha(new Error('JSON inválido'));
      }
    });
    req.on('error', falha);
  });
}

export function startRouter({ port, root, nodeFlags, log, serveDiag, onShutdown, skills }) {
  const users = new Map(); // e-mail → info do servidor
  let nextPort = FIRST_USER_PORT;
  // Reserva em fila: duas pessoas chegando juntas não podem ganhar a mesma porta.
  let filaPortas = Promise.resolve();
  function reservarPorta() {
    const r = filaPortas.then(async () => {
      const p = await portaLivre(nextPort);
      nextPort = p + 1;
      return p;
    });
    filaPortas = r.catch(() => {});
    return r;
  }

  // Uma criação por pessoa de cada vez: pedidos simultâneos da mesma pessoa esperam a mesma Fábrica.
  const criando = new Map();
  function fabricaFor(email) {
    let p = criando.get(email);
    if (!p) {
      p = obterFabrica(email).finally(() => criando.delete(email));
      criando.set(email, p);
    }
    return p;
  }

  async function obterFabrica(email) {
    let f = users.get(email);
    if (f && f.exit) {
      users.delete(email);
      f = undefined;
    }
    if (!f) {
      const home = join(USERS_DIR, slug(email));
      // Primeira visita depois de uma subida: traz do Volume as conversas e pastas de trabalho da pessoa.
      const restore = { at: null, bytes: 0, error: null };
      if (volumeEnabled() && !existsSync(join(home, '.fabrica'))) {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const t0 = Date.now();
        try {
          restore.bytes = await restoreHome(home, slug(email));
          log(`arquivos de ${email}: ${restore.bytes ? `restaurados ${(restore.bytes / 1e6).toFixed(1)} MB` : 'sem snapshot ainda'} em ${Date.now() - t0} ms`);
        } catch (e) {
          restore.error = e.message;
          log(`arquivos de ${email}: não restaurei (${e.message})`);
        }
        restore.at = new Date().toISOString();
      }
      prepareHome(home);
      const porta = await reservarPorta();
      f = startFabrica({ root, nodeFlags, name: slug(email).slice(0, 24), port: porta, home, user: email, log, routerUrl: `http://127.0.0.1:${port}` });
      f.slug = slug(email);
      f.snapshotSig = restore.bytes ? homeSignature(home) : null;
      f.restore = restore;
      f.snapshot = null;
      users.set(email, f);
      log(`Fábrica nova para ${email} na porta ${f.port}`);
    }
    if (!(await f.ready)) throw new Error(`a Fábrica de ${email} não subiu`);
    return f;
  }

  const identityOf = (req) => (typeof req.headers['x-forwarded-email'] === 'string' ? req.headers['x-forwarded-email'].trim().toLowerCase() : '');

  const responder = (res, status, corpo) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(corpo));
  };

  /** ⚙️ Configurações (o roteador atende: valem para o app inteiro, não para uma Fábrica só). */
  async function configuracoes(req, res, email, caminho) {
    const f = await fabricaFor(email);
    if (req.method !== 'GET') {
      // Mesmas regras das rotas da Fábrica: token dela e Origin do próprio app.
      let token = '';
      try {
        token = readFileSync(join(f.home, '.fabrica', 'token'), 'utf8').trim();
      } catch {}
      const origin = req.headers.origin;
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
      if (!token || req.headers['x-fabrica-token'] !== token) return responder(res, 401, { error: 'token inválido' });
      if (origin && new URL(origin).host !== host) return responder(res, 403, { error: 'origem não permitida' });
      if (!isAdmin(email)) return responder(res, 403, { error: 'só administradores mudam as Configurações (FABRICA_ADMINS)' });
    }
    try {
      if (caminho === '/api/config' && req.method === 'GET') return responder(res, 200, { ...descrever(email), skills: await skillsStatus(skills?.instalada?.() ?? null) });
      if (caminho === '/api/config' && req.method === 'POST') {
        const { valores } = await lerCorpo(req);
        const r = await salvarConfig(valores, email);
        log(`configurações: versão ${r.versao} salva por ${email}`);
        return responder(res, 200, { ok: true, versao: r.versao });
      }
      if (caminho === '/api/config/skills' && req.method === 'GET') return responder(res, 200, await skillsStatus(skills?.instalada?.() ?? null));
      if (caminho === '/api/config/skills/atualizar' && req.method === 'POST') return responder(res, 202, await atualizarSkills(() => skills.reinstalar(), log));
      return responder(res, 404, { error: 'rota não encontrada' });
    } catch (e) {
      return responder(res, 400, { error: e.message });
    }
  }

  const squads = new SquadManager({ log });
  void squads.load();

  /** Empurra o estado de pausa de orçamento da squad para todas as Fábricas ativas dela. */
  async function notificarSquad(squadId) {
    for (const f of users.values()) {
      if (f.exit) continue;
      const st = squads.statusForUser(f.user);
      if (squadId && st.squad?.id !== squadId && st.squad !== null) continue;
      void fetch(`http://127.0.0.1:${f.port}/_interno/squad-pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ squad: st.squad?.name ?? null, paused: st.paused, reason: st.reason }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
  }

  /** Valida token da Fábrica do usuário + Origin + privilégio de admin para mutações no roteador. */
  async function exigirAdmin(req, res, email) {
    const f = await fabricaFor(email);
    let token = '';
    try {
      token = readFileSync(join(f.home, '.fabrica', 'token'), 'utf8').trim();
    } catch {}
    const origin = req.headers.origin;
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
    if (!token || req.headers['x-fabrica-token'] !== token) {
      responder(res, 401, { error: 'token inválido' });
      return false;
    }
    if (origin && new URL(origin).host !== host) {
      responder(res, 403, { error: 'origem não permitida' });
      return false;
    }
    if (!isAdmin(email)) {
      responder(res, 403, { error: 'só administradores mudam esta configuração (FABRICA_ADMINS)' });
      return false;
    }
    return true;
  }

  /** 💰 Orçamento por squad (Lakebase + pausa coordenada entre usuários). */
  async function rotaSquads(req, res, email, caminho) {
    if (req.method !== 'GET' && !(await exigirAdmin(req, res, email))) return;
    try {
      if (caminho === '/api/squads' && req.method === 'GET') {
        return responder(res, 200, { admin: isAdmin(email), squads: squads.listStatuses(email, isAdmin(email)) });
      }
      if (caminho === '/api/squads' && req.method === 'POST') {
        const corpo = await lerCorpo(req);
        const st = await squads.upsert(corpo, email);
        log(`squads: "${st.name}" salva por ${email}`);
        void notificarSquad(st.id);
        return responder(res, 200, { ok: true, squad: st });
      }
      const mResume = caminho.match(/^\/api\/squads\/([^/]+)\/resume$/);
      if (mResume && req.method === 'POST') {
        const id = decodeURIComponent(mResume[1]);
        const corpo = await lerCorpo(req);
        const st = await squads.resume(id, corpo, email);
        log(`squads: "${st.name}" retomada (+US$ ${corpo.addUSD ?? 10}) por ${email}`);
        void notificarSquad(st.id);
        return responder(res, 200, { ok: true, squad: st });
      }
      const mDel = caminho.match(/^\/api\/squads\/([^/]+)$/);
      if (mDel && req.method === 'DELETE') {
        const id = decodeURIComponent(mDel[1]);
        await squads.remove(id);
        log(`squads: "${id}" removida por ${email}`);
        void notificarSquad(null);
        return responder(res, 200, { ok: true });
      }
      return responder(res, 404, { error: 'rota não encontrada' });
    } catch (e) {
      return responder(res, e.status ?? 400, { error: e.message });
    }
  }

  void carregarConfig(log);

  const server = createServer(async (req, res) => {
    // Configurações efetivas para as Fábricas do próprio container.
    if (req.url === '/_interno/config') {
      if (!localSemProxy(req)) return responder(res, 403, { error: 'só no loopback' });
      return responder(res, 200, { versao: versaoConfig(), env: efetivo() });
    }
    // Reporte de gasto de cada Fábrica de usuário → agrega por squad e coordena pausa.
    if (req.url === '/_interno/spend' && req.method === 'POST') {
      if (!localSemProxy(req)) return responder(res, 403, { error: 'só no loopback' });
      try {
        const corpo = await lerCorpo(req);
        const st = squads.reportSpend(corpo.email, corpo);
        if (st.transition && st.squad) void notificarSquad(st.squad.id);
        return responder(res, 200, { squad: st.squad?.name ?? null, paused: st.paused, reason: st.reason });
      } catch (e) {
        return responder(res, 400, { error: e.message });
      }
    }
    if (req.url?.startsWith('/_interno/squad-status')) {
      if (!localSemProxy(req)) return responder(res, 403, { error: 'só no loopback' });
      const u = new URL(req.url, 'http://127.0.0.1');
      const st = squads.statusForUser(u.searchParams.get('email') ?? '');
      return responder(res, 200, { squad: st.squad?.name ?? null, paused: st.paused, reason: st.reason });
    }
    // Diagnóstico: cada pessoa vê só a própria Fábrica (nunca o e-mail ou a pasta das outras).
    if (req.url === '/apps-diag' || req.url?.startsWith('/apps-diag?')) return serveDiag(res, [...users.values()].filter((f) => f.user === identityOf(req)), users.size);
    const email = identityOf(req);
    if (!email) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'sem identidade do SSO (X-Forwarded-Email)' }));
    }
    const caminho = (req.url ?? '').split('?')[0];
    if (caminho === '/api/config' || caminho.startsWith('/api/config/')) return configuracoes(req, res, email, caminho);
    if (caminho === '/api/squads' || caminho.startsWith('/api/squads/')) return rotaSquads(req, res, email, caminho);
    let f;
    try {
      f = await fabricaFor(email);
    } catch (e) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: e.message }));
    }
    const up = request({ host: '127.0.0.1', port: f.port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `a Fábrica de ${email} não respondeu: ${e.message}` }));
    });
    req.pipe(up);
  });

  // WebSocket: repassa o pedido de upgrade cru e emenda os dois sockets.
  server.on('upgrade', async (req, socket, head) => {
    const email = identityOf(req);
    if (!email) return socket.destroy();
    let f;
    try {
      f = await fabricaFor(email);
    } catch {
      return socket.destroy();
    }
    const up = connect(f.port, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    const close = () => {
      socket.destroy();
      up.destroy();
    };
    up.on('error', close);
    socket.on('error', close);
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });

  server.listen(port, '0.0.0.0', () => log(`roteador na porta ${port}: uma Fábrica por pessoa (${USERS_DIR})`));

  // Snapshots no Volume: um por vez, de cada pessoa com Fábrica aberta.
  let snapping = null;
  const snapshotAll = () => {
    snapping ??= (async () => {
      for (const f of users.values()) {
        const t0 = Date.now();
        try {
          const r = await snapshotHome(f.home, f.slug, f.snapshotSig ?? null);
          if (r.sig) f.snapshotSig = r.sig;
          if (!r.skipped) f.snapshot = { at: new Date().toISOString(), bytes: r.bytes, ms: Date.now() - t0 };
        } catch (e) {
          f.snapshot = { at: new Date().toISOString(), error: e.message };
          log(`snapshot de ${f.user}: ${e.message}`);
        }
      }
    })().finally(() => {
      snapping = null;
    });
    return snapping;
  };
  if (volumeEnabled()) setInterval(() => void snapshotAll(), SNAPSHOT_EVERY_MS).unref();

  onShutdown(async () => {
    server.close();
    // As Fábricas gravam a fila no Lakebase enquanto o roteador salva os arquivos no Volume.
    for (const f of users.values()) if (!f.exit) f.child.kill('SIGTERM');
    if (volumeEnabled() && users.size) await Promise.race([snapshotAll(), new Promise((r) => setTimeout(r, 8000))]);
  });
  return { users };
}
