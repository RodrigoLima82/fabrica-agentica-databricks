import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, AgentEvent, AgentState, Team } from '../../../shared/types.ts';
import { api, live, useLive } from '../api.ts';
import { buildMap, renderBackground, drawDynamic, drawLabels, Sim, HAIR, SKIN, SHIRTS, HAIR_STYLES, type AvatarPref, type DaylightMode, type HairStyle, type HitBox, type OfficeMap, type RoomInput } from '../palco/office.ts';
import { STATE_META, SOURCE_LABEL, ago, clock, shortModel, usd } from '../util.ts';
import { StatePill } from '../components/StatePill.tsx';
import { PromptBox } from '../components/PromptBox.tsx';

export type OpenFn = (key: string, tab?: 'term' | 'feed' | 'screen') => void;

function usePref<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s ? (JSON.parse(s) as T) : initial;
    } catch {
      return initial;
    }
  });
  return [
    v,
    (nv: T) => {
      setV(nv);
      localStorage.setItem(key, JSON.stringify(nv));
    },
  ];
}

function groupRooms(agents: Agent[], teams: Team[], showEnded: boolean): RoomInput[] {
  const map = new Map<string, RoomInput>();
  for (const a of agents) {
    if (a.state === 'ended' && !showEnded) continue;
    if (a.role === 'mestre') continue; // o Mestre é o personagem de capacete, não ocupa mesa
    const team = a.teamId ? teams.find((t) => t.id === a.teamId) : undefined;
    const id = team ? `team:${team.id}` : `proj:${a.project}`;
    const title = team ? `time ${team.nick ?? team.name}` : a.project;
    if (!map.has(id)) map.set(id, { id, title, agents: [] });
    map.get(id)!.agents.push(a);
  }
  return [...map.values()].sort((x, y) => Number(y.id.startsWith('team:')) - Number(x.id.startsWith('team:')) || y.agents.length - x.agents.length || x.title.localeCompare(y.title));
}

/** Avatar de sessões externas é guardado pelo nome (o pid muda a cada sessão). */
const avatarId = (a: Agent) => (a.managed ? a.key : `name:${a.name}`);

const LABEL_TO_STATE = new Map(Object.entries(STATE_META).map(([k, v]) => [v.label, k as AgentState]));
const REPLAY_MIN = 60;

function AgentCardPopover({
  agent,
  onClose,
  onOpen,
  follow,
  setFollow,
  avatar,
  setAvatar,
  askPrefill,
  popRef,
}: {
  agent: Agent;
  onClose: () => void;
  onOpen: OpenFn;
  follow: boolean;
  setFollow: (v: boolean) => void;
  avatar: AvatarPref;
  setAvatar: (p: AvatarPref) => void;
  askPrefill?: string;
  popRef?: React.Ref<HTMLDivElement>;
}) {
  const [mode, setMode] = useState<'none' | 'ask' | 'avatar'>(askPrefill ? 'ask' : 'none');
  const [text, setText] = useState(askPrefill ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  const managed = !!agent.tmux;
  const canTalk = managed || !!agent.cmux?.workspaceId;
  const [nick, setNick] = useState(agent.nick ?? '');
  useEffect(() => setNick(agent.nick ?? ''), [agent.key, agent.nick]);
  const saveNick = async () => {
    if ((agent.nick ?? '') === nick.trim()) return;
    await post('nick', { nick });
  };
  useEffect(() => {
    setMode(askPrefill ? 'ask' : 'none');
    setText(askPrefill ?? '');
    setMsg(null);
  }, [agent.key, askPrefill]);

  const post = async (path: string, body: unknown = {}) => {
    setMsg(null);
    try {
      const r = await api<{ ok?: boolean; error?: string }>(`/api/agents/${encodeURIComponent(agent.key)}/${path}`, { body });
      if (r.ok === false) setMsg(r.error ?? 'falhou');
      return r.ok !== false;
    } catch (e) {
      setMsg((e as Error).message);
      return false;
    }
  };

  const goTerminal = async () => {
    if (managed) onOpen(agent.key, 'term');
    else if (agent.cmux?.workspaceId) await post('focus');
    else onOpen(agent.key, 'feed');
  };

  const sendAsk = async () => {
    if (!text.trim()) return;
    if (await post('prompt', { text })) {
      setText('');
      setMode('none');
      setMsg('Pedido enviado ✓');
    }
  };

  const m = STATE_META[agent.state];
  return (
    <div className="popover" ref={popRef} onMouseDown={(e) => e.stopPropagation()}>
      <div className="popover-head">
        <span className="dot" style={{ background: m.color }} />
        <b>{agent.name}</b>
        <button className="btn ghost small" onClick={onClose} aria-label="Fechar">
          ✕
        </button>
      </div>
      {agent.origName && <div className="muted small">sessão {agent.origName}</div>}
      <dl className="popover-grid">
        <dt>Papel</dt>
        <dd>
          {agent.emoji ? `${agent.emoji} ` : ''}
          {agent.roleTitle ?? '—'}
        </dd>
        <dt>Modelo</dt>
        <dd>{shortModel(agent.model) || 'Claude Code'}</dd>
        <dt>Projeto</dt>
        <dd title={agent.cwd}>{agent.project}</dd>
        <dt>Onde roda</dt>
        <dd>{SOURCE_LABEL[agent.source]}</dd>
        <dt>Agora</dt>
        <dd>
          <span style={{ color: m.color, fontWeight: 800 }}>{m.icon}</span> {m.label.toLowerCase()}
          {agent.state === 'working' && agent.activity ? ` · ${agent.activity}` : agent.stateDetail && agent.state !== 'waiting' ? ` · ${agent.stateDetail}` : ''}
        </dd>
        <dt>Há</dt>
        <dd>{ago(agent.stateSince)}</dd>
        {agent.costUSD ? (
          <>
            <dt>Custo</dt>
            <dd>{usd(agent.costUSD)}</dd>
          </>
        ) : null}
        {agent.lastSay && (
          <>
            <dt>Disse</dt>
            <dd className="popover-say">“{agent.lastSay.length > 180 ? agent.lastSay.slice(0, 179) + '…' : agent.lastSay}”</dd>
          </>
        )}
      </dl>
      <div className="popover-actions">
        <button className="btn primary small" onClick={goTerminal} title={managed ? 'Abre o terminal ao vivo' : agent.cmux?.workspaceId ? 'Foca a sessão no cmux' : 'Sessão externa: abre a atividade'}>
          Ir ao terminal
        </button>
        <button className="btn small" onClick={() => onOpen(agent.key, 'feed')}>
          Abrir a conversa
        </button>
        <button className={`btn small ${follow ? 'on' : ''}`} onClick={() => setFollow(!follow)}>
          {follow ? 'Parar de seguir' : 'Seguir'}
        </button>
        <button className={`btn small ${mode === 'avatar' ? 'on' : ''}`} onClick={() => setMode(mode === 'avatar' ? 'none' : 'avatar')}>
          Avatar…
        </button>
        <button
          className={`btn small ${mode === 'ask' ? 'on' : ''}`}
          disabled={!canTalk}
          title={canTalk ? (managed ? 'Mandar um pedido' : 'Mandar um pedido para a sessão no cmux') : 'Sessão fora do cmux: interaja no app onde ela roda'}
          onClick={() => setMode(mode === 'ask' ? 'none' : 'ask')}
        >
          Pedir…
        </button>
        <button className="btn small danger" disabled={!canTalk || agent.state !== 'working'} title="Envia Esc (interrompe o que está fazendo)" onClick={() => post('interrupt')}>
          Pausar
        </button>
      </div>
      {mode === 'ask' && (
        <div className="popover-ask">
          <PromptBox
            agentKey={agent.key}
            model={agent.model}
            initialText={askPrefill}
            autoFocus
            rows={3}
            placeholder={`O que ${agent.name} deve fazer? (⌘↩ envia · cole imagens)`}
            onSend={async (t) => {
              const ok = await post('prompt', { text: t });
              if (ok) {
                setMode('none');
                setMsg('Pedido enviado ✓');
              }
              return ok;
            }}
            onModel={async (m) => {
              const ok = await post('model', { model: m });
              if (ok) setMsg(`Modelo trocado para ${m} ✓`);
              return ok;
            }}
          />
        </div>
      )}
      {mode === 'avatar' && (
        <div className="popover-avatar">
          <label className="nick">
            <span className="muted small">Nome</span>
            <input
              value={nick}
              maxLength={40}
              placeholder={agent.origName ?? agent.name}
              onChange={(e) => setNick(e.target.value)}
              onBlur={saveNick}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          </label>
          {agent.origName && <span className="muted small">sessão: {agent.origName}</span>}
          {(
            [
              ['Camisa', 'shirt', SHIRTS],
              ['Cabelo', 'hair', HAIR],
              ['Pele', 'skin', SKIN],
            ] as const
          ).map(([label, field, colors]) => (
            <div key={field} className="swatches">
              <span className="muted small">{label}</span>
              {colors.map((c) => (
                <button key={c} className={`swatch ${avatar[field] === c ? 'on' : ''}`} style={{ background: c }} onClick={() => setAvatar({ ...avatar, [field]: c })} aria-label={`${label} ${c}`} />
              ))}
            </div>
          ))}
          <div className="swatches">
            <span className="muted small">Corte</span>
            <select value={avatar.hairStyle ?? ''} onChange={(e) => setAvatar({ ...avatar, hairStyle: (e.target.value || undefined) as HairStyle | undefined })} aria-label="Corte de cabelo">
              <option value="">do sorteio</option>
              {HAIR_STYLES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <button className="btn small" onClick={() => setAvatar({ ...avatar, seed: Math.floor(Math.random() * 1e9) })} title="Sorteia outra pessoa (rosto, roupa, acessórios); as cores escolhidas acima continuam">
              🎲 Sortear outro
            </button>
          </div>
          <button className="link small" onClick={() => setAvatar({})}>
            voltar ao padrão
          </button>
        </div>
      )}
      {msg && <div className="small muted">{msg}</div>}
    </div>
  );
}

export function FloorView({ onOpen, onCallMestre }: { onOpen: OpenFn; onCallMestre: (prefill?: string) => void }) {
  const { agents: liveAgents, teams } = useLive();
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const reduced = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const [scale, setScale] = usePref('floor.scale2', 2.5);
  const [motion, setMotion] = usePref('floor.motion', !reduced);
  const [showEnded, setShowEnded] = usePref('floor.ended', false);
  const [asList, setAsList] = usePref('floor.list', false);
  const [waitBell, setWaitBell] = usePref('floor.waitBell', true);
  const [avatars, setAvatars] = usePref<Record<string, AvatarPref>>('floor.avatars', {});
  const [daylight, setDaylight] = usePref<DaylightMode>('floor.daylight', 'auto');
  /** Estado em destaque (clique nos chips): quem está nele ganha contorno, os demais ficam apagados. */
  const [focus, setFocus] = useState<AgentState | null>(null);
  const [width, setWidth] = useState(1200);
  const [hover, setHover] = useState<{ key: string; x: number; y: number } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [askPrefill, setAskPrefill] = useState<string | undefined>(undefined);
  const drag = useRef<{ from: string; x: number; y: number; moved: boolean } | null>(null);
  const justDragged = useRef(false);
  const popRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<{ from: string; x: number; y: number } | null>(null);

  // ---- voltar no tempo ----
  const [replayOn, setReplayOn] = useState(false);
  const [replayAgo, setReplayAgo] = useState(REPLAY_MIN * 60_000);
  const [playing, setPlaying] = useState(false);
  const [history, setHistory] = useState<AgentEvent[]>([]);
  useEffect(() => {
    if (!replayOn) return;
    api<AgentEvent[]>(`/api/timeline?since=${Date.now() - REPLAY_MIN * 60_000}&limit=3000&kinds=state,say,prompt,team,msg,spawn`).then(setHistory).catch(() => {});
  }, [replayOn]);
  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => {
      setReplayAgo((x) => {
        const nx = x - 30_000;
        if (nx <= 0) {
          setPlaying(false);
          return 0;
        }
        return nx;
      });
    }, 250);
    return () => clearInterval(t);
  }, [playing]);
  const replayT = Date.now() - replayAgo;
  const agents: Agent[] = useMemo(() => {
    if (!replayOn) return liveAgents;
    return liveAgents.map((a) => {
      let st: AgentEvent | undefined;
      for (const e of history) if (e.agentKey === a.key && e.kind === 'state' && e.ts <= replayT) st = e;
      const say = [...history].reverse().find((e) => e.agentKey === a.key && e.kind === 'say' && e.ts <= replayT);
      const state = st ? LABEL_TO_STATE.get(st.title) ?? a.state : a.state;
      return { ...a, state, stateDetail: st?.detail ?? a.stateDetail, stateSince: st?.ts ?? a.stateSince, lastSay: say?.title ?? a.lastSay, activity: state === 'working' ? st?.detail : undefined };
    });
  }, [liveAgents, replayOn, history, Math.floor(replayT / 10_000)]);
  const nearEvents = useMemo(
    () => (replayOn ? history.filter((e) => e.ts <= replayT && e.kind !== 'state').slice(-4).reverse() : []),
    [replayOn, history, Math.floor(replayT / 10_000)],
  );

  const rooms = useMemo(() => groupRooms(agents, teams, showEnded), [agents, teams, showEnded]);
  const structure = JSON.stringify(rooms.map((r) => [r.id, r.title, r.agents.map((a) => a.key)]));
  const logicalW = Math.floor(width / scale);
  const office: OfficeMap = useMemo(() => buildMap(rooms, logicalW), [structure, logicalW]);
  const bg = useMemo(() => renderBackground(office), [office]);
  const officeRef = useRef(office);
  officeRef.current = office;

  const sim = useRef(new Sim());
  // no Vite (dev), o mapa e a simulação ficam acessíveis no console para depurar o palco
  if (location.port === '5173' || location.port === '5174') (window as unknown as { __chao?: unknown }).__chao = { office, sim: sim.current };
  const mestreAgent = liveAgents.find((a) => a.role === 'mestre');
  const state = useRef({ agents, teams, daylight, hover: null as string | null, selected: null as string | null, follow: null as string | null, dragFrom: null as string | null, avatars, focus: null as AgentState | null, hits: [] as HitBox[], mestre: mestreAgent });
  state.current.mestre = mestreAgent;
  state.current.agents = agents;
  state.current.teams = teams;
  state.current.daylight = daylight;
  state.current.hover = hover?.key ?? null;
  state.current.selected = selected;
  state.current.follow = follow;
  state.current.dragFrom = dragging?.from ?? null;
  state.current.avatars = avatars;
  state.current.focus = focus;

  // o sync cuida também de mudanças de layout (quem saiu anda até a saída; quem voltou é reposicionado)
  useEffect(() => {
    sim.current.sync(office, rooms.flatMap((r) => r.agents), teams, { animate: motion, waitToBell: waitBell });
  }, [office, rooms, teams, motion, waitBell]);

  useEffect(
    () =>
      live.onEvent((e) => {
        if (e.kind === 'team' && /recebeu/.test(e.title)) sim.current.dispatch({ agentKey: e.agentKey, text: e.title.replace(/^\S+\s/, '') });
        else if (e.kind === 'spawn') sim.current.dispatch({ agentKey: e.agentKey, text: 'Bem-vindo à fábrica!' });
        else if (e.kind === 'msg' && e.title.startsWith('👷')) sim.current.dispatch({ agentKey: e.agentKey, text: e.title.replace(/^.*?:\s*/, '').slice(0, 60) });
        else if (e.kind === 'msg' && e.title.startsWith('→')) {
          // recado entre agentes de um time: "→ <papel>: <texto>", enviado pelo agente de e.agentKey
          const mm = /^→\s*([^:]+):\s*([\s\S]*)$/.exec(e.title);
          const from = state.current.agents.find((a) => a.key === e.agentKey);
          if (!mm || !from?.teamId) return;
          const roleId = mm[1].trim();
          const to = state.current.agents.find((a) => a.teamId === from.teamId && a.role === roleId);
          const m = officeRef.current;
          if (to && m) sim.current.deliver(e.agentKey, to.key, mm[2], m);
        }
      }),
    [],
  );

  useEffect(() => {
    if (!wrap.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(wrap.current);
    return () => ro.disconnect();
  }, [asList]);

  // laço de animação (fora do React)
  useEffect(() => {
    if (asList) return;
    let frame = 0;
    let raf = 0;
    let last = 0;
    const render = (t: number) => {
      raf = requestAnimationFrame(render);
      if (t - last < 85) return;
      last = t;
      if (motion) frame++;
      const c = canvas.current;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      const cssW = office.w * scale;
      const cssH = office.h * scale;
      if (c.width !== Math.round(cssW * dpr) || c.height !== Math.round(cssH * dpr)) {
        c.width = Math.round(cssW * dpr);
        c.height = Math.round(cssH * dpr);
        c.style.width = `${cssW}px`;
        c.style.height = `${cssH}px`;
      }
      const ctx = c.getContext('2d')!;
      if (motion) sim.current.step(office, frame);
      ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bg, 0, 0);
      const s = state.current;
      const { labels, hits } = drawDynamic(ctx, office, sim.current, s.agents, frame, s.hover, { selected: s.selected, avatars: s.avatars, avatarId, dragFrom: s.dragFrom, mestre: s.mestre, focus: s.focus, teams: s.teams, daylight: s.daylight });
      drawLabels(ctx, labels, scale, dpr);
      s.hits = hits;
      // o cartão fica ao lado do personagem e acompanha quando ele anda
      const pop = popRef.current;
      if (pop && s.selected) {
        const actor = sim.current.actors.get(s.selected);
        const wrapEl = c.parentElement!;
        if (actor) {
          const px = actor.x * scale;
          const py = actor.y * scale;
          const w = pop.offsetWidth || 330;
          const h = pop.offsetHeight || 300;
          let left = px + 30;
          if (left + w > wrapEl.scrollWidth - 8) left = px - 30 - w;
          let top = py - 40 - h / 3;
          top = Math.max(4, Math.min(top, c.offsetHeight - h - 4));
          pop.style.left = `${Math.max(4, left)}px`;
          pop.style.top = `${top}px`;
          pop.style.visibility = 'visible';
        }
      }
      // seguir: mantém o personagem no centro da área visível
      if (s.follow) {
        const actor = sim.current.actors.get(s.follow);
        const view = c.closest('.view') as HTMLElement | null;
        if (actor && view) {
          const top = c.offsetTop + actor.y * scale - view.clientHeight / 2;
          if (Math.abs(view.scrollTop - top) > 24) view.scrollTop = top;
          const wrapEl = c.parentElement!;
          const left = actor.x * scale - wrapEl.clientWidth / 2;
          if (Math.abs(wrapEl.scrollLeft - left) > 24) wrapEl.scrollLeft = left;
        }
      }
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [office, bg, scale, motion, asList]);

  const hitAt = (e: React.MouseEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    const x = (e.clientX - rect.left) / scale;
    const y = (e.clientY - rect.top) / scale;
    const hit = [...state.current.hits].reverse().find((h) => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h);
    const wr = wrap.current!.getBoundingClientRect();
    return { hit, x: e.clientX - wr.left + wrap.current!.scrollLeft, y: e.clientY - wr.top };
  };

  const byKey = new Map(agents.map((a) => [a.key, a]));
  const hovered = hover && !hover.key.startsWith('__') ? byKey.get(hover.key) : undefined;
  const selAgent = selected ? liveAgents.find((a) => a.key === selected) : undefined;
  // o Mestre não conta: é o personagem de capacete, não um agente
  const counts = (Object.keys(STATE_META) as AgentState[]).map((s) => [s, agents.filter((a) => a.role !== 'mestre' && a.state === s).length] as const);

  return (
    <section className="view">
      <div className="toolbar">
        <div className="chips">
          {counts
            .filter(([s, n]) => n || s === focus)
            .map(([s, n]) => (
              <button
                key={s}
                type="button"
                className={`chip ${focus === s ? 'on' : ''}`}
                style={{ ['--c' as string]: STATE_META[s].color }}
                aria-pressed={focus === s}
                title={focus === s ? 'Tirar o destaque' : `Destacar quem está em "${STATE_META[s].label}"`}
                onClick={() => setFocus(focus === s ? null : s)}
              >
                <span className="chip-icon">{STATE_META[s].icon}</span> {STATE_META[s].label} <b>{n}</b>
              </button>
            ))}
          <span className="muted small legend">Clique: cartão · duplo clique: terminal · arraste um agente até outro: pedido em nome dele · sino ou placa da sala: chama o Mestre</span>
        </div>
        <div className="filters">
          <button className={`btn small ${replayOn ? 'on' : ''}`} onClick={() => { setReplayOn(!replayOn); setPlaying(false); setReplayAgo(REPLAY_MIN * 60_000); }}>
            ⏪ Voltar no tempo
          </button>
          <select value={scale} onChange={(e) => setScale(Number(e.target.value))} aria-label="Zoom">
            <option value={2}>Zoom 2×</option>
            <option value={2.5}>Zoom 2,5×</option>
            <option value={3}>Zoom 3×</option>
            <option value={4}>Zoom 4×</option>
          </select>
          <select value={daylight} onChange={(e) => setDaylight(e.target.value as DaylightMode)} aria-label="Luz do escritório" title="Luz do escritório: segue a hora do Mac, ou fixa em dia ou noite">
            <option value="auto">🕑 Luz da hora</option>
            <option value="day">☀️ Sempre dia</option>
            <option value="night">🌙 Sempre noite</option>
          </select>
          <label className="check">
            <input type="checkbox" checked={motion} onChange={(e) => setMotion(e.target.checked)} /> animação
          </label>
          <label className="check" title="Quem está esperando você vai até a Recepção e faz fila no sino, atrás de quem precisa de você">
            <input type="checkbox" checked={waitBell} onChange={(e) => setWaitBell(e.target.checked)} /> esperando → sino
          </label>
          <label className="check">
            <input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} /> encerrados
          </label>
          <label className="check">
            <input type="checkbox" checked={asList} onChange={(e) => setAsList(e.target.checked)} /> lista
          </label>
        </div>
      </div>

      {replayOn && (
        <div className="replay">
          <button className="btn small" onClick={() => { if (replayAgo <= 0) setReplayAgo(REPLAY_MIN * 60_000); setPlaying(!playing); }}>
            {playing ? '⏸' : '▶'}
          </button>
          <input type="range" min={0} max={REPLAY_MIN * 60} step={10} value={REPLAY_MIN * 60 - Math.round(replayAgo / 1000)} onChange={(e) => { setPlaying(false); setReplayAgo((REPLAY_MIN * 60 - Number(e.target.value)) * 1000); }} />
          <span className="mono">{replayAgo <= 0 ? 'agora' : `${clock(replayT)} · há ${ago(replayT)}`}</span>
          <div className="replay-events">
            {nearEvents.map((e) => (
              <span key={e.uid} className="small">
                <b>{e.agentName ?? byKey.get(e.agentKey)?.name ?? '?'}</b>: {e.title.slice(0, 80)}
              </span>
            ))}
          </div>
          <button className="btn ghost small" onClick={() => { setReplayOn(false); setPlaying(false); }}>
            Voltar ao vivo
          </button>
        </div>
      )}

      {asList ? (
        <table className="table">
          <thead>
            <tr>
              <th>Sala</th>
              <th>Agente</th>
              <th>Estado</th>
              <th>O que está fazendo</th>
              <th>Há quanto tempo</th>
            </tr>
          </thead>
          <tbody>
            {rooms.flatMap((room) =>
              room.agents.map((a) => (
                <tr key={a.key} onClick={() => onOpen(a.key)} style={focus && a.state !== focus ? { opacity: 0.4 } : undefined}>
                  <td>{room.title}</td>
                  <td>{a.name}</td>
                  <td>
                    <StatePill state={a.state} />
                  </td>
                  <td>{a.state === 'working' ? a.activity : a.stateDetail}</td>
                  <td>{ago(a.stateSince)}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      ) : (
        <div className="floor-wrap" ref={wrap}>
          <canvas
            ref={canvas}
            className="floor"
            onMouseDown={(e) => {
              const { hit } = hitAt(e);
              drag.current = hit && !hit.key.startsWith('__') ? { from: hit.key, x: e.clientX, y: e.clientY, moved: false } : null;
            }}
            onMouseMove={(e) => {
              const { hit, x, y } = hitAt(e);
              setHover(hit ? { key: hit.key, x, y } : null);
              const d = drag.current;
              if (d && (d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6)) {
                d.moved = true;
                setDragging({ from: d.from, x, y });
              }
            }}
            onMouseUp={(e) => {
              const d = drag.current;
              drag.current = null;
              setDragging(null);
              if (!d?.moved) return;
              justDragged.current = true;
              const { hit } = hitAt(e);
              if (hit && hit.key !== d.from && !hit.key.startsWith('__')) {
                const fromA = byKey.get(d.from);
                setSelected(hit.key);
                setAskPrefill(`Pedido em nome de ${fromA?.name ?? d.from}${fromA?.lastSay ? ` (que disse: “${fromA.lastSay.slice(0, 200)}”)` : ''}: `);
              }
            }}
            onMouseLeave={() => {
              setHover(null);
              drag.current = null;
              setDragging(null);
            }}
            onClick={(e) => {
              if (justDragged.current) {
                justDragged.current = false;
                return;
              }
              const { hit } = hitAt(e);
              setAskPrefill(undefined);
              if (hit?.key === '__bell') {
                sim.current.summon(office);
                onCallMestre();
                return;
              }
              if (hit?.key === '__mestre') return onCallMestre();
              if (hit?.key.startsWith('__room:')) return onCallMestre(`[Sala ${hit.key.slice(7)}] `);
              setSelected(hit ? hit.key : null);
            }}
            onDoubleClick={(e) => {
              const { hit } = hitAt(e);
              const a = hit && byKey.get(hit.key);
              if (a) onOpen(a.key, a.tmux ? 'term' : a.cmux?.workspaceId ? 'screen' : 'feed');
            }}
            style={{ cursor: dragging ? 'grabbing' : hover ? 'pointer' : 'default' }}
            role="img"
            aria-label={`Chão de fábrica com ${agents.length} agentes`}
          />
          {dragging && (
            <div className="drag-ghost" style={{ left: dragging.x + 12, top: dragging.y + 12 }}>
              ✉️ {byKey.get(dragging.from)?.name} → solte sobre outro agente
            </div>
          )}
          {hovered && hover && !selAgent && !dragging && (
            <div className="floor-tip" style={{ left: Math.min(hover.x + 16, width - 290), top: hover.y + 16 }}>
              <div className="floor-tip-head">
                <b>{hovered.name}</b>
                <StatePill state={hovered.state} since={hovered.stateSince} />
              </div>
              <div className="small">{hovered.state === 'working' ? hovered.activity : hovered.stateDetail}</div>
            </div>
          )}
          {selAgent && (
            <AgentCardPopover
              agent={selAgent}
              onClose={() => {
                setSelected(null);
                setAskPrefill(undefined);
              }}
              onOpen={onOpen}
              follow={follow === selAgent.key}
              setFollow={(v) => setFollow(v ? selAgent.key : null)}
              avatar={avatars[avatarId(selAgent)] ?? {}}
              setAvatar={(p) => setAvatars({ ...avatars, [avatarId(selAgent)]: p })}
              askPrefill={askPrefill}
              popRef={popRef}
            />
          )}
        </div>
      )}
    </section>
  );
}
