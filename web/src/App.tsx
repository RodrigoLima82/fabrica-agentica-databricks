import { useEffect, useState } from 'react';
import { api, useLive, onApps } from './api.ts';
import { STATE_META } from './util.ts';
import { AgentsView } from './views/Agents.tsx';
import { FloorView } from './views/Floor.tsx';
import { TeamsView } from './views/Teams.tsx';
import { TimelineView } from './views/Timeline.tsx';
import { AlertsView } from './views/Alerts.tsx';
import { SchedulesView } from './views/Schedules.tsx';
import { SessionsView } from './views/Sessions.tsx';
import { AgentDrawer } from './components/AgentDrawer.tsx';
import { NewAgentModal } from './components/NewAgentModal.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { MestrePanel } from './components/MestrePanel.tsx';
import { ResidentePanel } from './components/ResidentePanel.tsx';
import { useTheme, type ThemePref } from './theme.ts';
import { IdentityBadge } from './components/IdentityBadge.tsx';
import { SettingsView } from './views/Settings.tsx';

type View = 'agents' | 'floor' | 'teams' | 'schedules' | 'sessions' | 'timeline' | 'alerts' | 'config';

const NAV_BASE: { id: View; icon: string; label: string }[] = [
  { id: 'agents', icon: '▦', label: 'Agentes' },
  { id: 'floor', icon: '🏭', label: 'Chão de fábrica' },
  { id: 'teams', icon: '🧩', label: 'Times' },
  { id: 'schedules', icon: '⏰', label: 'Agendados' },
  { id: 'sessions', icon: '↺', label: 'Sessões' },
  { id: 'timeline', icon: '⏱', label: 'Timeline' },
  { id: 'alerts', icon: '🔔', label: 'Alertas' },
];

/** Itens do menu; ⚙️ Configurações só no Databricks Apps (no Mac, a configuração é o próprio ambiente). */
function navItems(): { id: View; icon: string; label: string }[] {
  return onApps() ? [...NAV_BASE, { id: 'config', icon: '⚙️', label: 'Configurações' }] : NAV_BASE;
}

function initialView(): View {
  const h = location.hash.replace('#', '') as View;
  return navItems().some((n) => n.id === h) ? h : 'agents';
}

interface NotifySettings {
  needsYou: boolean;
  waiting: boolean;
  questions: boolean;
  cmuxToo: boolean;
}

function NotifySettingsButton() {
  const [open, setOpen] = useState(false);
  const [s, setS] = useState<NotifySettings | null>(null);
  useEffect(() => {
    if (open) api<NotifySettings>('/api/settings/notify').then(setS).catch(() => {});
  }, [open]);
  const toggle = async (k: keyof NotifySettings) => {
    if (!s) return;
    setS(await api<NotifySettings>('/api/settings/notify', { body: { [k]: !s[k] } }));
  };
  const items: [keyof NotifySettings, string][] = [
    ['needsYou', 'alguém precisa de você (permissão, pergunta)'],
    ['waiting', 'alguém terminou e espera sua vez'],
    ['questions', 'um time faz uma pergunta'],
    ['cmuxToo', 'também sessões do cmux (o cmux já avisa)'],
  ];
  return (
    <div className="notify-set">
      <button className={`btn small ${open ? 'on' : ''}`} onClick={() => setOpen(!open)} title="Notificações no Mac">
        🔔 Notificações
      </button>
      {open && (
        <div className="notify-pop">
          <div className="small muted">Avisar no Mac quando tocarem o sino:</div>
          {s ? (
            items.map(([k, label]) => (
              <label key={k} className="check">
                <input type="checkbox" checked={s[k]} onChange={() => toggle(k)} /> {label}
              </label>
            ))
          ) : (
            <div className="small muted">carregando…</div>
          )}
        </div>
      )}
    </div>
  );
}

export function App() {
  const { agents, alerts, connected } = useLive();
  const [view, setView] = useState<View>(initialView);
  type Tab = 'term' | 'feed' | 'screen';
  const [open, setOpen] = useState<{ key: string; tab?: Tab } | null>(null);
  const setOpenKey = (key: string | null, tab?: Tab) => setOpen(key ? { key, tab } : null);
  const [mestre, setMestre] = useState<{ prefill?: string; n: number } | null>(null);
  const [residente, setResidente] = useState(false);
  const [theme, setTheme] = useTheme();
  const callMestre = (prefill?: string) => {
    setResidente(false);
    setMestre((m) => ({ prefill, n: (m?.n ?? 0) + 1 }));
  };
  const openKey = open?.key ?? null;
  const [newAgent, setNewAgent] = useState(false);
  const [agentFilter, setAgentFilter] = useState<keyof typeof STATE_META | 'all'>('all');
  const [newTeam, setNewTeam] = useState(false);

  useEffect(() => {
    if (location.hash !== `#${view}`) location.hash = view;
  }, [view]);
  useEffect(() => {
    const onHash = () => setView(initialView());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Clique numa notificação do app nativo abre o agente
  useEffect(() => {
    const onOpenEv = (e: Event) => {
      const key = (e as CustomEvent<string>).detail;
      if (key) setOpen({ key });
    };
    window.addEventListener('fabrica-open', onOpenEv);
    return () => window.removeEventListener('fabrica-open', onOpenEv);
  }, []);

  // ⌘K chama o Mestre de qualquer tela
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setResidente(false);
        setMestre((m) => (m ? null : { n: 1 }));
      }
      if (e.metaKey && e.shiftKey && e.code === 'Space') {
        e.preventDefault();
        setMestre(null);
        setResidente((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const urgent = alerts.filter((a) => a.severity === 'high').length;
  const mestreAgent = agents.find((a) => a.role === 'mestre' && a.state !== 'ended');
  useEffect(() => {
    document.title = urgent ? `(${urgent}) Fábrica Agêntica` : 'Fábrica Agêntica';
  }, [urgent]);

  const count = (s: keyof typeof STATE_META) => agents.filter((a) => a.state === s).length;

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">
          <span className="brand-logo">🏭</span>
          <span className="brand-name">
            Fábrica
            <br />
            Agêntica
          </span>
        </div>
        {navItems().map((n) => (
          <button key={n.id} className={`nav ${view === n.id ? 'on' : ''}`} onClick={() => setView(n.id)}>
            <span className="nav-icon">{n.icon}</span>
            <span className="nav-label">{n.label}</span>
            {n.id === 'alerts' && alerts.length > 0 && <span className={`nav-badge ${urgent ? 'urgent' : ''}`}>{alerts.length}</span>}
          </button>
        ))}
        <button className="mestre-btn" onClick={() => callMestre()} title="Chamar o Mestre de obras">
          <span>🔔</span>
          <span>
            Chamar o Mestre
            {mestreAgent && <span className="muted small"> · {mestreAgent.state === 'working' ? 'trabalhando' : mestreAgent.state === 'needs_you' ? 'precisa de você' : 'pronto'}</span>}
          </span>
          <kbd>⌘K</kbd>
        </button>
        <button
          className="mestre-btn residente-btn"
          onClick={() => {
            setMestre(null);
            setResidente((v) => !v);
          }}
          title="Residente: o que aconteceu enquanto você estava fora"
        >
          <span>🌙</span>
          <span>Residente</span>
          <kbd>⌘⇧␣</kbd>
        </button>
        <div className="sidebar-foot">
          <NotifySettingsButton />
          <div className="theme-switch" role="radiogroup" aria-label="Tema">
            {(
              [
                ['light', '☀︎', 'Claro'],
                ['dark', '☾', 'Escuro'],
                ['system', 'A', 'Igual ao sistema'],
              ] as [ThemePref, string, string][]
            ).map(([id, icon, label]) => (
              <button key={id} className={theme === id ? 'on' : ''} role="radio" aria-checked={theme === id} title={label} onClick={() => setTheme(id)}>
                {icon}
              </button>
            ))}
          </div>
          <span className={`conn ${connected ? 'ok' : ''}`}>{connected ? '● ao vivo' : '○ reconectando…'}</span>
        </div>
      </nav>

      <main className="main">
        <header className="topbar">
          <h1>{navItems().find((n) => n.id === view)?.label}</h1>
          <div className="kpis" aria-label="Resumo">
            {(['needs_you', 'working', 'waiting', 'idle'] as const).map((s) => (
              <button
                key={s}
                className={`kpi ${s === 'needs_you' && count(s) ? 'hot' : ''} ${view === 'agents' && agentFilter === s ? 'on' : ''}`}
                style={{ ['--c' as string]: STATE_META[s].color }}
                title={`Ver quem está: ${STATE_META[s].label.toLowerCase()}`}
                onClick={() => {
                  setAgentFilter(view === 'agents' && agentFilter === s ? 'all' : s);
                  setView('agents');
                }}
              >
                <span className="kpi-n">{count(s)}</span>
                <span className="kpi-l">
                  <span className="chip-icon">{STATE_META[s].icon}</span> {STATE_META[s].label}
                </span>
              </button>
            ))}
          </div>
          <div className="top-actions">
            <IdentityBadge />
            <button className="btn" onClick={() => { setView('teams'); setNewTeam(true); }}>
              ＋ Novo time
            </button>
            <button className="btn primary" onClick={() => setNewAgent(true)}>
              ＋ Novo agente
            </button>
          </div>
        </header>

        <ErrorBoundary key={view} label={navItems().find((n) => n.id === view)?.label}>
        {view === 'agents' && <AgentsView onOpen={setOpenKey} stateFilter={agentFilter} setStateFilter={setAgentFilter} />}
        {view === 'floor' && <FloorView onOpen={setOpenKey} onCallMestre={callMestre} />}
        {view === 'teams' && <TeamsView onOpen={setOpenKey} creating={newTeam} setCreating={setNewTeam} />}
        {view === 'schedules' && <SchedulesView onOpen={setOpenKey} />}
        {view === 'sessions' && <SessionsView onOpen={setOpenKey} />}
        {view === 'timeline' && <TimelineView onOpen={setOpenKey} />}
        {view === 'alerts' && <AlertsView onOpen={setOpenKey} onTeams={() => setView('teams')} />}
        {view === 'config' && <SettingsView />}
        </ErrorBoundary>
      </main>

      {openKey && (
        <ErrorBoundary key={openKey} label="detalhe do agente">
          <AgentDrawer agentKey={openKey} initialTab={open?.tab} onClose={() => setOpenKey(null)} onOpen={setOpenKey} />
        </ErrorBoundary>
      )}
      {residente && <ResidentePanel onClose={() => setResidente(false)} onOpen={setOpenKey} onCallMestre={callMestre} />}
      {mestre && <MestrePanel key={mestre.n} prefill={mestre.prefill} onClose={() => setMestre(null)} onOpen={setOpenKey} />}
      {newAgent && (
        <NewAgentModal
          onClose={() => setNewAgent(false)}
          onCreated={(key) => {
            setNewAgent(false);
            setOpenKey(key);
          }}
        />
      )}
    </div>
  );
}
