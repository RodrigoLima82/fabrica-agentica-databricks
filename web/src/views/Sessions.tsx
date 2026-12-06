// Sessões: as conversas do Claude Code guardadas no disco (~/.claude/projects), por projeto, para
// retomar de onde parou depois de encerrar o agente ou fechar o terminal. "Retomar" sobe um agente
// da Fábrica com `claude --resume <sessão>` na pasta da conversa (o mesmo agente, se foi ele que a
// usou); "Copiar comando" dá o comando para retomar no seu próprio terminal.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, onApps, useLive } from '../api.ts';
import { PERMISSION_MODES, ago, shortModel } from '../util.ts';
import { ModelOptions, useModels } from '../models.ts';
import { useDialog } from '../components/useDialog.ts';

export interface SessionRow {
  id: string;
  cwd: string;
  project: string;
  customTitle?: string;
  aiTitle?: string;
  firstPrompt?: string;
  lastPrompt?: string;
  startedAt?: number;
  lastActivityAt: number;
  gitBranch?: string;
  model?: string;
  sizeBytes: number;
  cwdExists: boolean;
  internal: boolean;
  /** Agente que está com a conversa aberta agora. */
  liveAgentKey?: string;
  /** Agente da Fábrica que usou a conversa (retomar reaproveita ele). */
  agentKey?: string;
  agentName?: string;
  /** Volume do UC espelhado na pasta da conversa (Databricks Apps). */
  volume?: string;
  /** A conversa é na sua pasta pessoal (no Apps, a pasta da pessoa no container). */
  isHome?: boolean;
  resumeCommand: string;
}

interface ResumeResult {
  agent: { id: string };
  reused: boolean;
}

// Projetos começam recolhidos (só o cabeçalho, com quantas conversas e a última atividade);
// clicar abre. Numa busca, os projetos com resultado já vêm abertos.
const PER_PROJECT = 8;

export const sessionTitle = (s: SessionRow) => s.customTitle || s.aiTitle || s.firstPrompt || '(sem título)';

function size(b: number): string {
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

/** Diálogo "Retomar com opções": nome, modelo, permissões e uma mensagem para mandar ao voltar. */
function ResumeModal({ s, onClose, onDone }: { s: SessionRow; onClose: () => void; onDone: (key: string) => void }) {
  const models = useModels();
  const reuse = !!s.agentKey;
  const [f, setF] = useState({ name: '', model: '', permissionMode: '', prompt: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => !busy && onClose(), [busy, onClose]);
  useDialog(ref, close);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const submit = async () => {
    setBusy(true);
    setErr('');
    try {
      const body = Object.fromEntries(Object.entries(f).filter(([, v]) => v.trim()));
      const r = await api<ResumeResult>(`/api/sessions/${s.id}/resume`, { body });
      onDone(r.agent.id);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-bg" onClick={close}>
      <div ref={ref} className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Retomar conversa">
        <h2>▶ Retomar conversa</h2>
        <div className="hint">
          {sessionTitle(s)} · <span className="mono">{s.cwd}</span>
        </div>
        <div className="form" style={{ marginTop: 12 }}>
          <label>
            Nome do agente
            <input
              value={f.name}
              onChange={set('name')}
              placeholder={reuse ? `${s.agentName} (o mesmo agente)` : (s.customTitle || s.project).slice(0, 40)}
            />
          </label>
          {reuse && f.name.trim() && <div className="hint">Com outro nome, a conversa abre num agente novo (o {s.agentName} fica como está).</div>}
          <div className="row">
            <label>
              Modelo
              <select value={f.model} onChange={set('model')}>
                <ModelOptions models={models} extra={f.model} />
              </select>
            </label>
            <label>
              Permissões
              <select value={f.permissionMode} onChange={set('permissionMode')}>
                <option value="">{reuse ? 'As do agente' : 'Padrão da sua configuração'}</option>
                {PERMISSION_MODES.filter((m) => m.id !== 'default').map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {s.model && <div className="hint">Na última vez esta conversa usou {shortModel(s.model)}.</div>}
          <label>
            Mensagem ao voltar
            <textarea rows={3} value={f.prompt} onChange={set('prompt')} placeholder="ex.: continue de onde parou (opcional)" />
          </label>
          {err && <div className="error">{err}</div>}
        </div>
        <div className="modal-actions">
          <button className="btn ghost" onClick={close}>
            Cancelar
          </button>
          <button className="btn primary" autoFocus disabled={busy} onClick={() => void submit()}>
            {busy ? 'Retomando…' : '▶ Retomar'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SessionsView({ onOpen }: { onOpen: (key: string, tab?: 'term' | 'feed') => void }) {
  const { agents } = useLive();
  const [list, setList] = useState<SessionRow[] | null>(null);
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const toggle = (set: typeof setExpanded, cwd: string) =>
    set((e) => {
      const n = new Set(e);
      if (n.has(cwd)) n.delete(cwd);
      else n.add(cwd);
      return n;
    });
  const [options, setOptions] = useState<SessionRow | null>(null);

  const load = useCallback(() => {
    const qs = new URLSearchParams({ limit: '500' });
    if (q.trim()) qs.set('q', q.trim());
    if (all) qs.set('all', '1');
    return api<SessionRow[]>(`/api/sessions?${qs}`)
      .then((l) => {
        setList(l);
        setErr('');
      })
      .catch((e: Error) => setErr(e.message));
  }, [q, all]);

  // Busca com uma pausa curta enquanto digita; recarrega quando um agente muda de estado
  // (quem está aberto agora) e a cada 30 s (conversas novas).
  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, q]);
  const liveSig = agents.map((a) => `${a.sessionId}:${a.state === 'ended'}`).join(',');
  useEffect(() => {
    const t = setTimeout(() => void load(), 800);
    return () => clearTimeout(t);
  }, [liveSig]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const groups = useMemo(() => {
    const by = new Map<string, SessionRow[]>();
    for (const s of list ?? []) {
      const g = by.get(s.cwd);
      if (g) g.push(s);
      else by.set(s.cwd, [s]);
    }
    return [...by.entries()].map(([cwd, items]) => ({
      cwd,
      project: items[0].isHome ? 'sua pasta' : items[0].project,
      icon: items[0].isHome ? '🏠' : items[0].volume ? '📦' : '📁',
      // Pasta espelhada do Volume: mostra o caminho do Volume, não o espelho local do container.
      path: items[0].volume ?? (items[0].isHome && onApps() ? '~' : cwd),
      items,
    }));
  }, [list]);

  const resume = async (s: SessionRow) => {
    setBusy(s.id);
    setErr('');
    setMsg('');
    try {
      const r = await api<ResumeResult>(`/api/sessions/${s.id}/resume`, { body: {} });
      onOpen(r.agent.id, 'term');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copy = async (s: SessionRow) => {
    try {
      await navigator.clipboard.writeText(s.resumeCommand);
      setMsg(`Comando copiado: cole no seu terminal para retomar “${sessionTitle(s)}”.`);
    } catch {
      window.prompt('Copie o comando:', s.resumeCommand);
    }
  };

  return (
    <section className="view sessions">
      <div className="toolbar">
        <input
          className="sessions-search"
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Buscar por título, pedido, pasta ou id…"
          aria-label="Buscar sessões"
        />
        <div className="chips">
          {!q && groups.length > 1 && (
            <button className="btn small" onClick={() => setExpanded(expanded.size ? new Set() : new Set(groups.map((g) => g.cwd)))}>
              {expanded.size ? '▸ Recolher tudo' : '▾ Abrir tudo'}
            </button>
          )}
          <label className="check small">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> mostrar as internas da Fábrica
          </label>
          <button className="btn small" onClick={() => void load()} title="Ler de novo as conversas do disco">
            ⟳ Atualizar
          </button>
        </div>
      </div>
      <p className="muted small sessions-intro">
        {onApps()
          ? 'Suas conversas do Claude Code nesta Fábrica (guardadas no Volume, sobrevivem a reinícios do app), das mais recentes para as mais antigas. '
          : 'Conversas do Claude Code guardadas neste Mac, das mais recentes para as mais antigas. '}
        <b>Retomar</b> abre a conversa num agente da Fábrica, na pasta dela, de onde parou.
      </p>
      {msg && <div className="muted small">{msg}</div>}
      {err && <div className="error">{err}</div>}
      {!list && !err && <div className="empty">Lendo as conversas…</div>}
      {list && !list.length && <div className="empty big">{q ? 'Nenhuma conversa com esse texto.' : 'Nenhuma conversa do Claude Code ainda.'}</div>}

      {groups.map((g) => {
        const open = expanded.has(g.cwd) || !!q;
        const shown = showAll.has(g.cwd) || q ? g.items : g.items.slice(0, PER_PROJECT);
        const liveN = g.items.filter((s) => s.liveAgentKey).length;
        return (
          <section key={g.cwd} className={`sess-group ${open ? 'open' : ''}`}>
            <button className="sess-project" aria-expanded={open} onClick={() => toggle(setExpanded, g.cwd)} title={g.cwd}>
              <span className="sess-caret">{open ? '▾' : '▸'}</span>
              <span className="sess-project-name">
                {g.icon} {g.project}
              </span>
              <span className="muted small mono sess-path">{g.path}</span>
              <span className="sess-project-info muted small">
                {liveN > 0 && <span className="sess-live">● {liveN} aberta{liveN > 1 ? 's' : ''}</span>}
                <span>
                  {g.items.length} conversa{g.items.length > 1 ? 's' : ''}
                </span>
                <span>última há {ago(g.items[0].lastActivityAt)}</span>
              </span>
            </button>
            {open && (
              <ul className="sess-list">
                {shown.map((s) => {
                  const isLive = !!s.liveAgentKey;
                  return (
                    <li key={s.id} className={`sess ${isLive ? 'live' : ''}`}>
                      <div className="sess-main">
                        <div className="sess-title">
                          {sessionTitle(s)}
                          {isLive && <span className="chip static sess-live">● aberta{s.agentName ? ` · ${s.agentName}` : ''}</span>}
                          {!isLive && s.agentName && s.agentName !== sessionTitle(s) && <span className="chip static">🤖 {s.agentName}</span>}
                        </div>
                        {s.lastPrompt && s.lastPrompt !== sessionTitle(s) && <div className="sess-last muted small">Último pedido: {s.lastPrompt}</div>}
                        <div className="sess-meta muted small">
                          <span title={new Date(s.lastActivityAt).toLocaleString('pt-BR')}>há {ago(s.lastActivityAt)}</span>
                          {s.volume && <span title={s.volume}>📦 Volume</span>}
                          {s.gitBranch && <span>⎇ {s.gitBranch}</span>}
                          {s.model && <span>{shortModel(s.model)}</span>}
                          <span>{size(s.sizeBytes)}</span>
                          <span className="mono" title="id da sessão">{s.id.slice(0, 8)}</span>
                          {!s.cwdExists && !s.volume && <span className="error">a pasta não existe mais</span>}
                        </div>
                      </div>
                      <div className="sess-actions">
                        {isLive ? (
                          <button className="btn" onClick={() => onOpen(s.liveAgentKey!)}>
                            Abrir
                          </button>
                        ) : (
                          <>
                            <button
                              className="btn primary"
                              disabled={!!busy || (!s.cwdExists && !s.volume)}
                              onClick={() => void resume(s)}
                              title={s.agentName ? `Sobe o ${s.agentName} de novo nesta conversa` : 'Abre esta conversa num agente da Fábrica'}
                            >
                              {busy === s.id ? 'Retomando…' : '▶ Retomar'}
                            </button>
                            <button className="btn ghost small" disabled={!!busy || (!s.cwdExists && !s.volume)} onClick={() => setOptions(s)} title="Retomar com outro nome, modelo, permissões ou uma mensagem">
                              ⋯
                            </button>
                          </>
                        )}
                        {!onApps() && (
                          <button className="btn ghost small" onClick={() => void copy(s)} title={s.resumeCommand}>
                            ⧉ Comando
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {open && !q && g.items.length > PER_PROJECT && (
              <button className="btn ghost small" onClick={() => toggle(setShowAll, g.cwd)}>
                {showAll.has(g.cwd) ? 'mostrar menos' : `mais ${g.items.length - PER_PROJECT} conversa${g.items.length - PER_PROJECT > 1 ? 's' : ''} deste projeto`}
              </button>
            )}
          </section>
        );
      })}

      {options && (
        <ResumeModal
          s={options}
          onClose={() => setOptions(null)}
          onDone={(key) => {
            setOptions(null);
            onOpen(key, 'term');
          }}
        />
      )}
    </section>
  );
}
