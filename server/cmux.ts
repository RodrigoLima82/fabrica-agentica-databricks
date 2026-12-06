// Integração com o cmux: abrir agentes da Fábrica num workspace e focar sessões existentes.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FABRICA_HOME } from './config.ts';
import { attachCommand } from './tmux.ts';
import type { Agent } from '../shared/types.ts';

const execFileP = promisify(execFile);
const BUNDLED = '/Applications/cmux.app/Contents/Resources/bin/cmux';

function cmuxBin(): string {
  return existsSync(BUNDLED) ? BUNDLED : 'cmux';
}

/** Senha do socket do cmux (modo "password"), guardada só para o serviço em ~/.fabrica/cmux-password. */
function socketPassword(): string | undefined {
  try {
    return readFileSync(join(FABRICA_HOME, 'cmux-password'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

async function cmux(args: string[]): Promise<string> {
  const pw = socketPassword();
  const env = { ...process.env, CMUX_QUIET: '1', ...(pw ? { CMUX_SOCKET_PASSWORD: pw } : {}) };
  const { stdout } = await execFileP(cmuxBin(), args, { env, timeout: 8000 });
  return stdout;
}

async function activateApp(app: string): Promise<void> {
  try {
    await execFileP('osascript', ['-e', `tell application "${app}" to activate`], { timeout: 4000 });
  } catch {
    /* ignora */
  }
}

export async function openInCmux(agent: Agent): Promise<{ ok: boolean; via: string; error?: string }> {
  if (!agent.tmux?.session) return { ok: false, via: 'none', error: 'agente não roda no tmux da Fábrica' };
  const cmd = attachCommand(agent.tmux.session);
  try {
    await cmux(['workspace', 'create', '--name', `🏭 ${agent.name}`, '--cwd', agent.cwd, '--command', cmd, '--focus', 'true']);
    await activateApp('cmux');
    return { ok: true, via: 'cmux' };
  } catch (err) {
    // Sem cmux (ou sem acesso ao socket): abre no Terminal do macOS.
    try {
      const script = `tell application "Terminal"\n do script "${cmd.replace(/"/g, '\\"')}"\n activate\nend tell`;
      await execFileP('osascript', ['-e', script], { timeout: 6000 });
      return { ok: true, via: 'terminal', error: String((err as Error).message ?? err) };
    } catch (err2) {
      return { ok: false, via: 'none', error: String((err2 as Error).message ?? err2) };
    }
  }
}

export async function focusInCmux(agent: Agent): Promise<{ ok: boolean; error?: string }> {
  const ws = agent.cmux?.workspaceId;
  if (!ws) return { ok: false, error: 'sessão sem workspace do cmux conhecido' };
  try {
    await cmux(['workspace', 'select', ws]);
    await activateApp('cmux');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err as Error).message ?? err) };
  }
}

function target(agent: Agent): string[] {
  const ws = agent.cmux?.workspaceId;
  const sf = agent.cmux?.surfaceId;
  if (!ws) throw new Error('sessão sem workspace do cmux conhecido');
  return sf ? ['--workspace', ws, '--surface', sf] : ['--workspace', ws];
}

function cmuxError(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  const msg = (e.stderr || e.message || String(err)).trim().split('\n').slice(-2).join(' ');
  if (/draft|typing|rascunho/i.test(msg)) return 'Você está digitando algo nessa sessão do cmux. Termine ou apague o rascunho e tente de novo.';
  if (/dialog|permission|question/i.test(msg)) return 'Há um diálogo aberto nessa sessão (permissão ou pergunta). Responda lá ou pela tela antes de mandar outro pedido.';
  return msg;
}

/** Envia um prompt para uma sessão do Claude rodando no cmux (recusa se houver rascunho ou diálogo aberto). */
export async function pasteToCmux(agent: Agent, text: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await cmux(['paste', ...target(agent), '--submit', '--', text]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: cmuxError(err) };
  }
}

export async function keyToCmux(agent: Agent, key: string, force = false): Promise<{ ok: boolean; error?: string }> {
  try {
    await cmux(['send-key', ...target(agent), ...(force ? ['--force'] : []), key]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: cmuxError(err) };
  }
}

export async function readCmuxScreen(agent: Agent, lines = 80): Promise<string> {
  try {
    return await cmux(['read-screen', ...target(agent), '--lines', String(lines)]);
  } catch (err) {
    return `(não consegui ler a tela: ${cmuxError(err)})`;
  }
}

/** Banner nativo do macOS pelo cmux (que o usuário já autorizou). Devolve false se o cmux não estiver disponível. */
export async function cmuxNotify(title: string, body: string): Promise<boolean> {
  try {
    await cmux(['notify', '--title', title, '--body', body, '--desktop', 'true']);
    return true;
  } catch {
    return false;
  }
}
