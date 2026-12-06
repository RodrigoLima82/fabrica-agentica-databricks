import { useEffect, useState } from 'react';
import { api, useLive } from '../api.ts';
import { Chat } from './Chat.tsx';
import { StatePill } from './StatePill.tsx';
import { PromptBox } from './PromptBox.tsx';

/** Painel do Mestre de obras: o "sino" para pedir em português e ele distribuir pela fábrica. */
export function MestrePanel({ prefill, onClose, onOpen }: { prefill?: string; onClose: () => void; onOpen: (key: string, tab?: 'term' | 'feed') => void }) {
  const { agents } = useLive();
  const mestre = agents.find((a) => a.role === 'mestre' && a.state !== 'ended');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const send = async (msg: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api('/api/mestre/ask', { body: { text: msg } });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mestre-panel" role="dialog" aria-label="Mestre de obras">
      <div className="mestre-head">
        <span style={{ fontSize: 22 }}>👷</span>
        <div className="grow">
          <b>Mestre de obras</b>
          <div className="muted small">rege os agentes da fábrica · ⌘K</div>
        </div>
        {mestre && <StatePill state={mestre.state} since={mestre.stateSince} compact />}
        {mestre && (
          <button className="btn ghost small" onClick={() => onOpen(mestre.key, 'term')} title="Abrir o terminal do Mestre">
            terminal
          </button>
        )}
        <button className="btn ghost small" onClick={onClose} aria-label="Fechar">
          ✕
        </button>
      </div>
      <div className="mestre-body">
        {mestre ? (
          <Chat agentKey={mestre.key} empty="O Mestre está chegando… peça algo abaixo." />
        ) : (
          <div className="mestre-empty">
            <span className="big-bell">🔔</span>
            <div>O Mestre ainda não chegou. Toque o sino para chamá-lo, ou já escreva o que você precisa.</div>
            <div className="small">Ele vê todos os agentes, distribui os pedidos, acompanha e te resume. Antes de qualquer passo caro ou irreversível, ele mostra o plano.</div>
            <button className="btn primary" disabled={busy} onClick={() => send('')}>
              🔔 Tocar o sino
            </button>
          </div>
        )}
      </div>
      {mestre?.state === 'needs_you' && <div className="drawer-detail st-needs_you" style={{ margin: '0 12px 8px' }}>! {mestre.stateDetail} (abra o terminal para responder)</div>}
      <div className="prompt-box">
        <PromptBox
          target="mestre"
          model={mestre?.model}
          initialText={prefill}
          autoFocus
          sendLabel="Pedir"
          placeholder="Peça em português: “distribua a revisão do PR entre quem está livre”… (⌘↩ envia · cole imagens)"
          onSend={async (t) => {
            await send(t);
            return true;
          }}
          onModel={
            mestre
              ? async (m) => {
                  await api(`/api/agents/${encodeURIComponent(mestre.key)}/model`, { body: { model: m } });
                  return true;
                }
              : undefined
          }
        />
      </div>
      {err && <div className="error small" style={{ padding: '0 14px 10px' }}>{err}</div>}
    </div>
  );
}
