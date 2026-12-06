import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOutput, inputToCommands, buildLaunchScript, shq } from '../tmux.ts';
import { applyLine, describeTool, unwrapPasted, totalWithCarry, mergeCarry, type TranscriptSummary } from '../transcripts.ts';
import { computeState, hookToState } from '../state.ts';
import { addHooks, removeHooks, HOOK_EVENTS } from '../install.ts';
import { normalizePlan, readyTasks } from '../teams.ts';
import { computeAlerts } from '../alerts.ts';
import type { Agent, Team } from '../../shared/types.ts';

test('decodeOutput: octal do tmux e UTF-8', () => {
  const raw = Buffer.from('ol\\303\\241 \\033[1mX\\015\\012\\134fim', 'latin1');
  // \303\241 = "á" em UTF-8; \134 = "\"
  assert.equal(decodeOutput(raw).toString('utf8'), 'olá \x1b[1mX\r\n\\fim');
  assert.equal(decodeOutput(Buffer.from('ação ✓')).toString(), 'ação ✓');
});

test('inputToCommands: hex em pedaços', () => {
  const cmds = inputToCommands('%3', Buffer.from('ab\r'), 2);
  assert.deepEqual(cmds, ['send-keys -t %3 -H 61 62', 'send-keys -t %3 -H 0d']);
});

test('buildLaunchScript: aspas seguras e "--" antes do prompt', () => {
  const s = buildLaunchScript(
    { id: 'x', name: "o'nome", cwd: '/tmp/a b', sessionId: 'sid', claudeBin: '/bin/claude', systemPrompt: 's', prompt: 'p', extraArgs: ['--add-dir', '/r'] },
    '/d',
  );
  assert.match(s, /cd '\/tmp\/a b'/);
  assert.match(s, /-n 'o'\\''nome'/);
  assert.match(s, /'--add-dir' '\/r' --append-system-prompt "\$\(cat '\/d\/system.md'\)" -- "\$\(cat '\/d\/prompt.md'\)"/);
  assert.equal(shq("a'b"), `'a'\\''b'`);
});

test('applyLine: prompt, ferramenta pendente, resultado, título e custo', () => {
  const s: TranscriptSummary = { pending: [], subagents: [] };
  const ts = '2026-12-02T10:00:00.000Z';
  let ev = applyLine({ type: 'user', uuid: 'u1', timestamp: ts, message: { role: 'user', content: 'corrige o bug' } }, s, 'k');
  assert.equal(ev[0].kind, 'prompt');
  assert.equal(s.lastPrompt, 'corrige o bug');
  ev = applyLine({ type: 'assistant', uuid: 'a1', timestamp: ts, message: { model: 'm1', content: [{ type: 'text', text: 'Vou ver.' }, { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/x/app.ts' } }] } }, s, 'k');
  assert.deepEqual(ev.map((e) => e.kind), ['say', 'tool']);
  assert.equal(s.pending[0].desc, 'Editando app.ts');
  assert.equal(s.model, 'm1');
  applyLine({ type: 'user', uuid: 'u2', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }, s, 'k');
  assert.equal(s.pending.length, 0);
  applyLine({ type: 'ai-title', aiTitle: 'Bug do login' }, s, 'k');
  applyLine({ type: 'cost-state', totalCostUSD: 1.5, totalLinesAdded: 10, totalLinesRemoved: 2 }, s, 'k');
  assert.equal(s.title, 'Bug do login');
  assert.equal(s.costUSD, 1.5);
  // tokens vêm do usage das mensagens assistant (acumulativo)
  applyLine({ type: 'assistant', uuid: 'a2', timestamp: ts, message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } }, s, 'k');
  applyLine({ type: 'assistant', uuid: 'a3', timestamp: ts, message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, output_tokens: 7 } } }, s, 'k');
  assert.deepEqual(s.tokens, { input: 13, output: 12, cacheRead: 100, cacheCreate: 20 });
  // na primeira leitura da janela (countUsage=false) não soma — o scan completo já cobriu aquele trecho
  applyLine({ type: 'assistant', uuid: 'a4', timestamp: ts, message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 999, output_tokens: 999 } } }, s, 'k', false);
  assert.deepEqual(s.tokens, { input: 13, output: 12, cacheRead: 100, cacheCreate: 20 });
  // meta e comandos locais não viram prompt
  assert.equal(applyLine({ type: 'user', uuid: 'u3', isMeta: true, message: { content: 'x' } }, s, 'k').length, 0);
  assert.equal(applyLine({ type: 'user', uuid: 'u4', message: { content: '<command-name>/clear</command-name>' } }, s, 'k')[0].title, '/clear');
  // negação do classificador do modo auto vira 'denied' (não tool_error)
  applyLine({ type: 'assistant', uuid: 'a5', timestamp: ts, message: { content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'psql -c GRANT' } }] } }, s, 'k');
  ev = applyLine({ type: 'user', uuid: 'u9', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 't9', is_error: true, content: 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Undermining Oversight].' }] } }, s, 'k');
  assert.equal(ev[0].kind, 'denied');
  assert.match(ev[0].title, /^Modo auto negou: /);
  assert.match(ev[0].detail ?? '', /Undermining Oversight/);
});

test('totalWithCarry: soma encarnação atual com a herdada (rotação de sessionId)', () => {
  const s: TranscriptSummary = {
    pending: [],
    subagents: [],
    costUSD: 0.5,
    linesAdded: 3,
    tokens: { input: 10, output: 5, cacheRead: 100, cacheCreate: 20 },
    carry: { costUSD: 1.25, linesAdded: 7, linesRemoved: 2, tokens: { input: 40, output: 9, cacheRead: 300, cacheCreate: 60 } },
  };
  const t = totalWithCarry(s);
  assert.equal(t.costUSD, 1.75);
  assert.equal(t.linesAdded, 10);
  assert.equal(t.linesRemoved, 2);
  assert.deepEqual(t.tokens, { input: 50, output: 14, cacheRead: 400, cacheCreate: 80 });
  // sem carry: devolve os da sessão; sem nada: undefined
  assert.equal(totalWithCarry({ pending: [], subagents: [], costUSD: 2 }).costUSD, 2);
  assert.equal(totalWithCarry({ pending: [], subagents: [] }).tokens, undefined);
  // mergeCarry acumula carries sucessivos
  const m = mergeCarry({ costUSD: 1, tokens: { input: 1, output: 1, cacheRead: 1, cacheCreate: 1 } }, { costUSD: 2, linesAdded: 5 });
  assert.equal(m.costUSD, 3);
  assert.equal(m.linesAdded, 5);
  assert.deepEqual(m.tokens, { input: 1, output: 1, cacheRead: 1, cacheCreate: 1 });
});

test('describeTool', () => {
  assert.equal(describeTool('Bash', { description: 'Roda testes', command: 'npm test' }).title, 'Rodando: Roda testes');
  assert.equal(describeTool('mcp__slack__send', {}).title, 'MCP slack: send');
});

test('applyLine: ciclo de vida dos subagentes (Agent/Task)', () => {
  const s: TranscriptSummary = { pending: [], subagents: [] };
  const ts = '2026-12-02T10:00:00.000Z';
  const launch = (id: string, desc: string) => ({ type: 'assistant', uuid: `a-${id}`, timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { description: desc, subagent_type: 'general-purpose' } }] } });

  // síncrono: lançou e o tool_result já é o relatório final
  applyLine(launch('t1', 'Explorar o código'), s, 'k');
  assert.equal(s.subagents.length, 1);
  assert.equal(s.subagents[0].desc, 'Explorar o código');
  assert.equal(s.subagents[0].doneAt, undefined);
  applyLine({ type: 'user', uuid: 'u1', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'achei tudo' }] } }, s, 'k');
  assert.ok(s.subagents[0].doneAt);
  assert.equal(s.subagents[0].ok, true);

  // assíncrono: tool_result é o "Async agent launched"; quem encerra é a task-notification
  applyLine(launch('t2', 'Port do login'), s, 'k');
  applyLine({ type: 'user', uuid: 'u2', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'Async agent launched successfully.\nagentId: a888c2f88e81b5cee\nThe agent is working in the background.' }] } }, s, 'k');
  const bg = s.subagents.find((x) => x.id === 't2')!;
  assert.equal(bg.agentId, 'a888c2f88e81b5cee');
  assert.equal(bg.doneAt, undefined);
  applyLine({ type: 'user', uuid: 'u3', timestamp: ts, message: { content: '<task-notification>\n<task-id>a888c2f88e81b5cee</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>' } }, s, 'k');
  assert.ok(bg.doneAt);
  assert.equal(bg.ok, true);

  // notificação de um agentId desconhecido é ignorada; sidechain não registra lançamento
  applyLine({ type: 'user', uuid: 'u4', timestamp: ts, message: { content: '<task-notification>\n<task-id>a9999999999999999</task-id>\n<status>completed</status>' } }, s, 'k');
  applyLine({ type: 'assistant', uuid: 'a-side', timestamp: ts, isSidechain: true, message: { content: [{ type: 'tool_use', id: 't9', name: 'Agent', input: { description: 'aninhado' } }] } }, s, 'k');
  assert.equal(s.subagents.length, 2);
});

test('hookToState', () => {
  assert.equal(hookToState({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' })?.state, 'needs_you');
  assert.equal(hookToState({ hook_event_name: 'Notification', notification_type: 'idle_prompt' })?.state, 'waiting');
  assert.equal(hookToState({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' })?.state, 'needs_you');
  assert.equal(hookToState({ hook_event_name: 'PreToolUse', tool_name: 'Read' })?.state, 'working');
  assert.equal(hookToState({ hook_event_name: 'Stop' })?.state, 'waiting');
  assert.equal(hookToState({ hook_event_name: 'Notification', notification_type: 'auth_success' }), null);
});

test('computeState: prioridades', () => {
  const now = 1_000_000_000;
  const base = { now, alive: true, pending: [] };
  assert.equal(computeState({ ...base, alive: false }).state, 'ended');
  assert.equal(computeState({ ...base, registryStatus: 'busy', registryStatusAt: now - 1000 }).state, 'working');
  assert.equal(computeState({ ...base, registryStatus: 'idle', registryStatusAt: now - 60_000 }).state, 'waiting');
  assert.equal(computeState({ ...base, registryStatus: 'idle', registryStatusAt: now - 3 * 3600_000 }).state, 'idle');
  // permissão durante busy
  assert.equal(computeState({ ...base, registryStatus: 'busy', registryStatusAt: now - 5000, hook: { state: 'needs_you', at: now - 1000, event: 'Notification' } }).state, 'needs_you');
  // permissão antiga, registro já mudou para idle depois → não é mais needs_you
  assert.equal(computeState({ ...base, registryStatus: 'idle', registryStatusAt: now - 1000, hook: { state: 'needs_you', at: now - 60_000, event: 'Notification' } }).state, 'waiting');
  // AskUserQuestion pendente
  assert.equal(computeState({ ...base, registryStatus: 'busy', pending: [{ id: '1', name: 'AskUserQuestion', desc: 'Perguntando a você', ts: now }] }).state, 'needs_you');
  assert.equal(computeState({ ...base, paneDead: true }).state, 'ended');
  assert.equal(computeState({ ...base, booting: true }).state, 'working');
});

test('addHooks/removeHooks preservam hooks existentes e são idempotentes', () => {
  const orig = { theme: 'dark', hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'bash outro.sh' }] }] } };
  const { settings, added } = addHooks(orig, 'sh "/h/.fabrica/hook.sh"');
  assert.equal(added.length, HOOK_EVENTS.length);
  assert.equal(settings.hooks!.Stop.length, 2);
  assert.equal(settings.theme, 'dark');
  assert.equal(addHooks(settings, 'sh "/h/.fabrica/hook.sh"').added.length, 0);
  const back = removeHooks(settings).settings;
  assert.deepEqual(back, orig);
});

test('normalizePlan e readyTasks respeitam dependências', () => {
  const plan = normalizePlan(
    {
      name: 'Meu Time',
      roles: [{ id: 'backend', title: 'Backend', emoji: '', mission: 'm' }, { id: 'qa', title: 'QA', emoji: '🧪', mission: 'q' }],
      tasks: [
        { id: 'T1', title: 'api', role: 'backend', dependsOn: [] },
        { id: 'T2', title: 'testes', role: 'qa', dependsOn: ['T1'] },
        { id: 'T3', title: 'x', role: 'inexistente', dependsOn: [] },
      ],
    },
    'objetivo',
  );
  assert.equal(plan.name, 'meu-time');
  assert.equal(plan.roles[0].emoji, '🛠️');
  assert.ok(['backend', 'qa'].includes(plan.tasks[2].role));
  const team = { tasks: plan.tasks.map((t) => ({ ...t, status: 'todo' as const })) } as unknown as Team;
  assert.deepEqual(readyTasks(team, 'qa').map((t) => t.id), plan.tasks[2].role === 'qa' ? ['T3'] : []);
  team.tasks[0].status = 'done';
  assert.ok(readyTasks(team, 'qa').some((t) => t.id === 'T2'));
});

test('computeAlerts', () => {
  const now = Date.now();
  const a = { key: 'k', name: 'n', managed: true, state: 'needs_you', stateSince: now, stateDetail: 'permissão' } as Agent;
  const b = { key: 'k2', name: 'n2', managed: false, state: 'working', stateSince: now, lastActivityAt: now - 3600_000 } as Agent;
  const c = { key: 'k3', name: 'n3', managed: false, state: 'working', stateSince: now, lastActivityAt: now, lastDenied: { ts: now - 60_000, what: 'aplicar GRANTs' } } as Agent;
  const alerts = computeAlerts([a, b, c], [], now);
  assert.deepEqual(alerts.map((x) => x.kind), ['needs_you', 'needs_you', 'stuck']);
  assert.match(alerts[1].message, /modo auto negou/i);
});

test('unwrapPasted remove as marcas de texto colado', () => {
  assert.equal(unwrapPasted('<pasted_content id="5b5c">oi\nmundo</pasted_content id="5b5c">'), 'oi\nmundo');
  assert.equal(unwrapPasted('sem marcas'), 'sem marcas');
});
