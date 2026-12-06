import { useMemo, useState } from 'react';
import type { AgentState } from '../../../shared/types.ts';
import { useLive } from '../api.ts';
import { STATE_META, usd, tok, tokIn, tokOut } from '../util.ts';
import { AgentCard } from '../components/AgentCard.tsx';

export function AgentsView({ onOpen, stateFilter, setStateFilter }: { onOpen: (key: string) => void; stateFilter: AgentState | 'all'; setStateFilter: (s: AgentState | 'all') => void }) {
  const { agents } = useLive();
  const [project, setProject] = useState('');
  const [q, setQ] = useState('');
  const [showEnded, setShowEnded] = useState(false);

  const projects = useMemo(() => [...new Set(agents.map((a) => a.project))].sort(), [agents]);
  // Soma de todas as sessões conhecidas (vivas e encerradas), atualizada ao vivo.
  const totals = useMemo(() => {
    let cost = 0, tin = 0, tout = 0, n = 0;
    for (const a of agents) {
      cost += a.costUSD ?? 0;
      tin += tokIn(a.tokens);
      tout += tokOut(a.tokens);
      if (a.costUSD || a.tokens) n++;
    }
    return { cost, tin, tout, n };
  }, [agents]);
  const list = agents
    .filter((a) => showEnded || a.state !== 'ended' || stateFilter === 'ended')
    .filter((a) => stateFilter === 'all' || a.state === stateFilter)
    .filter((a) => !project || a.project === project)
    .filter((a) => !q || `${a.name} ${a.title ?? ''} ${a.cwd} ${a.lastPrompt ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .sort((x, y) => STATE_META[x.state].order - STATE_META[y.state].order || y.stateSince - x.stateSince);

  return (
    <section className="view">
      <div className="toolbar">
        <div className="chips">
          <button className={`chip ${stateFilter === 'all' ? 'on' : ''}`} onClick={() => setStateFilter('all')}>
            Todos
          </button>
          {(Object.keys(STATE_META) as AgentState[]).map((s) => {
            const n = agents.filter((a) => a.state === s).length;
            return (
              <button key={s} className={`chip ${stateFilter === s ? 'on' : ''}`} onClick={() => setStateFilter(stateFilter === s ? 'all' : s)} style={{ ['--c' as string]: STATE_META[s].color }}>
                <span className="chip-icon">{STATE_META[s].icon}</span> {STATE_META[s].label} <b>{n}</b>
              </button>
            );
          })}
        </div>
        <div className="filters">
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Projeto">
            <option value="">Todos os projetos</option>
            {projects.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <input type="search" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} />
          <label className="check">
            <input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} /> encerrados
          </label>
          <div className="totals" title={`Soma de ${totals.n} sessão(ões): ${totals.tin.toLocaleString('pt-BR')} tokens de entrada (com cache) · ${totals.tout.toLocaleString('pt-BR')} de saída`}>
            <span className="totals-label">Σ geral</span>
            <b>{usd(totals.cost) || 'US$ 0.00'}</b>
            <span className="muted">⬆{tok(totals.tin)} ⬇{tok(totals.tout)} tok</span>
          </div>
        </div>
      </div>
      {list.length ? (
        <div className="grid">
          {list.map((a) => (
            <AgentCard key={a.key} agent={a} onOpen={onOpen} />
          ))}
        </div>
      ) : (
        <div className="empty big">
          Nenhum agente aqui. Abra o Claude Code em qualquer terminal ou crie um agente em <b>＋ Novo agente</b>.
        </div>
      )}
    </section>
  );
}
