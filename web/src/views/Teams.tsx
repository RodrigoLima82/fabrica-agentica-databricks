import { useEffect, useState } from 'react';
import type { RolePreset, TaskTrace, Team, TeamPlan, TeamTask } from '../../../shared/types.ts';
import { api, useLive } from '../api.ts';
import { PERMISSION_MODES, ago, usd } from '../util.ts';
import { ModelOptions, useModels } from '../models.ts';
import { StateDot } from '../components/StatePill.tsx';
import { FolderInput } from '../components/FolderInput.tsx';

const PHASE: Record<Team['phase'], { label: string; color: string }> = {
  working: { label: 'Trabalhando', color: '#0aac23' },
  challenge: { label: 'Rodada de desafio', color: '#f18a59' },
  synthesis: { label: 'Síntese', color: '#257de0' },
  paused: { label: 'Pausado (orçamento)', color: '#dc3c3d' },
  done: { label: 'Concluído', color: '#8b93a5' },
  stopped: { label: 'Encerrado', color: '#5b6273' },
};

function fmtDur(ms?: number): string {
  if (!ms || ms < 1000) return '<1s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m${rem}s` : `${m}m`;
}

function TraceModal({ traceId, onClose }: { traceId: string; onClose: () => void }) {
  const [trace, setTrace] = useState<TaskTrace | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<TaskTrace>(`/api/traces/${encodeURIComponent(traceId)}`)
      .then(setTrace)
      .catch((e) => setErr((e as Error).message));
  }, [traceId]);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <h2>🔭 Trace {trace?.taskId ?? traceId.slice(0, 8)}</h2>
        {err && <div className="error">{err}</div>}
        {!trace && !err && <div className="muted">Carregando…</div>}
        {trace && (
          <>
            <div className="muted small mono">
              trace_id: {trace.traceId} · agent: {trace.agentKey}
              {trace.role ? ` (${trace.role})` : ''}
              {trace.squad ? ` · squad: ${trace.squad}` : ''}
            </div>
            <div className="row wrap" style={{ margin: '8px 0' }}>
              <span className="chip static">💵 {usd(trace.costUSD)}</span>
              <span className="chip static">🛠 {trace.toolCalls} tools</span>
              <span className="chip static">⏱ {fmtDur(trace.durationMs)}</span>
              <span className="chip static">📌 {trace.outcome}</span>
              {trace.mlflow?.exported && (
                <span className="chip static">
                  MLflow ✔{' '}
                  {trace.mlflow.traceUrl && (
                    <a href={trace.mlflow.traceUrl} target="_blank" rel="noreferrer">
                      abrir
                    </a>
                  )}
                </span>
              )}
              {trace.mlflow && !trace.mlflow.exported && trace.mlflow.error && <span className="chip-warn">MLflow: {trace.mlflow.error}</span>}
            </div>
            <div className="file" style={{ maxHeight: '360px', overflow: 'auto' }}>
              {trace.spans.length === 0 ? (
                <div className="muted small">Nenhum span detalhado capturado nesta janela.</div>
              ) : (
                trace.spans.map((s) => (
                  <div key={s.id} style={{ padding: '4px 0', borderBottom: '1px solid var(--line)' }}>
                    <span className="mono small">
                      {s.kind === 'llm' ? '🧠 LLM' : '🛠 TOOL'} <b>{s.name}</b>
                      {s.ok === false ? ' ❌' : ''}
                      {s.endedAt && s.endedAt > s.startedAt ? ` · ${fmtDur(s.endedAt - s.startedAt)}` : ''}
                      {s.tokens ? ` · in:${s.tokens.input + s.tokens.cacheRead} out:${s.tokens.output}` : ''}
                    </span>
                    {s.detail && <div className="muted small">{s.detail}</div>}
                  </div>
                ))
              )}
            </div>
          </>
        )}
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
}

function FileModal({ teamId, path, onClose }: { teamId: string; path: string; onClose: () => void }) {
  const [text, setText] = useState<string>('Carregando…');
  useEffect(() => {
    api<{ text: string }>(`/api/teams/${encodeURIComponent(teamId)}/file?path=${encodeURIComponent(path)}`)
      .then((r) => setText(r.text))
      .catch((e) => setText(`Não consegui abrir: ${(e as Error).message}`));
  }, [teamId, path]);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <h2 className="mono small">{path.replace(/^\/Users\/[^/]+/, '~')}</h2>
        <pre className="file">{text}</pre>
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
}

function TeamCard({ team, onOpen }: { team: Team; onOpen: (key: string) => void }) {
  const { agents } = useLive();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [file, setFile] = useState<string | null>(null);
  const [traceId, setTraceId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nick, setNick] = useState('');
  const done = team.tasks.filter((t) => t.status === 'done').length;
  const pct = team.tasks.length ? Math.round((done / team.tasks.length) * 100) : 0;
  const teamAgents = Object.entries(team.agentKeys).map(([role, key]) => ({ role: team.roles.find((r) => r.id === role)!, agent: agents.find((a) => a.key === key) }));
  const cost = teamAgents.reduce((s, x) => s + (x.agent?.costUSD ?? 0), 0);
  const limit = team.options.maxBudgetUSD !== undefined ? team.options.maxBudgetUSD + (team.budgetBonusUSD ?? 0) : undefined;
  const doneWithCost = team.tasks.filter((t) => t.status === 'done' && typeof t.costUSD === 'number');
  const avgTaskCost = doneWithCost.length ? doneWithCost.reduce((s, t) => s + (t.costUSD ?? 0), 0) / doneWithCost.length : done > 0 && cost > 0 ? cost / done : null;
  const open = team.questions.filter((q) => !q.answer);
  const active = team.phase !== 'done' && team.phase !== 'stopped';

  const post = async (path: string, body: unknown = {}) => {
    setErr(null);
    try {
      await api(`/api/teams/${encodeURIComponent(team.id)}/${path}`, { body });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const saveNick = async () => {
    setEditingName(false);
    if (nick.trim() === (team.nick ?? '')) return;
    await api(`/api/teams/${encodeURIComponent(team.id)}/nick`, { body: { nick } }).catch((e) => setErr((e as Error).message));
  };

  const col = (status: TeamTask['status'][], title: string) => (
    <div className="kcol">
      <div className="kcol-head">
        {title} <b>{team.tasks.filter((t) => status.includes(t.status)).length}</b>
      </div>
      {team.tasks
        .filter((t) => status.includes(t.status))
        .map((t) => {
          const role = team.roles.find((r) => r.id === t.role);
          return (
            <div key={t.id} className={`kcard ks-${t.status}`}>
              <div className="kcard-top">
                <span className="mono">{t.id}</span>
                <span title={role?.title}>{role?.emoji}</span>
              </div>
              <div>{t.title}</div>
              {t.dependsOn.length > 0 && t.status === 'todo' && <div className="muted small">depende de {t.dependsOn.join(', ')}</div>}
              {(t.costUSD !== undefined || t.toolCalls !== undefined || t.durationMs !== undefined) && (
                <div className="muted small mono">
                  {[
                    t.costUSD !== undefined ? usd(t.costUSD) : '',
                    t.toolCalls !== undefined ? `${t.toolCalls} tools` : '',
                    t.durationMs !== undefined ? fmtDur(t.durationMs) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
              <div className="row" style={{ gap: '8px' }}>
                {t.report && (
                  <button className="link small" onClick={() => setFile(t.report!)}>
                    ver relatório
                  </button>
                )}
                {t.traceId && (
                  <button className="link small" onClick={() => setTraceId(t.traceId!)}>
                    trace
                  </button>
                )}
              </div>
            </div>
          );
        })}
    </div>
  );

  return (
    <div className="team">
      <div className="team-head clickable" role="button" tabIndex={0} onClick={() => setExpanded((v) => !v)} onKeyDown={(e) => e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && setExpanded((v) => !v)} title={expanded ? 'Recolher' : 'Expandir'}>
        <div>
          <div className="team-name">
            <span className="chevron">{expanded ? '▾' : '▸'}</span> 🧩{' '}
            {editingName ? (
              <input
                autoFocus
                className="team-name-input"
                value={nick}
                maxLength={40}
                placeholder={team.name}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setNick(e.target.value)}
                onBlur={saveNick}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setEditingName(false);
                }}
              />
            ) : (
              <>
                {team.nick ?? team.name}{' '}
                <button
                  className="link small"
                  title="Renomear o time (apelido; o nome das sessões não muda)"
                  onClick={(e) => {
                    e.stopPropagation();
                    setNick(team.nick ?? '');
                    setEditingName(true);
                  }}
                >
                  ✎
                </button>
                {team.nick && <span className="muted small"> · {team.name}</span>}
              </>
            )}
          </div>
          <div className="muted small">
            {team.cwd.replace(/^\/Users\/[^/]+/, '~')} · começou há {ago(team.createdAt)}
            {cost ? ` · ${usd(cost)}` : ''}
            {limit !== undefined ? ` / teto ${usd(limit)}` : ''}
            {avgTaskCost !== null ? ` · ~${usd(avgTaskCost)}/tarefa` : ''}
          </div>
        </div>
        <div className="team-head-side">
          {open.length > 0 && <span className="chip-warn">! {open.length} pergunta{open.length > 1 ? 's' : ''}</span>}
          <span className="pill" style={{ ['--c' as string]: PHASE[team.phase].color }}>
            <span className="pill-icon">●</span> {PHASE[team.phase].label}
          </span>
        </div>
      </div>
      <div className="progress big">
        <div className="progress-bar" style={{ width: `${pct}%` }} />
        <span className="progress-label">
          {done}/{team.tasks.length} tarefas · {pct}%
        </span>
      </div>

      <div className="team-roles">
        {teamAgents.map(({ role, agent }) => (
          <button key={role.id} className="role-chip" onClick={(e) => { e.stopPropagation(); agent && onOpen(agent.key); }} disabled={!agent}>
            {agent ? <StateDot state={agent.state} /> : <span className="dot" />}
            <span>{role.emoji}</span>
            <span className="role-title">{role.title}</span>
            {agent?.progressNote && <span className="muted small">{agent.progressNote}</span>}
          </button>
        ))}
      </div>

      {team.phase === 'paused' && team.budgetPaused && (
        <div className="needs-you" style={{ marginTop: '8px' }}>
          <div className="needs-you-title">⏸ PAUSADO POR ORÇAMENTO</div>
          <div className="small">{team.budgetPaused.reason}. O contexto das sessões foi mantido.</div>
          <div className="row wrap" style={{ marginTop: '6px' }}>
            <button className="btn small primary" onClick={() => void post('budget/resume', { addUSD: 5 })}>
              ▶ Liberar +US$ 5 e retomar
            </button>
            <button className="btn small" onClick={() => void post('budget/resume', { addUSD: 15 })}>
              ▶ +US$ 15
            </button>
            <button className="btn small ghost" onClick={() => void post('budget/resume', { clear: true })}>
              Retomar sem teto
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <>
          <div className="team-goal">{team.goal}</div>

          {open.length > 0 && (
        <div className="needs-you">
          <div className="needs-you-title">! PRECISA DE VOCÊ</div>
          {open.map((q) => (
            <div key={q.id} className="question">
              <div>
                <b>{team.roles.find((r) => r.id === q.role)?.title}</b> pergunta: {q.question}
              </div>
              <div className="row">
                <input value={answers[q.id] ?? ''} onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })} placeholder="Sua resposta…" onKeyDown={(e) => e.key === 'Enter' && post('answer', { qid: q.id, answer: answers[q.id] })} />
                <button className="btn primary" disabled={!answers[q.id]?.trim()} onClick={() => post('answer', { qid: q.id, answer: answers[q.id] })}>
                  Responder
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="kanban">
        {col(['todo', 'blocked'], 'A fazer')}
        {col(['doing'], 'Fazendo')}
        {col(['done'], 'Feito')}
      </div>

      <div className="team-actions">
        {team.synthesisPath && (
          <button className="btn primary" onClick={() => setFile(team.synthesisPath!)}>
            📄 Ver síntese
          </button>
        )}
        <button className="btn ghost" onClick={() => setFile(`${team.runDir}/tasks.json`)}>
          tasks.json
        </button>
        {(active || teamAgents.some((x) => x.agent?.tmux?.alive)) && (
          <button className="btn danger" onClick={() => confirm(`Encerrar as sessões do time ${team.name}?`) && post('stop')}>
            ■ {active ? 'Encerrar time' : 'Encerrar sessões'}
          </button>
        )}
        {!active && (
          <button className="btn ghost" onClick={() => confirm(`Remover o time ${team.name} do painel? (os arquivos do run ficam na pasta)`) && post('forget')}>
            Remover
          </button>
        )}
        {err && <span className="error small">{err}</span>}
      </div>
        </>
      )}
      {file && <FileModal teamId={team.id} path={file} onClose={() => setFile(null)} />}
      {traceId && <TraceModal traceId={traceId} onClose={() => setTraceId(null)} />}
    </div>
  );
}

function linesToArr(s: string): string[] {
  return s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** kebab-case seguro para nomes de sessão tmux (o nome do time vira prefixo das sessões). */
function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function NewTeam({ onDone }: { onDone: () => void }) {
  const models = useModels();
  const [roles, setRoles] = useState<RolePreset[]>([]);
  const [goal, setGoal] = useState('');
  const [cwd, setCwd] = useState('');
  const [maxRoles, setMaxRoles] = useState(4);
  const [hint, setHint] = useState('');
  const [plan, setPlan] = useState<(TeamPlan & { costUSD?: number }) | null>(null);
  const [opts, setOpts] = useState({ challenge: true, worktrees: false, permissionMode: 'default', model: '', maxBudgetUSD: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<RolePreset[]>('/api/roles').then(setRoles).catch(() => {});
  }, []);

  const doPlan = async () => {
    setBusy('O Claude está montando o time (pode levar ~1 min)…');
    setErr(null);
    try {
      const r = await api<{ cwd: string; plan: TeamPlan & { costUSD?: number } }>('/api/teams/plan', { body: { goal, cwd, maxRoles, hint } });
      setCwd(r.cwd);
      setPlan(r.plan);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const launch = async () => {
    if (!plan) return;
    setBusy('Subindo o time…');
    setErr(null);
    try {
      const budget = opts.maxBudgetUSD.trim() ? Number(opts.maxBudgetUSD.replace(',', '.')) : undefined;
      await api('/api/teams', { body: { plan, cwd, options: { ...opts, maxBudgetUSD: budget } } });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const upd = (patch: Partial<TeamPlan>) => setPlan(plan ? { ...plan, ...patch } : plan);

  if (!plan) {
    return (
      <div className="team new-team">
        <h2>🧩 Novo time</h2>
        <div className="form">
          <label>
            O que o time deve fazer?
            <textarea autoFocus rows={8} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="ex.: criar uma POC de pipeline de ingestão com testes e documentação no meu workspace" />
          </label>
          <div className="row">
            <label className="grow">
              Pasta de trabalho
              <FolderInput id="team-cwd" value={cwd} onChange={setCwd} />
            </label>
            <label>
              Máx. de papéis
              <select value={maxRoles} onChange={(e) => setMaxRoles(Number(e.target.value))}>
                {[2, 3, 4, 5, 6].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Observações (opcional)
            <textarea rows={3} value={hint} onChange={(e) => setHint(e.target.value)} placeholder="ex.: use Python, não mexa no módulo X, quero um QA" />
          </label>
          {err && <div className="error">{err}</div>}
          <div className="modal-actions">
            <button className="btn ghost" onClick={onDone}>
              Cancelar
            </button>
            <button className="btn primary" disabled={!!busy || !goal.trim() || !cwd.trim()} onClick={doPlan} title={!cwd.trim() ? 'Escolha a pasta de trabalho' : undefined}>
              {busy ?? '✨ Planejar com Claude'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const roleIds = plan.roles.map((r) => r.id);
  return (
    <div className="team new-team">
      <h2>🧩 Revise o time “{plan.name}”</h2>
      <p className="muted small">Nada sobe antes da sua aprovação. Edite papéis, tarefas e opções à vontade. {plan.costUSD ? `Planejamento custou ${usd(plan.costUSD)}.` : ''}</p>
      <label className="form">
        Nome do time
        <input value={plan.name} onChange={(e) => upd({ name: e.target.value })} onBlur={(e) => upd({ name: slugify(e.target.value) || plan.name })} />
        <span className="muted small">Vira o nome das sessões dos agentes — ao sair do campo ele vira kebab-case.</span>
      </label>
      <label className="form">
        Objetivo
        <textarea rows={2} value={plan.goal} onChange={(e) => upd({ goal: e.target.value })} />
      </label>

      <h3>Papéis</h3>
      <div className="plan-roles">
        {plan.roles.map((r, i) => (
          <div key={i} className="plan-role">
            <input className="emoji-in" value={r.emoji} onChange={(e) => upd({ roles: plan.roles.map((x, j) => (j === i ? { ...x, emoji: e.target.value } : x)) })} />
            <input value={r.title} onChange={(e) => upd({ roles: plan.roles.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
            <span className="mono small muted">{r.id}</span>
            <textarea rows={2} value={r.mission} onChange={(e) => upd({ roles: plan.roles.map((x, j) => (j === i ? { ...x, mission: e.target.value } : x)) })} />
            <button className="btn ghost small" onClick={() => upd({ roles: plan.roles.filter((_, j) => j !== i), tasks: plan.tasks.filter((t) => t.role !== r.id) })}>
              remover
            </button>
          </div>
        ))}
        <select
          value=""
          onChange={(e) => {
            const p = roles.find((x) => x.id === e.target.value);
            if (p && !roleIds.includes(p.id)) upd({ roles: [...plan.roles, { id: p.id, title: p.title, emoji: p.emoji, mission: p.mission }] });
          }}
        >
          <option value="">＋ adicionar papel…</option>
          {roles
            .filter((r) => !roleIds.includes(r.id))
            .map((r) => (
              <option key={r.id} value={r.id}>
                {r.emoji} {r.title}
              </option>
            ))}
        </select>
      </div>

      <h3>Backlog</h3>
      <table className="table plan-tasks">
        <thead>
          <tr>
            <th>ID</th>
            <th>Tarefa</th>
            <th>Papel</th>
            <th>Depende de</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {plan.tasks.map((t, i) => (
            <tr key={i}>
              <td className="mono">{t.id}</td>
              <td>
                <input value={t.title} onChange={(e) => upd({ tasks: plan.tasks.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
                {t.description && <div className="muted small">{t.description}</div>}
              </td>
              <td>
                <select value={t.role} onChange={(e) => upd({ tasks: plan.tasks.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)) })}>
                  {plan.roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.emoji} {r.title}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  className="mono"
                  value={t.dependsOn.join(', ')}
                  onChange={(e) => upd({ tasks: plan.tasks.map((x, j) => (j === i ? { ...x, dependsOn: e.target.value.split(/[,\s]+/).filter(Boolean) } : x)) })}
                />
              </td>
              <td>
                <button className="btn ghost small" onClick={() => upd({ tasks: plan.tasks.filter((_, j) => j !== i) })}>
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button
        className="btn ghost small"
        onClick={() => upd({ tasks: [...plan.tasks, { id: `T${plan.tasks.length + 1}`, title: 'Nova tarefa', role: plan.roles[0]?.id ?? '', dependsOn: [] }] })}
      >
        ＋ tarefa
      </button>

      <div className="row two">
        <label className="form">
          Fora do escopo (um por linha)
          <textarea rows={3} value={plan.outOfScope.join('\n')} onChange={(e) => upd({ outOfScope: linesToArr(e.target.value) })} />
        </label>
        <label className="form">
          Critérios de aceite (um por linha)
          <textarea rows={3} value={plan.acceptance.join('\n')} onChange={(e) => upd({ acceptance: linesToArr(e.target.value) })} />
        </label>
      </div>

      <h3>Opções</h3>
      <div className="row wrap">
        <label className="check">
          <input type="checkbox" checked={opts.challenge} onChange={(e) => setOpts({ ...opts, challenge: e.target.checked })} /> rodada de desafio entre papéis
        </label>
        <label className="check">
          <input type="checkbox" checked={opts.worktrees} onChange={(e) => setOpts({ ...opts, worktrees: e.target.checked })} /> git worktree por papel
        </label>
        <label>
          Permissões
          <select value={opts.permissionMode} onChange={(e) => setOpts({ ...opts, permissionMode: e.target.value })}>
            {PERMISSION_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Modelo
          <select value={opts.model} onChange={(e) => setOpts({ ...opts, model: e.target.value })}>
            <ModelOptions models={models} extra={opts.model} />
          </select>
        </label>
        <label>
          Teto de orçamento (US$, opcional)
          <input type="number" min={0.5} step={0.5} placeholder="sem teto" value={opts.maxBudgetUSD} onChange={(e) => setOpts({ ...opts, maxBudgetUSD: e.target.value })} />
        </label>
      </div>
      <p className="muted small">
        Cada papel é uma sessão completa do Claude Code, então o custo cresce com o tamanho do time. Pasta: <span className="mono">{cwd}</span>
      </p>
      {err && <div className="error">{err}</div>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={() => setPlan(null)}>
          ← Voltar
        </button>
        <button className="btn primary" disabled={!!busy || !plan.name.trim() || !plan.roles.length || !plan.tasks.length} onClick={launch}>
          {busy ?? `🚀 Subir time com ${plan.roles.length} papéis`}
        </button>
      </div>
    </div>
  );
}

export function TeamsView({ onOpen, creating, setCreating }: { onOpen: (key: string) => void; creating: boolean; setCreating: (v: boolean) => void }) {
  const { teams } = useLive();
  return (
    <section className="view">
      {creating && <NewTeam onDone={() => setCreating(false)} />}
      {!creating && !teams.length && (
        <div className="empty big">
          Nenhum time ainda. Clique em <b>＋ Novo time</b>, descreva a tarefa e a Fábrica monta um time com um agente por papel.
        </div>
      )}
      {teams.map((t) => (
        <TeamCard key={t.id} team={t} onOpen={onOpen} />
      ))}
    </section>
  );
}
