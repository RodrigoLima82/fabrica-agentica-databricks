import { useLive } from '../api.ts';
import { ago } from '../util.ts';

const SEV = {
  high: { icon: '!', label: 'Urgente', color: '#dc3c3d' },
  medium: { icon: '▲', label: 'Atenção', color: '#f18a59' },
  low: { icon: 'i', label: 'Info', color: '#fbb315' },
};

export function AlertsView({ onOpen, onTeams }: { onOpen: (key: string) => void; onTeams: () => void }) {
  const { alerts, agents } = useLive();
  if (!alerts.length) return <section className="view"><div className="empty big">✓ Tudo tranquilo. Nenhum agente precisa de você agora.</div></section>;
  return (
    <section className="view">
      <div className="alerts">
        {alerts.map((a) => {
          const s = SEV[a.severity];
          const known = agents.some((x) => x.key === a.agentKey);
          return (
            <button key={a.id} className="alert" style={{ ['--c' as string]: s.color }} onClick={() => (a.kind === 'question' ? onTeams() : known && onOpen(a.agentKey))}>
              <span className="alert-sev">
                <span className="alert-icon">{s.icon}</span> {s.label}
              </span>
              <span className="alert-agent">{a.agentName}</span>
              <span className="alert-msg">{a.message}</span>
              <span className="muted small">há {ago(a.since)}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
