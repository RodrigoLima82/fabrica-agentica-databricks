import type { Agent } from '../../../shared/types.ts';
import { SOURCE_LABEL, shortModel, usd, tok, tokIn, tokOut, hashHue } from '../util.ts';
import { StatePill } from './StatePill.tsx';
import { onApps } from '../api.ts';

export function Avatar({ agent, size = 34 }: { agent: Agent; size?: number }) {
  const hue = hashHue(agent.key);
  return (
    <span className="avatar" style={{ width: size, height: size, background: `hsl(${hue} 45% 32%)`, fontSize: size * 0.5 }}>
      {agent.emoji ?? agent.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

export function AgentCard({ agent, onOpen }: { agent: Agent; onOpen: (key: string) => void }) {
  const a = agent;
  const tin = tokIn(a.tokens);
  const tout = tokOut(a.tokens);
  return (
    <button className={`card agent-card st-${a.state}`} onClick={() => onOpen(a.key)}>
      <div className="card-head">
        <Avatar agent={a} />
        <div className="card-titles">
          <div className="card-name" title={a.name}>
            {a.name}
          </div>
          <div className="card-sub">
            <span title={a.volume ?? a.cwd}>{a.volume ? `📦 ${a.volume.split('/').slice(-2).join('/')}` : a.project}</span>
            <span className="sep">·</span>
            <span>{a.roleTitle ?? SOURCE_LABEL[a.source]}</span>
          </div>
        </div>
        <StatePill state={a.state} since={a.stateSince} />
      </div>

      {a.title && a.title !== a.name && <div className="card-title">{a.title}</div>}

      <div className="card-activity">
        {a.state === 'working' && <span className="spinner" aria-hidden />}
        <span>{a.state === 'working' ? a.activity : a.stateDetail}</span>
      </div>

      {a.lastPrompt && (
        <div className="card-prompt" title={a.lastPrompt}>
          <span className="muted">último prompt:</span> {a.lastPrompt}
        </div>
      )}

      {a.progress !== undefined && (
        <div className="progress" title={a.progressNote}>
          <div className="progress-bar" style={{ width: `${a.progress}%` }} />
          <span className="progress-label">
            {a.progress}% · {a.progressNote}
          </span>
        </div>
      )}

      <div className="card-foot">
        {a.costUSD ? <span>{usd(a.costUSD)}</span> : null}
        {tin + tout > 0 ? (
          <span className="muted" title={`tokens: ${tin.toLocaleString('pt-BR')} de entrada (com cache) · ${tout.toLocaleString('pt-BR')} de saída`}>
            ⬆{tok(tin)} ⬇{tok(tout)}
          </span>
        ) : null}
        {a.linesAdded || a.linesRemoved ? (
          <span>
            <span className="add">+{a.linesAdded ?? 0}</span> <span className="del">−{a.linesRemoved ?? 0}</span>
          </span>
        ) : null}
        {a.model && <span className="muted">{shortModel(a.model)}</span>}
        {a.source === 'fabrica' && <span className="badge">🏭 {onApps() ? 'terminal' : 'tmux'}</span>}
        {a.cmux?.workspaceId && <span className="badge">cmux</span>}
      </div>
    </button>
  );
}
