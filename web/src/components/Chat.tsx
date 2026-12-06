import { useEffect, useRef, useState } from 'react';
import type { AgentEvent } from '../../../shared/types.ts';
import { api, live } from '../api.ts';
import { clock } from '../util.ts';
import { Md } from './Md.tsx';

type Item =
  | { kind: 'me' | 'ai' | 'err' | 'sys' | 'deny'; e: AgentEvent }
  | { kind: 'tools'; list: AgentEvent[] };

function group(events: AgentEvent[]): Item[] {
  const out: Item[] = [];
  for (const e of events) {
    if (e.sidechain) continue;
    if (e.kind === 'tool') {
      const last = out[out.length - 1];
      if (last?.kind === 'tools') last.list.push(e);
      else out.push({ kind: 'tools', list: [e] });
    } else if (e.kind === 'prompt') out.push({ kind: 'me', e });
    else if (e.kind === 'say') out.push({ kind: 'ai', e });
    else if (e.kind === 'tool_error') out.push({ kind: 'err', e });
    else if (e.kind === 'denied') out.push({ kind: 'deny', e });
    else if (e.kind === 'msg' || e.kind === 'ask' || e.kind === 'spawn' || e.kind === 'team') out.push({ kind: 'sys', e });
  }
  return out;
}

/** A conversa de um agente em formato de chat (prompts à direita, respostas à esquerda). */
export function Chat({ agentKey, empty }: { agentKey: string; empty?: React.ReactNode }) {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [openTools, setOpenTools] = useState<Set<number>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    setEvents([]);
    api<AgentEvent[]>(`/api/agents/${encodeURIComponent(agentKey)}/feed`)
      .then((e) => alive && setEvents(e))
      .catch(() => {});
    const off = live.onEvent((e) => {
      if (e.agentKey === agentKey) setEvents((prev) => (prev.some((x) => x.uid === e.uid) ? prev : [...prev.slice(-499), e]));
    });
    return () => {
      alive = false;
      off();
    };
  }, [agentKey]);

  useEffect(() => {
    const el = box.current?.closest('.drawer-body, .mestre-body') as HTMLElement | null;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  useEffect(() => {
    const el = box.current?.closest('.drawer-body, .mestre-body') as HTMLElement | null;
    if (!el) return;
    const onScroll = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    };
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const items = group(events);
  if (!items.length) return <div className="empty">{empty ?? 'Sem conversa registrada ainda.'}</div>;
  return (
    <div className="chat" ref={box}>
      {items.map((it, i) => {
        if (it.kind === 'tools') {
          const open = openTools.has(i);
          const shown = open ? it.list : it.list.slice(-2);
          return (
            <div
              key={`t${it.list[0].uid}`}
              className="chat-tools"
              onClick={() => {
                const n = new Set(openTools);
                if (open) n.delete(i);
                else n.add(i);
                setOpenTools(n);
              }}
              title={open ? 'recolher' : 'ver todas as ferramentas'}
            >
              {!open && it.list.length > 2 && <span>🔧 +{it.list.length - 2} ferramentas…</span>}
              {shown.map((t) => (
                <span key={t.uid}>🔧 {t.title}</span>
              ))}
            </div>
          );
        }
        const e = it.e;
        if (it.kind === 'sys') return <div key={e.uid} className="chat-sys">{e.title}</div>;
        return (
          <div key={e.uid} className={`msg ${it.kind}`}>
            {it.kind === 'err'
              ? `⚠️ ${e.title}: ${e.detail ?? ''}`
              : it.kind === 'deny'
                ? `🚫 ${e.title}${e.detail ? ` — ${e.detail}` : ''}`
                : it.kind === 'ai'
                  ? <Md text={e.detail ?? e.title} />
                  : e.detail ?? e.title}
            <span className="msg-time">{clock(e.ts)}</span>
          </div>
        );
      })}
    </div>
  );
}
