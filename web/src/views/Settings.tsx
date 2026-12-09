// ⚙️ Configurações (Databricks Apps): ajustes que valem para o app inteiro, as skills oficiais da
// Databricks (com o botão que dispara o Job de atualização) e os dados da instalação, só leitura.
// Só administradores (FABRICA_ADMINS) salvam; os demais veem os valores.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { useModels } from '../models.ts';

interface Campo {
  env: string;
  grupo: string;
  rotulo: string;
  tipo: 'modelo' | 'opcao' | 'bool' | 'lista' | 'url' | 'fuso' | 'texto' | 'uc_tabela';
  opcoes?: [string, string][];
  ajuda?: string;
  valor: string;
  padrao: string;
  alterado: boolean;
}

interface SquadStatus {
  id: string;
  name: string;
  members: string[];
  action: 'warn' | 'pause';
  dailyCapUSD: number | null;
  effectiveDailyCapUSD: number | null;
  bonusDayUSD: number;
  spentTodayUSD: number;
  monthlyCapUSD: number | null;
  effectiveMonthlyCapUSD: number | null;
  bonusMonthUSD: number;
  spentMonthUSD: number;
  limitHit: boolean;
  paused: boolean;
  reason: string | null;
  byUser: { email: string; todayUSD: number; monthUSD: number }[];
}

interface Skills {
  instalada: { tag: string | null; fonte: string | null } | null;
  volume: { tag?: string; commit?: string; em?: string; repo?: string } | null;
  job: string | null;
  ultima: { runId: number; inicio: number; estado?: string; resultado?: string | null; url?: string; erro?: string; fim?: number | null } | null;
  atualizando: boolean;
}

interface Config {
  admin: boolean;
  versao: number;
  alteradoPor: string | null;
  alteradoEm: string | null;
  campos: Campo[];
  instalacao: Record<string, string | string[] | null>;
  skills: Skills;
}

const GRUPOS = ['Modelos', 'Permissões', 'MCPs', 'Skills', 'Orçamento', 'Observabilidade', 'Geral'];
const ROTULO_INSTALACAO: Record<string, string> = {
  app: 'App',
  workspace: 'Workspace',
  lakebase: 'Lakebase (estado)',
  volume: 'Volume (arquivos e skills)',
  warehouse: 'Warehouse do MCP de SQL',
  skillsJob: 'Job das skills',
  administradores: 'Administradores',
};

export function SettingsView() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [salvando, setSalvando] = useState(false);
  const models = useModels();

  const carregar = () =>
    api<Config>('/api/config')
      .then((c) => {
        setCfg(c);
        setForm(Object.fromEntries(c.campos.map((x) => [x.env, x.valor])));
      })
      .catch((e: Error) => setErr(e.message));
  useEffect(() => void carregar(), []);

  // Enquanto o Job das skills roda, acompanha o andamento.
  useEffect(() => {
    if (!cfg?.skills.atualizando) return;
    const t = setInterval(() => {
      api<Skills>('/api/config/skills')
        .then((s) => {
          setCfg((c) => (c ? { ...c, skills: s } : c));
          if (!s.atualizando) setMsg(s.ultima?.erro ? `Atualização das skills falhou: ${s.ultima.erro}` : 'Skills atualizadas. Agentes novos já usam a versão nova.');
        })
        .catch(() => {});
    }, 5000);
    return () => clearInterval(t);
  }, [cfg?.skills.atualizando]);

  const mudou = useMemo(() => (cfg ? cfg.campos.filter((c) => (form[c.env] ?? '') !== c.valor) : []), [cfg, form]);

  const salvar = async () => {
    setSalvando(true);
    setErr('');
    setMsg('');
    try {
      const r = await api<{ versao: number }>('/api/config', { body: { valores: Object.fromEntries(mudou.map((c) => [c.env, form[c.env] ?? ''])) } });
      setMsg(`Salvo (versão ${r.versao}). As Fábricas aplicam em até 30 s; agentes novos já usam os valores novos.`);
      await carregar();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSalvando(false);
    }
  };

  const atualizarSkills = async () => {
    setErr('');
    setMsg('Disparando o Job de atualização das skills…');
    try {
      await api('/api/config/skills/atualizar', { body: {} });
      const s = await api<Skills>('/api/config/skills');
      setCfg((c) => (c ? { ...c, skills: s } : c));
      setMsg('Job disparado: ele baixa a última versão do GitHub e o app reinstala quando terminar.');
    } catch (e) {
      setErr((e as Error).message);
      setMsg('');
    }
  };

  if (!cfg) return <section className="view">{err ? <div className="error">{err}</div> : <div className="muted">Carregando…</div>}</section>;
  const sk = cfg.skills;
  const atrasada = sk.volume?.tag && sk.instalada?.tag && sk.volume.tag !== sk.instalada.tag;

  const campo = (c: Campo) => {
    const v = form[c.env] ?? '';
    const set = (x: string) => setForm((f) => ({ ...f, [c.env]: x }));
    const dis = !cfg.admin;
    let input;
    if (c.tipo === 'bool')
      return (
        <label key={c.env} className="cfg-field cfg-bool">
          <span className="cfg-label">
            <input type="checkbox" checked={v === '1'} disabled={dis} onChange={(e) => set(e.target.checked ? '1' : '0')} />
            {c.rotulo} {c.alterado && <span className="chip static">alterado</span>}
          </span>
          {c.ajuda && <span className="muted small">{c.ajuda}</span>}
        </label>
      );
    if (c.tipo === 'opcao')
      input = (
        <select value={v} disabled={dis} onChange={(e) => set(e.target.value)}>
          <option value="">Padrão do deploy{c.padrao ? ` (${c.padrao})` : ''}</option>
          {c.opcoes?.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
      );
    else if (c.tipo === 'modelo') {
      const known = !v || models.some((m) => m.id === v) || ['opus', 'sonnet', 'haiku'].includes(v);
      input = (
        <select value={v} disabled={dis} onChange={(e) => set(e.target.value)}>
          <option value="">Automático{c.padrao ? ` (deploy: ${c.padrao})` : ''}</option>
          <option value="opus">Apelido: opus</option>
          <option value="sonnet">Apelido: sonnet</option>
          <option value="haiku">Apelido: haiku</option>
          {!known && <option value={v}>{v}</option>}
          {models
            .filter((m) => m.id)
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.label} — {m.id}
              </option>
            ))}
        </select>
      );
    } else input = <input value={v} disabled={dis} placeholder={c.padrao || (c.tipo === 'lista' ? 'catalogo.schema, …' : '')} onChange={(e) => set(e.target.value)} />;
    return (
      <label key={c.env} className="cfg-field">
        <span className="cfg-label">
          {c.rotulo} {c.alterado && <span className="chip static">alterado</span>}
        </span>
        {input}
        {c.ajuda && <span className="muted small">{c.ajuda}</span>}
      </label>
    );
  };

  return (
    <section className="view settings">
      {!cfg.admin && <div className="chip-warn">Somente leitura: só administradores mudam as Configurações.</div>}
      {msg && <div className="muted">{msg}</div>}
      {err && <div className="error">{err}</div>}

      <section className="cfg-card">
        <h3>📚 Skills oficiais da Databricks</h3>
        <div className="cfg-grid">
          <span className="muted">Instalada no app</span>
          <span className="mono">{sk.instalada?.tag ?? '—'} {sk.instalada?.fonte ? `(${sk.instalada.fonte})` : ''}</span>
          <span className="muted">Publicada no Volume</span>
          <span className="mono">
            {sk.volume?.tag ?? '—'} {sk.volume?.em ? `· ${new Date(sk.volume.em).toLocaleString('pt-BR')}` : ''}
          </span>
          <span className="muted">Última atualização</span>
          <span>
            {sk.ultima ? `${sk.ultima.resultado ?? sk.ultima.estado ?? '—'} · ${new Date(sk.ultima.inicio).toLocaleString('pt-BR')}` : 'nunca rodou'}{' '}
            {sk.ultima?.url && (
              <a href={sk.ultima.url} target="_blank" rel="noreferrer">
                ver execução
              </a>
            )}
          </span>
        </div>
        {atrasada && <div className="muted small">O Volume tem uma versão mais nova: o app instala sozinho em até 1 h, ou agora com o botão.</div>}
        <p className="muted small">
          Fonte: {sk.volume?.repo ?? 'github.com/databricks/databricks-agent-skills'}. O botão dispara o Job da Databricks que baixa a última versão e, quando ele termina, o app reinstala
          (agentes novos já usam).
        </p>
        <button className="btn primary" disabled={!cfg.admin || !sk.job || sk.atualizando} onClick={() => void atualizarSkills()}>
          {sk.atualizando ? '⏳ Atualizando…' : '⟳ Atualizar agora'}
        </button>
      </section>

      <SquadBudgetsCard admin={cfg.admin} />

      <section className="cfg-card">
        <h3>🏗️ Instalação (definida no setup)</h3>
        <div className="cfg-grid">
          {Object.entries(cfg.instalacao).map(([k, v]) => (
            <span key={k} style={{ display: 'contents' }}>
              <span className="muted">{ROTULO_INSTALACAO[k] ?? k}</span>
              <span className="mono">{Array.isArray(v) ? v.join(', ') || '—' : (v ?? '—')}</span>
            </span>
          ))}
        </div>
        <p className="muted small">Para mudar estes itens, edite o ambiente (ambientes/&lt;cliente&gt;.json ou os campos do notebook) e rode o setup de novo.</p>
      </section>

      {GRUPOS.map((g) => {
        const cs = cfg.campos.filter((c) => c.grupo === g);
        if (!cs.length) return null;
        return (
          <section key={g} className={`cfg-card${g === 'Modelos' ? ' cfg-wide' : ''}`}>
            <h3>{g}</h3>
            <div className="cfg-fields">{cs.map(campo)}</div>
          </section>
        );
      })}

      {cfg.admin && (
        <div className="cfg-actions">
          <button className="btn primary" disabled={!mudou.length || salvando} onClick={() => void salvar()}>
            {salvando ? 'Salvando…' : mudou.length ? `Salvar ${mudou.length} alteraç${mudou.length > 1 ? 'ões' : 'ão'}` : 'Nada a salvar'}
          </button>
          <button className="btn" disabled={!mudou.length || salvando} onClick={() => setForm(Object.fromEntries(cfg.campos.map((x) => [x.env, x.valor])))}>
            Descartar
          </button>
          {cfg.alteradoEm && (
            <span className="muted small">
              Última alteração: {cfg.alteradoPor} · {new Date(cfg.alteradoEm).toLocaleString('pt-BR')}
            </span>
          )}
        </div>
      )}

    </section>
  );
}

const fmtUsd = (v: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD' }).format(v);

function SquadBudgetsCard({ admin }: { admin: boolean }) {
  const [squads, setSquads] = useState<SquadStatus[]>([]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ id: '', name: '', members: '', dailyCapUSD: '50', monthlyCapUSD: '', action: 'pause' as 'warn' | 'pause' });
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  const load = () =>
    api<{ squads: SquadStatus[] }>('/api/squads')
      .then((r) => setSquads(r.squads ?? []))
      .catch(() => {});

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, []);

  const save = async () => {
    setErr('');
    setMsg('');
    try {
      await api('/api/squads', {
        body: {
          id: draft.id || undefined,
          name: draft.name,
          members: draft.members,
          dailyCapUSD: draft.dailyCapUSD.trim() ? Number(draft.dailyCapUSD.replace(',', '.')) : null,
          monthlyCapUSD: draft.monthlyCapUSD.trim() ? Number(draft.monthlyCapUSD.replace(',', '.')) : null,
          action: draft.action,
        },
      });
      setEditing(false);
      setMsg('Squad salva.');
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const resume = async (id: string, addUSD: number, period: 'day' | 'month') => {
    setErr('');
    try {
      await api(`/api/squads/${encodeURIComponent(id)}/resume`, { body: { addUSD, period } });
      setMsg(`+${fmtUsd(addUSD)} liberados e agentes da squad retomados.`);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const remove = async (id: string, name: string) => {
    if (!confirm(`Remover o orçamento da squad "${name}"?`)) return;
    setErr('');
    try {
      await api(`/api/squads/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <section className="cfg-card cfg-wide">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h3>💰 Orçamento por Squad</h3>
        {admin && (
          <button
            className="btn small"
            onClick={() => {
              setDraft({ id: '', name: '', members: '', dailyCapUSD: '50', monthlyCapUSD: '', action: 'pause' });
              setEditing((v) => !v);
            }}
          >
            {editing ? 'Cancelar' : '＋ Nova squad'}
          </button>
        )}
      </div>
      <p className="muted small">
        Consolida o gasto dos usuários da squad no Lakebase. Quando a ação é “Pausar agentes”, todos os agentes da squad param automaticamente ao atingir 100% mantendo o contexto para retomar.
      </p>
      {msg && <div className="small muted">{msg}</div>}
      {err && <div className="error small">{err}</div>}

      {editing && admin && (
        <div className="cfg-fields" style={{ marginBottom: '12px', padding: '10px', border: '1px solid var(--line)', borderRadius: '8px' }}>
          <label className="cfg-field">
            <span className="cfg-label">Nome da squad</span>
            <input value={draft.name} placeholder="ex.: Squad Dados" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          <label className="cfg-field">
            <span className="cfg-label">Membros (e-mails, *@dominio.com ou *)</span>
            <input value={draft.members} placeholder="ana@empresa.com, *@dados.empresa.com" onChange={(e) => setDraft({ ...draft, members: e.target.value })} />
          </label>
          <label className="cfg-field">
            <span className="cfg-label">Teto diário (US$)</span>
            <input type="number" min={0.5} step={1} value={draft.dailyCapUSD} placeholder="opcional" onChange={(e) => setDraft({ ...draft, dailyCapUSD: e.target.value })} />
          </label>
          <label className="cfg-field">
            <span className="cfg-label">Teto mensal (US$)</span>
            <input type="number" min={0.5} step={5} value={draft.monthlyCapUSD} placeholder="opcional" onChange={(e) => setDraft({ ...draft, monthlyCapUSD: e.target.value })} />
          </label>
          <label className="cfg-field">
            <span className="cfg-label">Ao atingir 100%</span>
            <select value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value as 'warn' | 'pause' })}>
              <option value="pause">Pausar agentes da squad</option>
              <option value="warn">Apenas avisar</option>
            </select>
          </label>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <button className="btn small primary" onClick={() => void save()}>
              Salvar squad
            </button>
          </div>
        </div>
      )}

      {squads.length === 0 ? (
        <div className="muted small">Nenhuma squad configurada ainda.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {squads.map((s) => (
            <div key={s.id} style={{ padding: '10px', border: '1px solid var(--line)', borderRadius: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <b>{s.name}</b> <span className="mono small muted">({s.members.join(', ')})</span>
                </div>
                <span className={s.paused ? 'chip-warn' : 'chip static'}>
                  {s.paused ? '⏸ Pausada' : s.limitHit ? '⚠️ Teto atingido' : s.action === 'pause' ? '● Ativa (auto-pausa)' : '● Ativa (aviso)'}
                </span>
              </div>
              <div className="small mono">
                {s.effectiveDailyCapUSD !== null && (
                  <span>
                    Hoje: <b>{fmtUsd(s.spentTodayUSD)}</b> / {fmtUsd(s.effectiveDailyCapUSD)}
                    {s.bonusDayUSD > 0 ? ` (+${fmtUsd(s.bonusDayUSD)})` : ''}{' '}
                  </span>
                )}
                {s.effectiveMonthlyCapUSD !== null && (
                  <span>
                    · Mês: <b>{fmtUsd(s.spentMonthUSD)}</b> / {fmtUsd(s.effectiveMonthlyCapUSD)}
                    {s.bonusMonthUSD > 0 ? ` (+${fmtUsd(s.bonusMonthUSD)})` : ''}
                  </span>
                )}
              </div>
              {s.byUser.length > 0 && (
                <div className="small muted">
                  Por pessoa: {s.byUser.map((u) => `${u.email}: ${fmtUsd(u.todayUSD)} hoje`).join(' · ')}
                </div>
              )}
              {admin && (
                <div className="row wrap" style={{ gap: '6px' }}>
                  {(s.paused || s.limitHit) && (
                    <button className="btn small primary" onClick={() => void resume(s.id, 10, s.effectiveDailyCapUSD !== null ? 'day' : 'month')}>
                      ▶ Liberar +US$ 10 e retomar
                    </button>
                  )}
                  <button
                    className="btn small ghost"
                    onClick={() => {
                      setDraft({
                        id: s.id,
                        name: s.name,
                        members: s.members.join(', '),
                        dailyCapUSD: s.dailyCapUSD !== null ? String(s.dailyCapUSD) : '',
                        monthlyCapUSD: s.monthlyCapUSD !== null ? String(s.monthlyCapUSD) : '',
                        action: s.action,
                      });
                      setEditing(true);
                    }}
                  >
                    Editar
                  </button>
                  <button className="btn small ghost" onClick={() => void remove(s.id, s.name)}>
                    Remover
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
