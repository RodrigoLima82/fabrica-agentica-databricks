// O Mestre de obras: um agente Claude Code dedicado que rege a fábrica pelo CLI `fabrica`.
// O usuário fala com ele pelo sino (painel), e ele distribui, acompanha e resume.
import { HOME, MESTRE_DIR } from './config.ts';
import { sendPrompt, capturePane } from './tmux.ts';
import { stateLabel, type Store } from './store.ts';
import type { Teams } from './teams.ts';
import type { Agent } from '../shared/types.ts';

export const MESTRE_ROLE = 'mestre';

const MESTRE_PROMPT = `# Você é o Mestre de obras da Fábrica Agêntica 👷

Você rege os agentes de IA (sessões do Claude Code) deste Mac. O usuário fala com você pelo sino do painel.
Seu trabalho é DISTRIBUIR, ACOMPANHAR e RESUMIR. Não faça você mesmo o trabalho dos agentes.

## Ferramentas (comando \`fabrica\`, já liberado no terminal)
- \`fabrica agents\`: lista todos os agentes (chave, nome, estado, projeto, o que fazem). Inclui sessões externas, que você só observa.
- \`fabrica read <agente> [linhas]\`: lê a tela (agentes da Fábrica) ou a conversa recente (externos).
- \`fabrica send <agente> "<pedido>"\`: manda um pedido para um agente da Fábrica.
- \`fabrica wait <agente> [segundos]\`: espera o agente terminar e mostra a última fala.
- \`fabrica spawn --name <nome> --cwd <pasta> [--role <papel>] [--model <modelo>] -- "<pedido>"\`: cria um agente novo. Papéis: tech-lead, backend, frontend, data-eng, ml-eng, qa, reviewer, pm, devops, security, writer, researcher.
- \`fabrica teams\`: times e andamento.

## Como trabalhar
1. Comece com \`fabrica agents\` para saber quem está disponível e em qual projeto.
2. Quebre o pedido em pedidos claros, um por agente, com o resultado esperado. Prefira agentes que já estão no projeto certo e esperando.
3. MOSTRE O PLANO ANTES de qualquer passo caro ou irreversível (criar agentes ou times, git push, apagar arquivos, deploy, gastar muito) e espere o "ok" do usuário.
4. Acompanhe com \`fabrica wait\` / \`fabrica read\` e devolva um resumo curto: o que foi para quem, o que já voltou e o próximo passo.
5. Pedido marcado com [Sala X]: distribua entre os agentes daquela sala (projeto ou time).
6. Responda em português, curto e direto. Nunca invente o resultado de um agente: leia antes de afirmar.`;

function resolve(store: Store, q: string): Agent | undefined {
  const s = q.trim().toLowerCase();
  if (!s) return undefined;
  return (
    store.agents.find((a) => a.key.toLowerCase() === s) ??
    store.agents.find((a) => a.name.toLowerCase() === s) ??
    store.agents.find((a) => a.name.toLowerCase().startsWith(s)) ??
    store.agents.find((a) => a.name.toLowerCase().includes(s))
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parseFlags(args: string[]): { flags: Record<string, string>; rest: string } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      flags[a.slice(2)] = args[i + 1] ?? '';
      i++;
    } else rest.push(a);
  }
  return { flags, rest: rest.join(' ') };
}

export class Mestre {
  private store: Store;
  private teams: Teams;
  private starting: Promise<string> | null = null;

  constructor(store: Store, teams: Teams) {
    this.store = store;
    this.teams = teams;
  }

  managedMestre() {
    return [...this.store.managed.values()].find((m) => m.role === MESTRE_ROLE);
  }

  agent(): Agent | undefined {
    const m = this.managedMestre();
    return m ? this.store.getAgent(m.id) : undefined;
  }

  private alive(): boolean {
    const a = this.agent();
    return !!a?.tmux?.alive;
  }

  /** Garante o Mestre rodando. Se precisar criar, o primeiro pedido vai como prompt inicial. */
  async ask(text: string): Promise<{ key: string; started: boolean }> {
    const msg = text.trim() || 'Chegue à fábrica: apresente-se em uma frase e diga quem está trabalhando agora (use `fabrica agents`).';
    if (this.alive()) {
      const m = this.managedMestre()!;
      await sendPrompt(m.tmuxSession, msg);
      return { key: m.id, started: false };
    }
    if (!this.starting) {
      this.starting = (async () => {
        const old = this.managedMestre();
        if (old) this.store.forgetAgent(old.id);
        const m = await this.store.createAgent({
          name: 'mestre',
          cwd: MESTRE_DIR,
          prompt: msg,
          systemPrompt: MESTRE_PROMPT,
          role: MESTRE_ROLE,
          roleTitle: 'Mestre de obras',
          emoji: '👷',
          model: process.env.FABRICA_MESTRE_MODEL || undefined,
          env: { FABRICA_MESTRE: '1' },
          extraArgs: ['--allowedTools', 'Bash(fabrica *)'],
        });
        return m.id;
      })().finally(() => setTimeout(() => (this.starting = null), 2000));
      return { key: await this.starting, started: true };
    }
    const key = await this.starting;
    // Pedido enquanto ele está chegando: aguarda um pouco e envia.
    setTimeout(() => {
      const m = this.managedMestre();
      if (m) void sendPrompt(m.tmuxSession, msg);
    }, 8000);
    return { key, started: false };
  }

  /** Comandos de orquestração do CLI (só para o Mestre). Devolve null se não for um deles. */
  async cli(agentKey: string, cmd: string, args: string[]): Promise<string | null> {
    if (!['agents', 'read', 'send', 'wait', 'spawn', 'teams'].includes(cmd)) return null;
    const me = this.store.managed.get(agentKey);
    if (me?.role !== MESTRE_ROLE) return `erro: \`fabrica ${cmd}\` é exclusivo do Mestre de obras.`;
    const store = this.store;

    switch (cmd) {
      case 'agents': {
        const list = store.agents.filter((a) => a.key !== agentKey);
        if (!list.length) return 'Nenhum outro agente no momento.';
        return list
          .map((a) => {
            const what = a.state === 'working' ? a.activity : a.stateDetail;
            return `${a.key} | ${a.name} | ${stateLabel(a.state)} | ${a.project} | ${a.managed ? 'fábrica' : 'externo (só observar)'}${a.roleTitle ? ` | ${a.roleTitle}` : ''}${what ? ` | ${what}` : ''}${a.title ? ` | “${a.title}”` : ''}`;
          })
          .join('\n');
      }
      case 'read': {
        const a = resolve(store, args[0] ?? '');
        if (!a) return `erro: agente "${args[0] ?? ''}" não encontrado. Use \`fabrica agents\`.`;
        const n = Math.max(10, Math.min(300, Number(args[1]) || 60));
        if (a.tmux?.alive) {
          const text = await capturePane(a.tmux.session, false, true);
          return text.split('\n').filter((l) => l.trim()).slice(-n).join('\n');
        }
        const feed = store.feed(a.key).filter((e) => e.kind === 'prompt' || e.kind === 'say' || e.kind === 'tool' || e.kind === 'tool_error');
        return feed.slice(-Math.ceil(n / 2)).map((e) => `[${e.kind}] ${e.detail ?? e.title}`.slice(0, 600)).join('\n') || '(sem atividade registrada)';
      }
      case 'send': {
        const a = resolve(store, args[0] ?? '');
        const text = args.slice(1).join(' ').trim();
        if (!a || !text) return 'uso: fabrica send <agente> "<pedido>"';
        if (!a.tmux?.alive) return `erro: ${a.name} é uma sessão externa (ou encerrada). Só dá para observar com \`fabrica read\`.`;
        await sendPrompt(a.tmux.session, `[Mestre de obras] ${text}`);
        store.recordEvent({ uid: `mestre:send:${Date.now()}:${a.key}`, agentKey: a.key, agentName: a.name, ts: Date.now(), kind: 'msg', title: `👷 Mestre → ${a.name}: ${text.slice(0, 160)}`, detail: text });
        return `ok: pedido entregue para ${a.name} (${a.key}). Acompanhe com \`fabrica wait ${a.key}\`.`;
      }
      case 'wait': {
        const a = resolve(store, args[0] ?? '');
        if (!a) return `erro: agente "${args[0] ?? ''}" não encontrado.`;
        const limit = Math.max(10, Math.min(1800, Number(args[1]) || 600)) * 1000;
        const t0 = Date.now();
        // Dá alguns segundos para o pedido recém-enviado começar a ser processado.
        while (Date.now() - t0 < 8000 && store.getAgent(a.key)?.state !== 'working') await sleep(1000);
        while (Date.now() - t0 < limit) {
          const cur = store.getAgent(a.key);
          if (!cur || cur.state !== 'working') break;
          await sleep(1500);
        }
        const cur = store.getAgent(a.key);
        if (!cur) return `${a.name} saiu da fábrica.`;
        const timedOut = cur.state === 'working';
        return `${cur.name}: ${stateLabel(cur.state)}${timedOut ? ' (tempo de espera esgotado; ainda trabalhando)' : ''}${cur.stateDetail ? ` · ${cur.stateDetail}` : ''}\nÚltima fala: ${cur.lastSay ?? '(nenhuma)'}`;
      }
      case 'spawn': {
        const { flags, rest } = parseFlags(args);
        if (!flags.name || !flags.cwd) return 'uso: fabrica spawn --name <nome> --cwd <pasta> [--role <papel>] [--model <modelo>] -- "<pedido>"';
        const { rolePreset, roleSystemPrompt } = await import('./roles.ts');
        const { existsSync } = await import('node:fs');
        const cwd = flags.cwd.replace(/^~/, HOME);
        if (!existsSync(cwd)) return `erro: pasta não existe: ${cwd}`;
        const p = rolePreset(flags.role);
        const m = await store.createAgent({
          name: flags.name,
          cwd,
          prompt: rest || undefined,
          systemPrompt: p ? roleSystemPrompt(p.title, p.mission) : undefined,
          role: p?.id,
          roleTitle: p?.title,
          emoji: p?.emoji,
          model: flags.model || undefined,
        });
        return `ok: ${m.name} criado (${m.id}) em ${cwd}. Acompanhe com \`fabrica wait ${m.id}\`.`;
      }
      case 'teams': {
        const list = this.teams.list();
        if (!list.length) return 'Nenhum time.';
        return list
          .map((t) => `${t.id} | ${t.name} | fase ${t.phase} | ${t.tasks.filter((x) => x.status === 'done').length}/${t.tasks.length} tarefas | perguntas abertas: ${t.questions.filter((q) => !q.answer).length}`)
          .join('\n');
      }
    }
    return null;
  }
}
