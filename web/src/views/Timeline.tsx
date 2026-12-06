import { useEffect, useMemo, useState } from 'react';
import type { AgentEvent, EventKind } from '../../../shared/types.ts';
import { api, live, useLive } from '../api.ts';
import { KIND_ICON, clock, hashHue } from '../util.ts';

const RANGES = [
  { label: '1 h', ms: 3600_000 },
  { label: '3 h', ms: 3 * 3600_000 },
  { label: '24 h', ms: 24 * 3600_000 },
];

const KINDS: { id: EventKind; label: string }[] = [
  { id: 'prompt', label: 'Prompts' },
  { id: 'say', label: 'Respostas' },
  { id: 'tool', label: 'Ferramentas' },
  { id: 'tool_error', label: 'Erros' },
  { id: 'denied', label: 'Negações' },
  { id: 'state', label: 'Estados' },
  { id: 'team', label: 'Times' },
  { id: 'alert', label: 'Alertas' },
];

export function TimelineView({ onOpen }: { onOpen: (key: string) => void }) {
  const { agents } = useLive();
  const [range, setRange] = useState(RANGES[1].ms);
  const [agent, setAgent] = useState('');
  const [kinds, setKinds] = useState<Set<EventKind>>(new Set(['prompt', 'say', 'tool_error', 'denied', 'state', 'team', 'alert', 'spawn', 'msg', 'ask', 'status']));
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    const qs = new URLSearchParams({ since: String(Date.now() - range), limit: '800' });
    if (agent) qs.set('agent', agent);
    api<AgentEvent[]>(`/api/timeline?${qs}`).then(setEvents).catch(() => {});
    return live.onEvent((e) => {
      if (!agent || e.agentKey === agent) setEvents((prev) => (prev.some((x) => x.uid === e.uid) ? prev : [...prev.slice(-999), e]));
    });
  }, [range, agent]);

  const names = useMemo(() => new Map(agents.map((a) => [a.key, a.name])), [agents]);
  const shown = events.filter((e) => kinds.has(e.kind) || (e.kind === 'spawn' && kinds.has('team'))).slice().reverse();

  const toggle = (k: EventKind) => {
    const next = new Set(kinds);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setKinds(next);
  };

  return (
    <section className="view">
      <div className="toolbar">
        <div className="chips">
          {RANGES.map((r) => (
            <button key={r.ms} className={`chip ${range === r.ms ? 'on' : ''}`} onClick={() => setRange(r.ms)}>
              últimas {r.label}
            </button>
          ))}
          <span className="sep-v" />
          {KINDS.map((k) => (
            <button key={k.id} className={`chip ${kinds.has(k.id) ? 'on' : ''}`} onClick={() => toggle(k.id)}>
              {KIND_ICON[k.id]} {k.label}
            </button>
          ))}
        </div>
        <div className="filters">
          <select value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agente">
            <option value="">Todos os agentes</option>
            {agents.map((a) => (
              <option key={a.key} value={a.key}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="timeline">
        {shown.map((e) => {
          const name = e.agentName ?? names.get(e.agentKey) ?? e.agentKey;
          return (
            <div key={e.uid} className={`tl-row k-${e.kind}`}>
              <span className="feed-time">{clock(e.ts)}</span>
              <button className="tl-agent" style={{ ['--h' as string]: hashHue(e.agentKey) }} onClick={() => names.has(e.agentKey) && onOpen(e.agentKey)}>
                {name}
              </button>
              <span className="feed-icon">{KIND_ICON[e.kind]}</span>
              <div className="feed-body" onClick={() => setOpen(open === e.uid ? null : e.uid)}>
                <div className="feed-title">
                  {e.sidechain && <span className="badge">subagente</span>} {e.title}
                </div>
                {open === e.uid && e.detail && <pre className="feed-detail">{e.detail}</pre>}
              </div>
            </div>
          );
        })}
        {!shown.length && <div className="empty big">Nada nesse período.</div>}
      </div>
    </section>
  );
}
