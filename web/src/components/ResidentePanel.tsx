import { Fragment, useEffect, useState } from 'react';
import { api, useLive } from '../api.ts';
import { ago, KIND_ICON } from '../util.ts';
import type { AgentEvent, Alert } from '../../../shared/types.ts';
import './residente.css';

// Espelho dos tipos de server/residente.ts (o web não importa o servidor).
interface ResolvedAlert extends Alert {
  firstSeenAt: number;
  resolvedAt: number;
  ignored: boolean;
}
interface Summary {
  summary: string;
  nextSteps: string[];
  at: number;
  since: number;
  costUSD?: number;
}
interface NotableGroup {
  agentKey: string;
  agentName: string;
  lastTs: number;
  counts: { prompts: number; says: number; asks: number; msgs: number; teams: number; alerts: number };
  items: AgentEvent[];
}
interface ResidenteSpend {
  today: number;
  cap: number;
  baseCap: number;
  bonusToday: number;
  action: 'warn' | 'pause';
  paused: boolean;
  pauseReason?: string;
  pauseSource?: 'daily' | 'squad';
  since: number;
}
interface ResidenteEfficiency {
  tasksDoneToday: number;
  totalTaskCostToday: number;
  avgCostPerTaskUSD: number | null;
}
interface ResidenteState {
  now: number;
  lastSeen: number | null;
  since: number;
  counts: { prompts: number; tasksDone: number; alerts: number; costUSD: number };
  notable: NotableGroup[];
  summary: Summary | null;
  openAlerts: Alert[];
  ignoredAlerts: Alert[];
  resolvedAlerts: ResolvedAlert[];
  journal: AgentEvent[];
  spend: ResidenteSpend;
  efficiency?: ResidenteEfficiency;
  summarizing: boolean;
}

type Tab = 'hoje' | 'avisos' | 'diario';
type Sub = 'abertos' | 'resolvidos';
type OpenFn = (key: string, tab?: 'term' | 'feed' | 'screen') => void;

const SEV = {
  high: { icon: '!', label: 'Urgente', color: '#dc3c3d' },
  medium: { icon: '▲', label: 'Atenção', color: '#f18a59' },
  low: { icon: 'i', label: 'Info', color: '#fbb315' },
} as const;

const money = (v: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD' }).format(v);
const hm = (ts: number) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function dayLabel(ts: number, now: number): string {
  const d = new Date(ts);
  if (d.toDateString() === new Date(now).toDateString()) return 'Hoje';
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return 'Ontem';
  return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
}

/** Painel "Residente": o que aconteceu enquanto você estava fora. Abas: Hoje, Avisos e Diário. */
export function ResidentePanel({ onClose, onOpen, onCallMestre }: { onClose: () => void; onOpen: OpenFn; onCallMestre: (prefill?: string) => void }) {
  const { agents, alerts } = useLive();
  const [tab, setTab] = useState<Tab>('hoje');
  const [st, setSt] = useState<ResidenteState | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = async () => {
    try {
      setSt(await api<ResidenteState>('/api/residente/state'));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  // Abrir e fechar marcam a visita: a janela "desde a última visita" anda ao fechar.
  useEffect(() => {
    void api('/api/residente/seen', { body: { phase: 'open' } }).catch(() => {});
    return () => {
      void api('/api/residente/seen', { body: { phase: 'close' } }).catch(() => {});
    };
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, []);

  // Avisos mudaram ao vivo: atualiza na hora, sem esperar o próximo ciclo.
  useEffect(() => {
    void load();
  }, [alerts]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Ver um agente ou chamar o Mestre fecha o Residente, para os painéis não empilharem.
  const goOpen: OpenFn = (key, t) => {
    onClose();
    onOpen(key, t);
  };
  const goMestre = (prefill?: string) => {
    onClose();
    onCallMestre(prefill);
  };

  const knownKeys = new Set(agents.map((a) => a.key));
  const openCount = st?.openAlerts.length ?? 0;
  const urgent = st?.openAlerts.filter((a) => a.severity === 'high').length ?? 0;
  const sub = st?.lastSeen ? `desde a última visita, há ${ago(st.lastSeen, st.now)}` : 'últimas 24 h (primeira vez)';
  const tabs: { id: Tab; label: string; badge?: number; urgent?: boolean }[] = [
    { id: 'hoje', label: 'Hoje' },
    { id: 'avisos', label: 'Avisos', badge: openCount, urgent: urgent > 0 },
    { id: 'diario', label: 'Diário' },
  ];

  return (
    <div className="res-panel" role="dialog" aria-label="Residente">
      <div className="res-head">
        <span className="res-logo" aria-hidden>
          🌙
        </span>
        <div className="res-titles">
          <b>Residente</b>
          <span className="muted small">{sub}</span>
        </div>
        <button className="btn ghost small" onClick={onClose} aria-label="Fechar">
          ✕
        </button>
      </div>
      <div className="res-tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`res-tab ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)}>
            {t.label}
            {!!t.badge && <span className={`res-badge ${t.urgent ? 'urgent' : ''}`}>{t.badge}</span>}
          </button>
        ))}
      </div>
      <div className="res-body">
        {err && <div className="error small res-err">{err}</div>}
        {!st ? (
          <div className="empty">Carregando…</div>
        ) : tab === 'hoje' ? (
          <HojeTab st={st} knownKeys={knownKeys} goOpen={goOpen} goMestre={goMestre} reload={load} />
        ) : tab === 'avisos' ? (
          <AvisosTab st={st} knownKeys={knownKeys} goOpen={goOpen} goMestre={goMestre} reload={load} />
        ) : (
          <DiarioTab st={st} knownKeys={knownKeys} goOpen={goOpen} />
        )}
      </div>
    </div>
  );
}

// ---------------- Hoje ----------------

function HojeTab({ st, knownKeys, goOpen, goMestre, reload }: { st: ResidenteState; knownKeys: Set<string>; goOpen: OpenFn; goMestre: (p?: string) => void; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const working = busy || st.summarizing;
  const c = st.counts;

  const summarize = async () => {
    setBusy(true);
    setErr(null);
    setInfo(null);
    try {
      const r = await api<{ summary: Summary | null }>('/api/residente/summarize', { body: {} });
      if (!r.summary) setInfo('Nada de novo desde a última visita para resumir.');
      await reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="res-counts">
        <Stat icon="🧑" label="pedidos" value={String(c.prompts)} />
        <Stat icon="🧩" label="tarefas concluídas" value={String(c.tasksDone)} />
        <Stat icon="🔔" label="avisos" value={String(c.alerts)} warn={c.alerts > 0} />
        <Stat icon="💵" label="gasto na janela" value={money(c.costUSD)} />
      </div>

      <SpendCard spend={st.spend} efficiency={st.efficiency} reload={reload} />

      <section className="res-card">
        <div className="res-card-head">
          <b>Resumo</b>
          <button className="btn small primary" disabled={working} onClick={() => void summarize()}>
            {working ? 'Resumindo…' : '✨ Resumir com IA'}
          </button>
        </div>
        {st.summary ? (
          <>
            <p className="res-summary">{st.summary.summary}</p>
            {st.summary.nextSteps.length > 0 && (
              <>
                <div className="res-sub">Próximos passos</div>
                <ol className="res-steps">
                  {st.summary.nextSteps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
              </>
            )}
            <div className="small muted">
              Gerado às {hm(st.summary.at)}, cobrindo desde {hm(st.summary.since)}
              {st.summary.costUSD !== undefined ? ` · ${money(st.summary.costUSD)}` : ''}
            </div>
          </>
        ) : (
          <p className="muted small">Um resumo do que aconteceu desde a última visita, com até 3 próximos passos. Usa o Sonnet, com limite de US$ 0,30 por resumo.</p>
        )}
        {info && <div className="small muted">{info}</div>}
        {err && <div className="error small">{err}</div>}
      </section>

      <section className="res-section">
        <div className="res-section-title">O que mexeu, por agente</div>
        {st.notable.length === 0 && <div className="empty">Nada de novo desde a última visita.</div>}
        {st.notable.map((g) => (
          <AgentNotable key={g.agentKey} g={g} known={knownKeys.has(g.agentKey)} goOpen={goOpen} />
        ))}
      </section>

      <div className="res-foot">
        <button className="btn small" onClick={() => goMestre()}>
          💬 Conversar com o Mestre
        </button>
      </div>
    </>
  );
}

function Stat({ icon, label, value, warn }: { icon: string; label: string; value: string; warn?: boolean }) {
  return (
    <div className={`res-stat ${warn ? 'warn' : ''}`}>
      <span className="res-stat-n">{value}</span>
      <span className="res-stat-l">
        {icon} {label}
      </span>
    </div>
  );
}

function SpendCard({ spend, efficiency, reload }: { spend: ResidenteState['spend']; efficiency?: ResidenteEfficiency; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(spend.baseCap ?? spend.cap));
  const [action, setAction] = useState<'warn' | 'pause'>(spend.action ?? 'warn');
  const [bonus, setBonus] = useState('5');
  const [err, setErr] = useState<string | null>(null);
  const pct = spend.cap > 0 ? spend.today / spend.cap : 0;
  const tone = spend.paused || pct >= 1 ? 'crit' : pct >= 0.8 ? 'warn' : 'ok';

  const save = async () => {
    try {
      await api('/api/residente/settings', { body: { dailyCapUSD: Number(draft.replace(',', '.')), capAction: action } });
      setEditing(false);
      setErr(null);
      await reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const resume = async () => {
    try {
      await api('/api/residente/budget/resume', { body: { addUSD: Number(bonus.replace(',', '.')) } });
      setErr(null);
      await reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <section className={`res-card res-spend ${tone}`}>
      <div className="res-card-head">
        <b>Gasto de hoje</b>
        <span className="res-money">
          {money(spend.today)} <span className="muted">de {money(spend.cap)}</span>
        </span>
        <button
          className="btn ghost small"
          onClick={() => {
            setDraft(String(spend.baseCap ?? spend.cap));
            setAction(spend.action ?? 'warn');
            setEditing(!editing);
          }}
        >
          {editing ? 'cancelar' : 'editar teto'}
        </button>
      </div>
      <div className="res-bar" role="progressbar" aria-label="Gasto de hoje" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(pct * 100))}>
        <span style={{ width: `${Math.min(pct, 1) * 100}%` }} />
      </div>
      <div className="small muted">
        {spend.paused
          ? `⏸ ${spend.pauseReason ?? 'Agentes pausados pelo teto de orçamento.'}`
          : pct >= 1
            ? '⚠️ Teto diário atingido.'
            : pct >= 0.8
              ? '⚠️ Perto do teto.'
              : `${Math.round(pct * 100)}% do teto de hoje`}
        {' · '}
        {spend.action === 'pause' ? 'pausa automática ao atingir 100%' : 'apenas avisa'}
        {spend.bonusToday > 0 ? ` · +${money(spend.bonusToday)} liberados hoje` : ''}
      </div>
      {efficiency && efficiency.avgCostPerTaskUSD !== null && (
        <div className="small muted">
          ⚡ Eficiência hoje: <b>{money(efficiency.avgCostPerTaskUSD)}</b>/tarefa ({efficiency.tasksDoneToday} concluída{efficiency.tasksDoneToday > 1 ? 's' : ''})
        </div>
      )}
      {spend.paused && spend.pauseSource !== 'squad' && (
        <div className="res-cap-edit">
          <label>
            Liberar crédito extra (US$)
            <input type="number" min={0.5} step={0.5} value={bonus} onChange={(e) => setBonus(e.target.value)} />
          </label>
          <button className="btn small primary" onClick={() => void resume()}>
            ▶ Liberar e retomar
          </button>
        </div>
      )}
      {editing && (
        <div className="res-cap-edit wrap">
          <label>
            Teto diário (US$)
            <input type="number" min={0.5} step={0.5} value={draft} onChange={(e) => setDraft(e.target.value)} />
          </label>
          <label>
            Ao atingir 100%
            <select value={action} onChange={(e) => setAction(e.target.value as 'warn' | 'pause')}>
              <option value="warn">Apenas avisar</option>
              <option value="pause">Pausar agentes sozinho</option>
            </select>
          </label>
          <button className="btn small primary" onClick={() => void save()}>
            Salvar
          </button>
        </div>
      )}
      {err && <div className="error small">{err}</div>}
    </section>
  );
}

function AgentNotable({ g, known, goOpen }: { g: NotableGroup; known: boolean; goOpen: OpenFn }) {
  const chips: [string, number, string][] = [
    ['🧑', g.counts.prompts, 'pedidos'],
    ['💬', g.counts.says, 'respostas'],
    ['❓', g.counts.asks, 'perguntas'],
    ['✉️', g.counts.msgs, 'mensagens'],
    ['🧩', g.counts.teams, 'eventos de time'],
    ['🚨', g.counts.alerts, 'avisos'],
  ];
  return (
    <article className="res-agent">
      <header>
        <b className="res-agent-name">{g.agentName}</b>
        <span className="res-chips">
          {chips
            .filter(([, n]) => n > 0)
            .map(([icon, n, label]) => (
              <span key={label} className="res-chip" title={label}>
                {icon} {n}
              </span>
            ))}
        </span>
        {known && (
          <button className="btn ghost small" onClick={() => goOpen(g.agentKey)}>
            Ver
          </button>
        )}
      </header>
      <ul className="res-items">
        {g.items.slice(0, 5).map((e) => (
          <li key={e.uid}>
            <time>{hm(e.ts)}</time>
            <span aria-hidden>{KIND_ICON[e.kind]}</span>
            <span className="res-text">{e.kind === 'prompt' || e.kind === 'say' ? e.detail ?? e.title : e.title}</span>
          </li>
        ))}
      </ul>
    </article>
  );
}

// ---------------- Avisos ----------------

function AvisosTab({ st, knownKeys, goOpen, goMestre, reload }: { st: ResidenteState; knownKeys: Set<string>; goOpen: OpenFn; goMestre: (p?: string) => void; reload: () => Promise<void> }) {
  const [sub, setSub] = useState<Sub>('abertos');
  const [err, setErr] = useState<string | null>(null);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    await reload();
  };
  const dismiss = (id: string) => act(() => api('/api/residente/dismiss', { body: { id } }));
  const restore = (id: string) => act(() => api('/api/residente/dismiss', { body: { id, restore: true } }));

  return (
    <>
      <div className="res-subtabs">
        <button className={sub === 'abertos' ? 'on' : ''} onClick={() => setSub('abertos')}>
          Abertos ({st.openAlerts.length})
        </button>
        <button className={sub === 'resolvidos' ? 'on' : ''} onClick={() => setSub('resolvidos')}>
          Resolvidos ({st.resolvedAlerts.length})
        </button>
      </div>
      {err && <div className="error small">{err}</div>}

      {sub === 'abertos' ? (
        <>
          {st.openAlerts.length === 0 && <div className="empty big">✓ Nenhum aviso aberto. Tudo tranquilo por enquanto.</div>}
          {st.openAlerts.map((a) => (
            <AlertRow key={a.id} a={a} known={knownKeys.has(a.agentKey)} goOpen={goOpen} goMestre={goMestre} onDismiss={() => void dismiss(a.id)} />
          ))}
          {st.ignoredAlerts.length > 0 && (
            <details className="res-ignored">
              <summary>Ignorados ({st.ignoredAlerts.length})</summary>
              {st.ignoredAlerts.map((a) => (
                <AlertRow key={a.id} a={a} ignored known={knownKeys.has(a.agentKey)} goOpen={goOpen} goMestre={goMestre} onRestore={() => void restore(a.id)} />
              ))}
            </details>
          )}
        </>
      ) : st.resolvedAlerts.length === 0 ? (
        <div className="empty">Nenhum aviso resolvido ainda.</div>
      ) : (
        st.resolvedAlerts.map((r) => (
          <div key={`${r.id}:${r.resolvedAt}`} className="res-resolved">
            <span className="res-ico">✓</span>
            <div>
              <div className="res-alert-msg">{r.message}</div>
              <div className="small muted">
                {r.agentName} · resolvido às {hm(r.resolvedAt)} · ficou aberto {ago(r.firstSeenAt, r.resolvedAt)}
                {r.ignored ? ' · ignorado' : ''}
              </div>
            </div>
          </div>
        ))
      )}
    </>
  );
}

function AlertRow({
  a,
  known,
  ignored,
  goOpen,
  goMestre,
  onDismiss,
  onRestore,
}: {
  a: Alert;
  known: boolean;
  ignored?: boolean;
  goOpen: OpenFn;
  goMestre: (p?: string) => void;
  onDismiss?: () => void;
  onRestore?: () => void;
}) {
  const s = SEV[a.severity];
  return (
    <div className={`res-alert ${ignored ? 'is-ignored' : ''}`} style={{ ['--c' as string]: s.color }}>
      <div className="res-alert-top">
        <span className="res-sev">
          {s.icon} {s.label}
        </span>
        <span className="res-alert-agent">{a.agentName}</span>
        <span className="muted small">há {ago(a.since)}</span>
      </div>
      <div className="res-alert-msg">{a.message}</div>
      <div className="res-alert-actions">
        {known && (
          <button className="btn small" onClick={() => goOpen(a.agentKey)}>
            Ver
          </button>
        )}
        {a.kind === 'needs_you' && !ignored && (
          <button className="btn small" onClick={() => goMestre(`Veja o que ${a.agentName} precisa: ${a.message}`)}>
            Pedir ao Mestre
          </button>
        )}
        {onDismiss && (
          <button className="btn ghost small" onClick={onDismiss}>
            Ignorar
          </button>
        )}
        {onRestore && (
          <button className="btn ghost small" onClick={onRestore}>
            Restaurar
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------- Diário ----------------

function DiarioTab({ st, knownKeys, goOpen }: { st: ResidenteState; knownKeys: Set<string>; goOpen: OpenFn }) {
  const [q, setQ] = useState('');
  const term = norm(q.trim());
  const list = st.journal.filter((e) => !term || norm(`${e.title} ${e.detail ?? ''} ${e.agentName ?? ''}`).includes(term));
  const rows = list.map((e, i) => ({ e, head: i === 0 || dayLabel(list[i - 1].ts, st.now) !== dayLabel(e.ts, st.now) ? dayLabel(e.ts, st.now) : null }));

  return (
    <>
      <div className="res-search">
        <input placeholder="Filtrar o diário (texto, agente…)" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted small">
          {list.length} de {st.journal.length}
        </span>
      </div>
      {rows.length === 0 && <div className="empty">{term ? 'Nada com esse texto.' : 'O diário ainda está vazio.'}</div>}
      {rows.map(({ e, head }) => (
        <Fragment key={e.uid}>
          {head && <div className="res-day">{head}</div>}
          <div className="res-journal-row">
            <time>{hm(e.ts)}</time>
            <span aria-hidden>{KIND_ICON[e.kind]}</span>
            <div>
              <div>{e.title}</div>
              {e.detail && <div className="muted small res-text">{e.detail}</div>}
              {e.agentName && <div className="res-who">{e.agentName}</div>}
            </div>
            {knownKeys.has(e.agentKey) ? (
              <button className="btn ghost small" onClick={() => goOpen(e.agentKey)}>
                Ver
              </button>
            ) : (
              <span />
            )}
          </div>
        </Fragment>
      ))}
    </>
  );
}
