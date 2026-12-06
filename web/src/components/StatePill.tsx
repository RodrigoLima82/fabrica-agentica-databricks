import type { AgentState } from '../../../shared/types.ts';
import { STATE_META, ago } from '../util.ts';
import { useNow } from '../useNow.ts';

export function StatePill({ state, since, compact }: { state: AgentState; since?: number; compact?: boolean }) {
  const m = STATE_META[state];
  const now = useNow();
  return (
    <span className={`pill pill-${state}`} style={{ ['--c' as string]: m.color }} title={m.label}>
      <span className="pill-icon" aria-hidden>
        {m.icon}
      </span>
      {!compact && <span>{m.label}</span>}
      {since ? <span className="pill-time">{ago(since, now)}</span> : null}
    </span>
  );
}

export function StateDot({ state }: { state: AgentState }) {
  const m = STATE_META[state];
  return <span className={`dot dot-${state}`} style={{ background: m.color }} title={m.label} aria-label={m.label} />;
}
