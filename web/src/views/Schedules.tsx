import { useEffect, useState } from 'react';
import type { Agent } from '../../../shared/types.ts';
import { WEEKDAY_SHORT, describeTrigger, type QuadroEntry, type Recipe, type Run, type RunStatus, type Schedule, type ScheduleInput, type ScheduleView, type Trigger } from '../../../shared/schedules.ts';
import { api, useLive } from '../api.ts';
import { ago, usd } from '../util.ts';
import { useCwds } from '../components/NewAgentModal.tsx';
import { ModelOptions, useModels } from '../models.ts';
import './schedules.css';

const POLL_MS = 4000;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

const RUN_META: Record<RunStatus, { label: string; icon: string; color: string }> = {
  running: { label: 'Rodando', icon: '▶', color: '#257de0' },
  ok: { label: 'Concluída', icon: '✓', color: '#0aac23' },
  needs_you: { label: 'Precisa de você', icon: '!', color: '#dc3c3d' },
  timeout: { label: 'Tempo esgotado', icon: '⏱', color: '#fbb315' },
  error: { label: 'Falhou', icon: '✕', color: '#f18a59' },
};

const TRIGGER_LABEL: Record<Trigger['type'], string> = {
  daily: 'Horário',
  interval: 'Intervalo',
  files: 'Arquivos',
  'agent-stopped': 'Agente parou',
  manual: 'Manual',
};

const enc = encodeURIComponent;
const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

function until(ts: number): string {
  const m = Math.max(0, Math.round((ts - Date.now()) / 60_000));
  if (m < 1) return 'instantes';
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h` : `${Math.round(h / 24)} d`;
}

function when(ts: number): string {
  return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function toInput(s: Schedule): ScheduleInput {
  return { name: s.name, emoji: s.emoji, recipeId: s.recipeId, mission: s.mission, cwd: s.cwd, enabled: s.enabled, model: s.model, triggers: s.triggers, limits: s.limits, scope: s.scope };
}

function fromRecipe(r: Recipe): ScheduleInput {
  return { name: r.name, emoji: r.emoji, recipeId: r.id, mission: r.mission, cwd: '', enabled: true, model: r.model, triggers: r.triggers, limits: { ...r.limits }, scope: { ...r.scope, allowedTools: [...r.scope.allowedTools], addDirs: [...r.scope.addDirs] } };
}

function blank(): ScheduleInput {
  return { name: '', emoji: '⏰', mission: '', cwd: '', enabled: true, triggers: [], limits: { maxBudgetUSD: 0.5, timeoutMin: 10 }, scope: { allowedTools: ['Read', 'Grep', 'Glob'], addDirs: [], permissionMode: 'default' } };
}

type Mode = { kind: 'list' } | { kind: 'pick' } | { kind: 'form'; initial: ScheduleInput; editingId?: string };

export function SchedulesView({ onOpen }: { onOpen: (key: string) => void }) {
  const [schedules, setSchedules] = useState<ScheduleView[] | null>(null);
  const [board, setBoard] = useState<QuadroEntry[]>([]);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    api<Recipe[]>('/api/recipes').then(setRecipes).catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () => {
      Promise.all([api<ScheduleView[]>('/api/schedules'), api<QuadroEntry[]>('/api/quadro')])
        .then(([s, q]) => {
          if (!alive) return;
          setSchedules(s);
          setBoard(q);
          setErr(null);
        })
        .catch((e: Error) => {
          if (alive) setErr(e.message);
        });
    };
    load();
    const id = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [tick]);

  const reload = () => setTick((t) => t + 1);

  if (mode.kind === 'pick') {
    return (
      <section className="view sched">
        <Gallery recipes={recipes} onPick={(initial) => setMode({ kind: 'form', initial })} onBlank={() => setMode({ kind: 'form', initial: blank() })} onCancel={() => setMode({ kind: 'list' })} />
      </section>
    );
  }

  if (mode.kind === 'form') {
    return (
      <section className="view sched">
        <ScheduleForm
          key={mode.editingId ?? 'novo'}
          initial={mode.initial}
          editingId={mode.editingId}
          recipes={recipes}
          onDone={() => {
            setMode({ kind: 'list' });
            reload();
          }}
          onCancel={() => setMode({ kind: 'list' })}
        />
      </section>
    );
  }

  const count = schedules?.length ?? 0;
  const running = schedules?.filter((s) => s.running).length ?? 0;
  return (
    <section className="view sched">
      <div className="toolbar">
        <span className="muted small">
          {count ? `${count} agendado${count > 1 ? 's' : ''}` : 'Nenhum agendado'}
          {running ? ` · ${running} rodando agora` : ''}
        </span>
        <button className="btn primary" onClick={() => setMode({ kind: 'pick' })}>
          ＋ Novo agendado
        </button>
      </div>
      {err && <div className="error small">{err}</div>}
      <div className="sched-layout">
        <div className="sched-list">
          {schedules && !schedules.length && (
            <div className="empty big">
              Agendados rodam o Claude Code em segundo plano, sem janela, quando um gatilho dispara: todo dia às 18h, quando arquivos mudam, quando um agente para, ou no botão <b>Rodar agora</b>. Comece por uma receita pronta.
            </div>
          )}
          {schedules?.map((s) => (
            <ScheduleCard key={s.id} s={s} onEdit={() => setMode({ kind: 'form', initial: toInput(s), editingId: s.id })} onChanged={reload} onOpen={onOpen} />
          ))}
        </div>
        <Board entries={board} />
      </div>
    </section>
  );
}

function Gallery({ recipes, onPick, onBlank, onCancel }: { recipes: Recipe[]; onPick: (i: ScheduleInput) => void; onBlank: () => void; onCancel: () => void }) {
  return (
    <div className="sched-pick">
      <div className="toolbar">
        <h2>Escolha uma receita</h2>
        <button className="btn ghost" onClick={onCancel}>
          ← Voltar
        </button>
      </div>
      <div className="grid">
        {recipes.map((r) => (
          <button key={r.id} className="card recipe" onClick={() => onPick(fromRecipe(r))}>
            <div className="recipe-top">
              <span className="recipe-emoji">{r.emoji}</span>
              <b>{r.name}</b>
            </div>
            <div className="muted small">{r.summary}</div>
            <div className="chips">
              {r.triggers.map((t, i) => (
                <span key={i} className="chip static">
                  {describeTrigger(t)}
                </span>
              ))}
            </div>
          </button>
        ))}
        <button className="card recipe blank" onClick={onBlank}>
          <div className="recipe-top">
            <span className="recipe-emoji">＋</span>
            <b>Em branco</b>
          </div>
          <div className="muted small">Missão, gatilhos e escopo do zero.</div>
        </button>
      </div>
      {!recipes.length && <div className="muted small">Carregando receitas…</div>}
    </div>
  );
}

function NeedsBox({ needs }: { needs: string[] }) {
  return (
    <div className="needs-you">
      <div className="needs-you-title">! PRECISA DE VOCÊ</div>
      {needs.map((n) => (
        <div key={n}>{n}</div>
      ))}
      <div className="muted small">Adicione a regra no escopo (botão Editar) e rode de novo.</div>
    </div>
  );
}

function ScheduleCard({ s, onEdit, onChanged, onOpen }: { s: ScheduleView; onEdit: () => void; onChanged: () => void; onOpen: (key: string) => void }) {
  const { agents } = useLive();
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lastId = s.lastRun?.id;
  const lastStatus = s.lastRun?.status;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    api<Run[]>(`/api/schedules/${enc(s.id)}/runs`)
      .then((r) => {
        if (alive) setRuns(r);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open, s.id, lastId, lastStatus]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const agentName = (key: string) => agents.find((a) => a.key === key)?.name ?? key;
  const last = s.lastRun;
  const st = last ? RUN_META[last.status] : undefined;

  return (
    <div className={`card sched-card ${s.enabled ? '' : 'off'} ${last ? `st-${last.status}` : ''}`}>
      <div className="sched-head">
        <span className="sched-emoji">{s.emoji}</span>
        <div className="sched-titles">
          <div className="sched-name" title={s.name}>
            {s.name}
          </div>
          <div className="muted small mono">{tilde(s.cwd)}</div>
        </div>
        <label className="check switch" title={s.enabled ? 'Pausar: os gatilhos param; “Rodar agora” continua' : 'Ativar os gatilhos'}>
          <input type="checkbox" checked={s.enabled} disabled={busy} onChange={() => act(() => api(`/api/schedules/${enc(s.id)}`, { body: { ...toInput(s), enabled: !s.enabled } }))} />
          {s.enabled ? 'ativo' : 'pausado'}
        </label>
      </div>

      <div className="chips">
        {s.triggers.length ? (
          s.triggers.map((t, i) => (
            <span key={i} className="chip static">
              {describeTrigger(t, t.type === 'agent-stopped' && t.agentKey ? agentName(t.agentKey) : undefined)}
            </span>
          ))
        ) : (
          <span className="chip static">só “Rodar agora”</span>
        )}
      </div>
      <div className="sched-mission">{s.mission}</div>

      {last && st ? (
        <div className="sched-last">
          <div className="row wrap">
            <span className="pill" style={{ ['--c' as string]: st.color }}>
              <span className="pill-icon">{st.icon}</span> {st.label}
            </span>
            <span className="muted small">
              {last.trigger} · há {ago(last.startedAt)}
              {last.costUSD ? ` · ${usd(last.costUSD)}` : ''}
            </span>
          </div>
          {last.summary && <div className="run-summary">{last.summary}</div>}
          {last.needs?.length ? <NeedsBox needs={last.needs} /> : null}
        </div>
      ) : (
        <div className="muted small">Ainda não rodou.</div>
      )}

      {s.running && (
        <div className="muted small">
          <span className="spinner" /> rodando agora…
        </div>
      )}
      {!s.running && s.queued && <div className="muted small">⏳ na fila: entra quando houver vaga</div>}
      {s.enabled && s.nextRunAt && <div className="muted small">Próxima rodada em {until(s.nextRunAt)}</div>}

      <div className="sched-actions">
        <button className="btn primary small" disabled={busy || s.running || s.queued} onClick={() => act(() => api(`/api/schedules/${enc(s.id)}/run`, { body: {} }))}>
          ▶ Rodar agora
        </button>
        <button className="btn ghost small" onClick={onEdit}>
          Editar
        </button>
        <button className="btn ghost small" onClick={() => setOpen((o) => !o)}>
          {open ? 'Ocultar histórico' : 'Histórico'}
        </button>
        <button
          className="btn ghost small del"
          disabled={busy}
          onClick={() => {
            if (confirm(`Remover o agendado “${s.name}” e o histórico dele?`)) void act(() => api(`/api/schedules/${enc(s.id)}/delete`, { body: {} }));
          }}
        >
          Remover
        </button>
        {err && <span className="error small">{err}</span>}
      </div>

      {open && <RunHistory runs={runs} agents={agents} onOpen={onOpen} />}
    </div>
  );
}

function RunHistory({ runs, agents, onOpen }: { runs: Run[] | null; agents: Agent[]; onOpen: (key: string) => void }) {
  if (!runs) return <div className="muted small">Carregando histórico…</div>;
  if (!runs.length) return <div className="muted small">Nenhuma rodada ainda.</div>;
  return (
    <table className="table runs-table">
      <thead>
        <tr>
          <th>Quando</th>
          <th>Gatilho</th>
          <th>Status</th>
          <th>Custo</th>
          <th>Resumo</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => {
          const m = RUN_META[r.status];
          const agentKnown = !!r.triggerAgentKey && agents.some((a) => a.key === r.triggerAgentKey);
          return (
            <tr key={r.id}>
              <td className="mono small nowrap">{when(r.startedAt)}</td>
              <td className="small">{agentKnown ? <button className="link" onClick={() => onOpen(r.triggerAgentKey!)}>{r.trigger}</button> : r.trigger}</td>
              <td>
                <span className="pill" style={{ ['--c' as string]: m.color }}>
                  {m.label}
                </span>
              </td>
              <td className="small mono nowrap">{r.costUSD ? usd(r.costUSD) : '—'}</td>
              <td className="small run-cell">
                {r.summary}
                {r.needs?.map((n) => (
                  <div key={n} className="needs-line">
                    ! {n}
                  </div>
                ))}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Board({ entries }: { entries: QuadroEntry[] }) {
  return (
    <aside className="board">
      <div className="board-head">📌 Quadro dos agentes</div>
      <div className="muted small">Resumo de cada rodada, da mais recente para a mais antiga. Nada disso abre janela.</div>
      {!entries.length && <div className="muted small">Os resumos das rodadas aparecem aqui.</div>}
      <div className="board-notes">
        {entries.map((e) => (
          <Note key={e.run.id} e={e} />
        ))}
      </div>
    </aside>
  );
}

function Note({ e }: { e: QuadroEntry }) {
  const { run, schedule } = e;
  const m = RUN_META[run.status];
  return (
    <div className={`note st-${run.status}`}>
      <div className="note-head">
        <span>
          {schedule.emoji} {schedule.name}
        </span>
        <span className="muted small">há {ago(run.startedAt)}</span>
      </div>
      <div className="note-body" title={run.summary}>
        {run.status === 'running' ? 'Rodando…' : run.summary ?? '(sem resumo)'}
      </div>
      {run.needs?.length ? <div className="note-needs">! {run.needs.join(' · ')}</div> : null}
      <div className="note-foot">
        <span className="pill" style={{ ['--c' as string]: m.color }}>
          <span className="pill-icon">{m.icon}</span> {m.label}
        </span>
        {run.costUSD ? <span>{usd(run.costUSD)}</span> : null}
        <span>{run.trigger}</span>
      </div>
    </div>
  );
}

function TriggerRow({ t, agents, onChange, onRemove }: { t: Trigger; agents: Agent[]; onChange: (t: Trigger) => void; onRemove: () => void }) {
  const days = t.type === 'daily' ? (t.weekdays?.length ? t.weekdays : ALL_DAYS) : [];
  const toggleDay = (d: number) => {
    const next = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort((a, b) => a - b);
    if (t.type === 'daily' && next.length) onChange({ ...t, weekdays: next.length === 7 ? undefined : next });
  };
  return (
    <div className="trigger-row">
      <b className="small trigger-kind">{TRIGGER_LABEL[t.type]}</b>
      {t.type === 'daily' && (
        <>
          <input type="time" value={t.at} onChange={(e) => onChange({ ...t, at: e.target.value })} />
          <div className="chips">
            {WEEKDAY_SHORT.map((label, d) => (
              <button key={d} type="button" className={`chip ${days.includes(d) ? 'on' : ''}`} onClick={() => toggleDay(d)}>
                {label}
              </button>
            ))}
          </div>
        </>
      )}
      {t.type === 'interval' && (
        <>
          <span className="small muted">a cada</span>
          <input type="number" min={5} max={10080} value={t.minutes} onChange={(e) => onChange({ type: 'interval', minutes: Number(e.target.value) })} />
          <span className="small muted">min</span>
        </>
      )}
      {t.type === 'files' && (
        <>
          <input className="mono glob-in" value={t.glob} placeholder="src/**" onChange={(e) => onChange({ ...t, glob: e.target.value })} />
          <span className="small muted">espera</span>
          <input type="number" min={5} max={600} value={t.debounceSec} onChange={(e) => onChange({ ...t, debounceSec: Number(e.target.value) })} />
          <span className="small muted">s sem novas mudanças</span>
        </>
      )}
      {t.type === 'agent-stopped' && (
        <select
          value={t.agentKey ? `key:${t.agentKey}` : t.cwdMatch === false ? 'any' : 'cwd'}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'cwd') onChange({ type: 'agent-stopped' });
            else if (v === 'any') onChange({ type: 'agent-stopped', cwdMatch: false });
            else onChange({ type: 'agent-stopped', agentKey: v.slice(4) });
          }}
        >
          <option value="cwd">um agente desta pasta</option>
          <option value="any">qualquer agente</option>
          {agents.map((a) => (
            <option key={a.key} value={`key:${a.key}`}>
              {a.name} ({a.state})
            </option>
          ))}
          {t.agentKey && !agents.some((a) => a.key === t.agentKey) && <option value={`key:${t.agentKey}`}>{t.agentKey} (fora do painel)</option>}
        </select>
      )}
      {t.type === 'manual' && <span className="small muted">só pelo botão</span>}
      <button type="button" className="btn ghost small" onClick={onRemove} title="Remover gatilho">
        ✕
      </button>
    </div>
  );
}

function TriggersEditor({ triggers, agents, onChange }: { triggers: Trigger[]; agents: Agent[]; onChange: (t: Trigger[]) => void }) {
  const setAt = (i: number, t: Trigger) => onChange(triggers.map((x, j) => (j === i ? t : x)));
  const removeAt = (i: number) => onChange(triggers.filter((_, j) => j !== i));
  const add = (t: Trigger) => onChange([...triggers, t]);
  return (
    <div className="sched-triggers">
      {triggers.map((t, i) => (
        <TriggerRow key={i} t={t} agents={agents} onChange={(x) => setAt(i, x)} onRemove={() => removeAt(i)} />
      ))}
      <div className="chips">
        <button type="button" className="chip" onClick={() => add({ type: 'daily', at: '18:00' })}>
          ＋ Horário
        </button>
        <button type="button" className="chip" onClick={() => add({ type: 'interval', minutes: 15 })}>
          ＋ Intervalo
        </button>
        <button type="button" className="chip" onClick={() => add({ type: 'files', glob: 'src/**', debounceSec: 20 })}>
          ＋ Arquivos mudando
        </button>
        <button type="button" className="chip" onClick={() => add({ type: 'agent-stopped' })}>
          ＋ Agente parar
        </button>
      </div>
      <div className="muted small">“Rodar agora” está sempre disponível, mesmo sem gatilhos.</div>
    </div>
  );
}

function ScheduleForm({ initial, editingId, recipes, onDone, onCancel }: { initial: ScheduleInput; editingId?: string; recipes: Recipe[]; onDone: () => void; onCancel: () => void }) {
  const cwds = useCwds();
  const models = useModels();
  const { agents } = useLive();
  const [f, setF] = useState<ScheduleInput>(initial);
  const [allowed, setAllowed] = useState(initial.scope.allowedTools.join('\n'));
  const [dirs, setDirs] = useState(initial.scope.addDirs.join('\n'));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const recipe = recipes.find((r) => r.id === f.recipeId);

  useEffect(() => {
    if (!f.cwd && cwds.length) setF((x) => ({ ...x, cwd: cwds[0] }));
  }, [cwds]);

  const set = <K extends keyof ScheduleInput>(k: K, v: ScheduleInput[K]) => setF((x) => ({ ...x, [k]: v }));
  const setScope = (patch: Partial<ScheduleInput['scope']>) => setF((x) => ({ ...x, scope: { ...x.scope, ...patch } }));
  const setLimits = (patch: Partial<ScheduleInput['limits']>) => setF((x) => ({ ...x, limits: { ...x.limits, ...patch } }));

  const save = async () => {
    setBusy(true);
    setErr(null);
    const body: ScheduleInput = { ...f, scope: { ...f.scope, allowedTools: lines(allowed), addDirs: lines(dirs) } };
    try {
      await api(editingId ? `/api/schedules/${enc(editingId)}` : '/api/schedules', { body });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="team new-team sched-form">
      <h2>
        {editingId ? '✏️ Editar agendado' : '⏰ Novo agendado'}
        {recipe ? ` · ${recipe.emoji} ${recipe.name}` : ''}
      </h2>
      <div className="form">
        <div className="row">
          <label style={{ flex: '0 0 72px' }}>
            Ícone
            <input value={f.emoji} maxLength={8} onChange={(e) => set('emoji', e.target.value)} />
          </label>
          <label className="grow">
            Nome
            <input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="ex.: Revisor da API" />
          </label>
        </div>

        <label>
          Pasta de trabalho
          <input list="sched-cwds" value={f.cwd} onChange={(e) => set('cwd', e.target.value)} placeholder="~/Documents/projetos/meu-app" />
          <datalist id="sched-cwds">
            {cwds.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>

        <label>
          Missão (o que o agente faz em cada rodada)
          <textarea rows={5} value={f.mission} onChange={(e) => set('mission', e.target.value)} placeholder="Descreva a tarefa como para um colega que não pode fazer perguntas." />
        </label>

        <div className="sched-block">
          <div className="sched-block-title">Gatilhos</div>
          <TriggersEditor triggers={f.triggers} agents={agents} onChange={(t) => set('triggers', t)} />
        </div>

        <div className="sched-block">
          <div className="sched-block-title">Limites por rodada</div>
          <div className="row wrap">
            <label>
              Custo máx. (US$)
              <input type="number" min={0.01} max={20} step={0.05} value={f.limits.maxBudgetUSD} onChange={(e) => setLimits({ maxBudgetUSD: Number(e.target.value) })} />
            </label>
            <label>
              Tempo máx. (min)
              <input type="number" min={1} max={120} value={f.limits.timeoutMin} onChange={(e) => setLimits({ timeoutMin: Number(e.target.value) })} />
            </label>
            <label>
              Modelo
              <select value={f.model ?? ''} onChange={(e) => set('model', e.target.value || undefined)}>
                {models.some((m) => m.group) ? (
                  <ModelOptions models={models.map((m) => (m.id === '' ? { ...m, label: 'Padrão da Fábrica (Sonnet)' } : m))} extra={f.model ?? ''} />
                ) : (
                  <>
                    <option value="">Padrão da Fábrica (Sonnet)</option>
                    <option value="haiku">Haiku (mais barato)</option>
                    <option value="opus">Opus</option>
                  </>
                )}
              </select>
            </label>
            <label>
              Permissões
              <select value={f.scope.permissionMode ?? 'default'} onChange={(e) => setScope({ permissionMode: e.target.value === 'plan' ? 'plan' : 'default' })}>
                <option value="default">Só o escopo abaixo</option>
                <option value="plan">Modo plano (só planeja)</option>
              </select>
            </label>
          </div>
        </div>

        <div className="sched-block">
          <div className="sched-block-title">Escopo que vale</div>
          <label>
            Ferramentas liberadas (uma por linha)
            <textarea rows={4} className="mono" value={allowed} onChange={(e) => setAllowed(e.target.value)} placeholder={'Read\nGrep\nGlob\nBash(npm test*)'} />
          </label>
          <div className="hint">Tudo fora dessa lista vira “precisa de você”, com a regra exata que faltou. Para comando: Bash(prefixo*), ex.: Bash(git diff*).</div>
          <label>
            Pastas extras que a rodada pode ler (uma por linha)
            <textarea rows={2} className="mono" value={dirs} onChange={(e) => setDirs(e.target.value)} placeholder="~/Library/Logs/meu-app" />
          </label>
          {recipe?.needsAddDirs && <div className="hint">Este vigia lê logs: indique em “Pastas extras” as pastas onde ficam os logs.</div>}
        </div>

        <label className="check sched-enabled">
          <input type="checkbox" checked={f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Gatilhos ativos (“Rodar agora” funciona mesmo pausado)
        </label>

        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>
            Cancelar
          </button>
          <button className="btn primary" disabled={busy} onClick={save}>
            {busy ? 'Salvando…' : editingId ? 'Salvar alterações' : 'Criar agendado'}
          </button>
        </div>
      </div>
    </div>
  );
}
