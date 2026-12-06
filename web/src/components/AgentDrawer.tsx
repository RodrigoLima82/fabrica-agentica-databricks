import { useEffect, useRef, useState } from 'react';
import { api, useLive, onApps } from '../api.ts';
import { SOURCE_LABEL, shortModel, usd } from '../util.ts';
import { StatePill } from './StatePill.tsx';
import { Avatar } from './AgentCard.tsx';
import { Terminal } from './Terminal.tsx';
import { Chat } from './Chat.tsx';
import { PromptBox } from './PromptBox.tsx';

type Tab = 'term' | 'screen' | 'feed';

/** Tela (somente leitura) de uma sessão do Claude que roda no cmux. */
function CmuxScreen({ agentKey }: { agentKey: string }) {
  const [text, setText] = useState('Carregando a tela…');
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api<{ text: string }>(`/api/agents/${encodeURIComponent(agentKey)}/screen`)
        .then((r) => {
          if (alive) setText(r.text.replace(/\s+$/, ''));
        })
        .catch((e) => {
          if (alive) setText(`(não consegui ler a tela: ${(e as Error).message})`);
        });
    void load();
    const t = setInterval(load, 1500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [agentKey]);
  useEffect(() => {
    const el = ref.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre className="screen" ref={ref}>
      {text}
    </pre>
  );
}

export function AgentDrawer({
  agentKey,
  onClose,
  initialTab,
  onOpen,
}: {
  agentKey: string;
  onClose: () => void;
  initialTab?: Tab;
  /** Abre outro agente no painel (retomar uma sessão externa cria um agente da Fábrica). */
  onOpen?: (key: string, tab?: Tab) => void;
}) {
  const { agents } = useLive();
  const a = agents.find((x) => x.key === agentKey);
  const managed = !!a?.tmux;
  const inCmux = !managed && !!a?.cmux?.workspaceId;
  const canTalk = (managed && !!a?.tmux?.alive) || (inCmux && a?.state !== 'ended');
  const defaultTab: Tab = managed ? 'term' : inCmux ? 'screen' : 'feed';
  const pick = (t?: Tab): Tab => (t && (t !== 'term' || managed) && (t !== 'screen' || inCmux) ? t : defaultTab);
  const [tab, setTab] = useState<Tab>(pick(initialTab));
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [nick, setNick] = useState('');

  useEffect(() => {
    setTab(pick(initialTab));
  }, [agentKey, managed, inCmux, initialTab]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('.term') || t?.tagName === 'TEXTAREA' || t?.tagName === 'INPUT') return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!a) {
    return (
      <aside className="drawer">
        <div className="drawer-head">
          <span>Agente não encontrado (encerrado?)</span>
          <button className="btn ghost" onClick={onClose}>
            Fechar
          </button>
        </div>
      </aside>
    );
  }

  // Retomar: o agente da Fábrica sobe de novo na mesma conversa; a sessão externa encerrada
  // vira um agente da Fábrica (claude --resume) e o painel passa para ele.
  const resume = async () => {
    if (!a) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ agent: { id: string } }>(`/api/agents/${encodeURIComponent(a.key)}/resume`, { body: {} });
      if (r.agent.id !== a.key) onOpen?.(r.agent.id, 'term');
      else setTab('term');
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const canResume = !!a && !!a.sessionId && (managed ? !a.tmux?.alive : a.state === 'ended');

  const act = async (path: string, confirmText?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ ok?: boolean; error?: string; via?: string }>(`/api/agents/${encodeURIComponent(a.key)}/${path}`, { body: {} });
      if (r.ok === false) setMsg(r.error ?? 'falhou');
      else if (r.via === 'terminal') setMsg('cmux indisponível: abri no Terminal do macOS.');
      if (path === 'forget') onClose();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendText = async (text: string): Promise<boolean> => {
    setMsg(null);
    try {
      const r = await api<{ ok?: boolean; error?: string }>(`/api/agents/${encodeURIComponent(a.key)}/prompt`, { body: { text } });
      if (r.ok === false) {
        setMsg(r.error ?? 'não consegui enviar');
        return false;
      }
      return true;
    } catch (err) {
      setMsg((err as Error).message);
      return false;
    }
  };

  const saveNick = async () => {
    setEditing(false);
    if (nick.trim() === (a.nick ?? '')) return;
    await api(`/api/agents/${encodeURIComponent(a.key)}/nick`, { body: { nick } }).catch((e) => setMsg((e as Error).message));
  };

  return (
    <aside className="drawer" role="dialog" aria-label={`Agente ${a.name}`}>
      <div className="drawer-head">
        <Avatar agent={a} size={40} />
        <div className="drawer-titles">
          {editing ? (
            <input
              autoFocus
              className="drawer-name-input"
              value={nick}
              maxLength={40}
              placeholder={a.origName ?? a.name}
              onChange={(e) => setNick(e.target.value)}
              onBlur={saveNick}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          ) : (
            <div className="drawer-name">
              {a.name}{' '}
              <button
                className="link small"
                title="Dar um nome (apelido)"
                onClick={() => {
                  setNick(a.nick ?? '');
                  setEditing(true);
                }}
              >
                ✎
              </button>
              {a.origName && <span className="muted small"> · sessão {a.origName}</span>}
            </div>
          )}
          <div className="card-sub">
            {a.volume ? (
              <span title={`Espelho local: ${a.cwd} — cada mudança volta para o Volume em segundos`}>📦 {a.volume}</span>
            ) : (
              <span title={a.cwd}>{a.cwd.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/app\/users\/[^/]+/, '~')}</span>
            )}
            <span className="sep">·</span>
            <span>{a.roleTitle ?? SOURCE_LABEL[a.source]}</span>
            {a.model && (
              <>
                <span className="sep">·</span>
                <span>{shortModel(a.model)}</span>
              </>
            )}
            {a.costUSD ? (
              <>
                <span className="sep">·</span>
                <span>{usd(a.costUSD)}</span>
              </>
            ) : null}
          </div>
        </div>
        <StatePill state={a.state} since={a.stateSince} />
        <button className="btn ghost" onClick={onClose} aria-label="Fechar">
          ✕
        </button>
      </div>

      {a.title && <div className="drawer-title">{a.title}</div>}
      {(a.stateDetail || a.activity) && <div className={`drawer-detail st-${a.state}`}>{a.state === 'working' ? a.activity : a.stateDetail}</div>}

      <div className="drawer-actions">
        {canResume && (
          <button className="btn primary" disabled={busy} onClick={() => void resume()} title="Sobe de novo na mesma conversa (claude --resume), de onde parou">
            ▶ Retomar
          </button>
        )}
        {managed && (
          <>
            <button className="btn" disabled={busy || !a.tmux?.alive} hidden={onApps()} onClick={() => act('open-cmux')}>
              ⧉ Abrir no cmux
            </button>
            <button className="btn" disabled={busy || !a.tmux?.alive} onClick={() => act('interrupt')} title="Envia Esc">
              ⏸ Interromper
            </button>
            <button className="btn danger" disabled={busy || !a.tmux?.alive} onClick={() => act('kill', `Encerrar a sessão de ${a.name}?`)}>
              ■ Encerrar
            </button>
            <button className="btn ghost" disabled={busy} onClick={() => act('forget', `Remover ${a.name} da Fábrica? (encerra a sessão)`)}>
              Remover
            </button>
          </>
        )}
        {inCmux && (
          <>
            <button className="btn" disabled={busy} onClick={() => act('focus')}>
              ⧉ Focar no cmux
            </button>
            <button className="btn" disabled={busy || a.state !== 'working'} onClick={() => act('interrupt')} title="Envia Esc para a sessão no cmux">
              ⏸ Interromper
            </button>
            <button
              className="btn danger"
              disabled={busy || a.state === 'ended'}
              title="Envia /exit para a sessão no cmux"
              onClick={() => act('exit', `Encerrar a sessão “${a.name}” no cmux? (envia /exit; a conversa fica salva e pode ser retomada com claude --resume)`)}
            >
              ■ Encerrar sessão
            </button>
          </>
        )}
        {!managed && !inCmux && <span className="muted small">Sessão fora do cmux: acompanhe aqui e interaja no app onde ela roda.</span>}
        {msg && <span className="error small">{msg}</span>}
      </div>

      <div className="tabs">
        {managed && (
          <button className={`tab ${tab === 'term' ? 'on' : ''}`} onClick={() => setTab('term')}>
            Terminal
          </button>
        )}
        {inCmux && (
          <button className={`tab ${tab === 'screen' ? 'on' : ''}`} onClick={() => setTab('screen')}>
            Tela
          </button>
        )}
        <button className={`tab ${tab === 'feed' ? 'on' : ''}`} onClick={() => setTab('feed')}>
          Conversa
        </button>
      </div>

      <div className="drawer-body">
        {tab === 'term' &&
          managed &&
          (a.tmux?.alive ? (
            <Terminal agentKey={a.key} />
          ) : (
            <div className="empty">
              A sessão terminou. A conversa fica salva:{' '}
              <button className="btn small primary" disabled={busy} onClick={() => void resume()}>
                ▶ Retomar de onde parou
              </button>
            </div>
          ))}
        {tab === 'screen' && inCmux && <CmuxScreen agentKey={a.key} />}
        {tab === 'feed' && <Chat agentKey={a.key} />}
      </div>

      {canTalk && (
        <div className="prompt-box">
          <PromptBox
            key={a.key}
            agentKey={a.key}
            model={a.model}
            onSend={sendText}
            onModel={async (m) => {
              const r = await api<{ ok?: boolean; error?: string }>(`/api/agents/${encodeURIComponent(a.key)}/model`, { body: { model: m } });
              if (r.ok === false) setMsg(r.error ?? 'não consegui trocar o modelo');
              return r.ok !== false;
            }}
            placeholder={inCmux ? 'Mensagem para a sessão no cmux… (⌘↩ envia · cole imagens · / comandos; não envia se você estiver digitando lá)' : undefined}
          />
        </div>
      )}
    </aside>
  );
}
