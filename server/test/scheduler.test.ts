import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import {
  agentStopped,
  agentTriggerMatches,
  buildClaudeArgs,
  buildPrompt,
  commandPrefix,
  dailyDue,
  Debouncer,
  globToRegex,
  intervalDue,
  neededRule,
  nextDailyAt,
  parseRunOutput,
  parseScheduleInput,
  shouldIgnore,
} from '../scheduler.ts';
import { RECIPES, findRecipe } from '../recipes.ts';
import { describeTrigger } from '../../shared/schedules.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- gatilhos de tempo ----------------

test('diário: só dispara depois do horário e uma vez por dia', () => {
  const before = new Date(2026, 11, 2, 17, 59);
  const at18 = new Date(2026, 11, 2, 18, 0, 5);
  assert.equal(dailyDue('18:00', undefined, before), false);
  assert.equal(dailyDue('18:00', undefined, at18), true);
  const fired = at18.getTime();
  assert.equal(dailyDue('18:00', undefined, new Date(2026, 11, 2, 18, 30), fired), false);
  assert.equal(dailyDue('18:00', undefined, new Date(2026, 11, 3, 18, 0, 1), fired), true);
});

test('diário: respeita os dias da semana (0 = domingo)', () => {
  const wed = new Date(2026, 11, 2, 18, 5); // quarta
  const sat = new Date(2026, 11, 5, 18, 5); // sábado
  assert.equal(wed.getDay(), 3);
  assert.equal(sat.getDay(), 6);
  const weekdays = [1, 2, 3, 4, 5];
  assert.equal(dailyDue('18:00', weekdays, wed), true);
  assert.equal(dailyDue('18:00', weekdays, sat), false);
});

test('diário: próximo horário depois de agora, pulando dias não marcados', () => {
  const now = new Date(2026, 11, 2, 18, 30); // quarta, depois de 18h
  assert.equal(nextDailyAt('18:00', undefined, now).getTime(), new Date(2026, 11, 3, 18, 0).getTime());
  assert.equal(nextDailyAt('18:00', [1], now).getTime(), new Date(2026, 11, 7, 18, 0).getTime()); // próxima segunda
  assert.equal(nextDailyAt('19:00', undefined, now).getTime(), new Date(2026, 11, 2, 19, 0).getTime()); // ainda hoje
});

test('intervalo: vence só quando o tempo passou', () => {
  const last = Date.UTC(2026, 11, 2, 12, 0);
  assert.equal(intervalDue(15, last + 14 * 60_000, last), false);
  assert.equal(intervalDue(15, last + 15 * 60_000, last), true);
});

// ---------------- arquivos ----------------

test('glob → regex: ** atravessa pastas, * não, {a,b} é alternativa', () => {
  const src = globToRegex('src/**');
  assert.equal(src.test('src/a.ts'), true);
  assert.equal(src.test('src/x/y/z.ts'), true);
  assert.equal(src.test('lib/src/a.ts'), false);
  assert.equal(src.test('srcx/a.ts'), false);

  const any = globToRegex('**/*');
  assert.equal(any.test('README.md'), true);
  assert.equal(any.test('a/b/c.ts'), true);

  const tsOnly = globToRegex('src/**/*.ts');
  assert.equal(tsOnly.test('src/a.ts'), true);
  assert.equal(tsOnly.test('src/deep/a.ts'), true);
  assert.equal(tsOnly.test('src/a.tsx'), false);
  assert.equal(tsOnly.test('test/a.ts'), false);

  assert.equal(globToRegex('*.ts').test('a.ts'), true);
  assert.equal(globToRegex('*.ts').test('dir/a.ts'), false);
  assert.equal(globToRegex('{src,tests}/**').test('tests/x.ts'), true);
  assert.equal(globToRegex('a.b/**').test('axb/c'), false); // ponto é literal
});

test('ignora .git, node_modules, .fabrica e .DS_Store', () => {
  assert.equal(shouldIgnore('.git/HEAD'), true);
  assert.equal(shouldIgnore('src/node_modules/x.js'), true);
  assert.equal(shouldIgnore('.fabrica/runs/x.json'), true);
  assert.equal(shouldIgnore('src/.DS_Store'), true);
  assert.equal(shouldIgnore('src/app.ts'), false);
  assert.equal(shouldIgnore('src/gitignore.ts'), false);
});

test('Debouncer: agrupa caminhos repetidos e entrega depois do silêncio', async () => {
  const batches: string[][] = [];
  const d = new Debouncer(80, (items) => batches.push(items));
  d.push('a.ts');
  await sleep(30);
  d.push('b.ts');
  d.push('a.ts');
  await sleep(30);
  assert.equal(batches.length, 0, 'ainda dentro da janela de silêncio');
  await sleep(120);
  assert.deepEqual(batches, [['a.ts', 'b.ts']]);
  d.push('c.ts');
  await sleep(120);
  assert.deepEqual(batches[1], ['c.ts']);
  d.push('d.ts');
  d.cancel();
  await sleep(120);
  assert.equal(batches.length, 2, 'cancelado não entrega');
});

// ---------------- agente parou ----------------

test('agente parou: só transição working → waiting/idle', () => {
  assert.equal(agentStopped('working', 'idle'), true);
  assert.equal(agentStopped('working', 'waiting'), true);
  assert.equal(agentStopped('idle', 'working'), false);
  assert.equal(agentStopped('working', 'working'), false);
  assert.equal(agentStopped(undefined, 'idle'), false);
});

test('agente parou: casa por agentKey, por pasta (padrão) ou com qualquer agente', () => {
  const a = { key: 'api-1234', cwd: '/proj/app/' };
  const sameFolder = { cwd: '/proj/app' };
  const other = { cwd: '/proj/outro' };
  assert.equal(agentTriggerMatches({ type: 'agent-stopped', agentKey: 'api-1234' }, other, a), true);
  assert.equal(agentTriggerMatches({ type: 'agent-stopped', agentKey: 'outro' }, sameFolder, a), false);
  assert.equal(agentTriggerMatches({ type: 'agent-stopped' }, sameFolder, a), true);
  assert.equal(agentTriggerMatches({ type: 'agent-stopped' }, other, a), false);
  assert.equal(agentTriggerMatches({ type: 'agent-stopped', cwdMatch: false }, other, a), true);
});

// ---------------- escopo → argumentos do claude ----------------

test('escopo vira --allowedTools e nada mais largo (sem bypass)', () => {
  const args = buildClaudeArgs({
    scope: { allowedTools: ['Read', 'Grep', 'Bash(npm test*)'], addDirs: ['/tmp/logs'] },
    model: 'haiku',
    maxBudgetUSD: 0.05,
    sessionId: '6f1c2d3e-0000-4000-8000-000000000000',
  });
  assert.ok(args.includes('--allowedTools=Read,Grep,Bash(npm test*)'));
  const val = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(val('--permission-prompts'), 'none');
  assert.equal(val('--permission-mode'), 'default');
  assert.equal(val('--max-budget-usd'), '0.05');
  assert.equal(val('--model'), 'haiku');
  assert.equal(val('--output-format'), 'json');
  assert.ok(args.includes('--no-session-persistence'));
  assert.deepEqual(args.slice(args.indexOf('--add-dir')), ['--add-dir', '/tmp/logs']);
  for (const bad of ['bypassPermissions', 'dangerously-skip-permissions', 'acceptEdits', 'auto']) {
    assert.ok(!args.some((a) => a.includes(bad)), `não deve conter ${bad}`);
  }
});

test('escrita fica negada, salvo se estiver no escopo', () => {
  const denied = (allowedTools: string[]) =>
    buildClaudeArgs({ scope: { allowedTools, addDirs: [] }, model: 'sonnet', maxBudgetUSD: 0.5, sessionId: 's' }).find((a) => a.startsWith('--disallowedTools='));
  assert.equal(denied(['Read']), '--disallowedTools=Edit,Write,NotebookEdit');
  assert.equal(denied(['Read', 'Edit']), '--disallowedTools=Write,NotebookEdit');
});

test('escopo vazio não passa --allowedTools', () => {
  const args = buildClaudeArgs({ scope: { allowedTools: [], addDirs: [] }, model: 'sonnet', maxBudgetUSD: 0.5, sessionId: 's' });
  assert.ok(!args.some((a) => a.startsWith('--allowedTools')));
  assert.equal(args.includes('--add-dir'), false);
});

test('modo de permissão: só default ou plan, nunca bypass', () => {
  const v = parseScheduleInput({ name: 'x', mission: 'y', cwd: tmpdir(), scope: { permissionMode: 'bypassPermissions' } });
  assert.equal(v.scope.permissionMode, 'default');
  const p = parseScheduleInput({ name: 'x', mission: 'y', cwd: tmpdir(), scope: { permissionMode: 'plan' } });
  assert.equal(p.scope.permissionMode, 'plan');
});

// ---------------- negações → regra que faltou ----------------

test('regra que faltou: Bash vira prefixo, pasta fora vira "Pastas extras"', () => {
  const ctx = { cwd: '/proj', scope: { allowedTools: ['Read'], addDirs: ['/proj/logs'] } };
  assert.equal(neededRule({ tool_name: 'Bash', tool_input: { command: 'npm test -- --watch' } }, ctx), 'libere Bash(npm test*) no escopo');
  assert.equal(neededRule({ tool_name: 'Bash', tool_input: { command: 'ls -la /x' } }, ctx), 'libere Bash(ls*) no escopo');
  assert.equal(neededRule({ tool_name: 'Bash', tool_input: { command: 'cat /etc/hosts' } }, ctx), 'libere Bash(cat*) no escopo');
  assert.equal(neededRule({ tool_name: 'Read', tool_input: { file_path: '/var/log/app/err.log' } }, ctx), 'libere a pasta /var/log/app em "Pastas extras"');
  assert.equal(neededRule({ tool_name: 'Read', tool_input: { file_path: '/proj/logs/a.log' } }, ctx), 'libere Read no escopo');
  assert.equal(neededRule({ tool_name: 'WebFetch', tool_input: { url: 'https://x' } }, ctx), 'libere WebFetch no escopo');
  assert.equal(commandPrefix('git diff HEAD~1'), 'git diff');
  assert.equal(commandPrefix('pytest'), 'pytest');
});

test('saída do claude: ok, precisa de você com regra exata, erro, tempo e custo', () => {
  const ctx = { cwd: '/proj', scope: { allowedTools: ['Read'], addDirs: [] } };
  const ex = (o: unknown, extra: Partial<{ timedOut: boolean; error: string; stdout: string }> = {}) => ({
    code: 0,
    stderr: '',
    timedOut: false,
    stdout: extra.stdout ?? JSON.stringify(o),
    ...extra,
  });

  const ok = parseRunOutput(ex({ subtype: 'success', is_error: false, result: 'Nada a apontar.', total_cost_usd: 0.012, permission_denials: [] }), ctx);
  assert.deepEqual(ok, { status: 'ok', summary: 'Nada a apontar.', costUSD: 0.012, needs: [] });

  const denied = parseRunOutput(
    ex({
      subtype: 'success',
      result: 'Não consegui rodar os testes.',
      total_cost_usd: 0.03,
      permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'npm test -- --watch' } }],
    }),
    ctx,
  );
  assert.equal(denied.status, 'needs_you');
  assert.deepEqual(denied.needs, ['libere Bash(npm test*) no escopo']);
  assert.equal(denied.summary, 'Não consegui rodar os testes.');

  const err = parseRunOutput(ex({ is_error: true, subtype: 'error_during_execution', result: 'falhou' }), ctx);
  assert.equal(err.status, 'error');
  assert.equal(err.summary, 'falhou');

  const budget = parseRunOutput(ex({ subtype: 'error_max_budget_usd', total_cost_usd: 0.05 }), ctx);
  assert.equal(budget.status, 'error');
  assert.match(budget.summary, /Limite de custo/);

  assert.equal(parseRunOutput({ code: null, stdout: '', stderr: '', timedOut: true }, ctx).status, 'timeout');
  assert.equal(parseRunOutput({ code: null, stdout: '', stderr: '', timedOut: false, error: 'ENOENT' }, ctx).status, 'error');
  assert.match(parseRunOutput({ code: 1, stdout: 'lixo', stderr: 'boom', timedOut: false }, ctx).summary, /Saída inesperada/);

  const blocked = parseRunOutput(ex({ subtype: 'success', result: 'Não consegui: a permissão foi negada para ler o diretório.' }), ctx);
  assert.equal(blocked.status, 'needs_you');
  assert.match(blocked.needs[0], /^revise o escopo/);

  // Caso real: o modelo disse "falta a permissão da ferramenta Bash" sem registrar negação.
  const prose = parseRunOutput(ex({ subtype: 'success', result: 'Item 2 não executado, pois falta a permissão da ferramenta Bash.' }), ctx);
  assert.equal(prose.status, 'needs_you');
  assert.match(prose.needs[0], /^libere Bash no escopo/);

  // Resposta normal que só menciona a palavra não vira bloqueio.
  const normal = parseRunOutput(ex({ subtype: 'success', result: 'Li o arquivo com Read e achei 42.' }), ctx);
  assert.equal(normal.status, 'ok');
});

test('saída com linhas extras antes do JSON ainda é lida (última linha)', () => {
  const ctx = { cwd: '/proj', scope: { allowedTools: [], addDirs: [] } };
  const out = parseRunOutput({ code: 0, stdout: 'aviso qualquer\n' + JSON.stringify({ subtype: 'success', result: 'oi' }), stderr: '', timedOut: false }, ctx);
  assert.equal(out.status, 'ok');
  assert.equal(out.summary, 'oi');
});

// ---------------- validação e prompt ----------------

test('parseScheduleInput: aplica padrões e normaliza', () => {
  const v = parseScheduleInput({
    name: '  Revisor  ',
    mission: 'Revise.',
    cwd: tmpdir(),
    triggers: [{ type: 'daily', at: '18:00', weekdays: [3, 1, 1] }, { type: 'files', glob: 'src/**' }, { type: 'interval', minutes: 15 }],
    scope: { allowedTools: [' Read ', '', 'Bash(npm test*)'] },
  });
  assert.equal(v.name, 'Revisor');
  assert.equal(v.emoji, '⏰');
  assert.equal(v.enabled, true);
  assert.deepEqual(v.limits, { maxBudgetUSD: 0.5, timeoutMin: 10 });
  assert.deepEqual(v.scope.allowedTools, ['Read', 'Bash(npm test*)']);
  assert.deepEqual(v.triggers[0], { type: 'daily', at: '18:00', weekdays: [1, 3] });
  assert.deepEqual(v.triggers[1], { type: 'files', glob: 'src/**', debounceSec: 20 });
  assert.deepEqual(v.triggers[2], { type: 'interval', minutes: 15 });
});

test('parseScheduleInput: rejeita entradas inválidas com mensagem para o usuário', () => {
  const base = { name: 'x', mission: 'y', cwd: tmpdir() };
  const fails = (patch: Record<string, unknown>, re: RegExp) => assert.throws(() => parseScheduleInput({ ...base, ...patch }), re);
  fails({ name: '' }, /nome/);
  fails({ mission: '' }, /missão/);
  fails({ cwd: '/nao/existe/fabrica' }, /pasta não existe/);
  fails({ triggers: [{ type: 'daily', at: '25:00' }] }, /horário inválido/);
  fails({ triggers: [{ type: 'interval', minutes: 2 }] }, /intervalo/);
  fails({ triggers: [{ type: 'files', glob: '/etc/**' }] }, /padrão de arquivos inválido/);
  fails({ triggers: [{ type: 'cron' }] }, /gatilho desconhecido/);
  fails({ scope: { allowedTools: ['Bash(npm test*), Write'] } }, /regra inválida/);
  fails({ scope: { allowedTools: ['read'] } }, /regra inválida/);
  fails({ limits: { maxBudgetUSD: 500 } }, /limite de custo/);
  fails({ limits: { timeoutMin: 0 } }, /limite de tempo/);
  fails({ scope: { addDirs: ['/nao/existe/logs'] } }, /pasta extra não existe/);
});

test('buildPrompt: gatilho, limites, ferramentas e resumo anterior entram no contexto', () => {
  const prompt = buildPrompt(
    {
      name: 'Vigia',
      mission: 'Procure erros.',
      cwd: '/proj',
      limits: { maxBudgetUSD: 0.1, timeoutMin: 5 },
      scope: { allowedTools: ['Read', 'Grep'], addDirs: [] },
    },
    { reason: 'A cada 15 min', extra: ['Arquivos alterados: a.log'], previous: 'Sem erros novos.' },
  );
  assert.match(prompt, /^Procure erros\./);
  assert.match(prompt, /Gatilho: A cada 15 min/);
  assert.match(prompt, /Arquivos alterados: a\.log/);
  assert.match(prompt, /US\$ 0\.1/);
  assert.match(prompt, /Ferramentas pré-aprovadas: Read, Grep\. .*tente usá-la mesmo assim/);
  assert.match(prompt, /Resumo da rodada anterior.*Sem erros novos\./);
});

test('receitas: nomes únicos, passam pelo validador e não têm escopo perigoso', () => {
  assert.equal(new Set(RECIPES.map((r) => r.id)).size, RECIPES.length);
  assert.deepEqual(
    RECIPES.map((r) => r.name),
    ['Revisor de mudanças', 'Guardião dos testes', 'Zelador de dependências', 'Relator do dia', 'Vigia de erros'],
  );
  for (const r of RECIPES) {
    const v = parseScheduleInput({ name: r.name, mission: r.mission, cwd: tmpdir(), triggers: r.triggers, scope: r.scope, limits: r.limits, model: r.model });
    assert.ok(v.triggers.length >= 1, `${r.name} tem gatilho`);
    for (const tool of r.scope.allowedTools) assert.ok(!/bypass|Write|Edit/.test(tool), `${r.name}: ${tool} não é de leitura`);
  }
  assert.equal(findRecipe('vigia-de-erros')?.needsAddDirs, true);
  assert.equal(findRecipe('nao-existe'), undefined);
});

test('describeTrigger: rótulos legíveis', () => {
  assert.equal(describeTrigger({ type: 'daily', at: '18:00' }), 'Todo dia às 18:00');
  assert.equal(describeTrigger({ type: 'daily', at: '09:00', weekdays: [1, 5] }), 'Seg, Sex às 09:00');
  assert.equal(describeTrigger({ type: 'interval', minutes: 15 }), 'A cada 15 min');
  assert.equal(describeTrigger({ type: 'interval', minutes: 120 }), 'A cada 2 h');
  assert.equal(describeTrigger({ type: 'files', glob: 'src/**', debounceSec: 20 }), 'Arquivos em src/** (espera 20 s)');
  assert.equal(describeTrigger({ type: 'agent-stopped', agentKey: 'x' }, 'Api'), 'Quando Api parar');
  assert.equal(describeTrigger({ type: 'manual' }), 'Rodar agora');
});
