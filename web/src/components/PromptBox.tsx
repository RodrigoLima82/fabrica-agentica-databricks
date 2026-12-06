import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { shortModel } from '../util.ts';

/** Modelos aceitos pelo `/model` do Claude Code (aliases). */
export const MODEL_ALIASES = [
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
  { id: 'fable', label: 'Fable' },
  { id: 'default', label: 'Padrão' },
];

const COMMANDS = [
  { cmd: '/model', desc: 'trocar o modelo desta sessão' },
  { cmd: '/clear', desc: 'começar uma conversa nova' },
  { cmd: '/compact', desc: 'compactar o contexto' },
  { cmd: '/context', desc: 'ver o uso de contexto' },
  { cmd: '/cost', desc: 'ver o custo da sessão' },
  { cmd: '/review', desc: 'revisar as mudanças' },
  { cmd: '/init', desc: 'criar o CLAUDE.md do projeto' },
  { cmd: '/memory', desc: 'editar a memória' },
  { cmd: '/exit', desc: 'encerrar a sessão' },
];

interface Attachment {
  id: string;
  name: string;
  url: string;
  path?: string;
  error?: string;
}

function toBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** Junta o texto e as imagens no formato que o agente entende (mesmo do servidor). */
export function withImages(text: string, paths: string[]): string {
  if (!paths.length) return text;
  return `${text.trim()}\n\nImagens anexadas (abra cada uma com a ferramenta Read para ver):\n${paths.map((p) => `- ${p}`).join('\n')}`.trim();
}

/**
 * Caixa de prompt: ⌘↩ envia, cola/arrasta imagens, sugere comandos "/" e troca o modelo com /model.
 * `onSend` devolve false (ou {ok:false}) para manter o texto quando o envio falha.
 */
export function PromptBox({
  agentKey,
  target,
  model,
  placeholder,
  initialText,
  autoFocus,
  rows = 2,
  sendLabel = 'Enviar',
  onSend,
  onModel,
}: {
  agentKey?: string;
  target?: 'mestre';
  model?: string;
  placeholder?: string;
  initialText?: string;
  autoFocus?: boolean;
  rows?: number;
  sendLabel?: string;
  onSend: (text: string) => Promise<boolean | void>;
  /** Troca de modelo dedicada (confirma o diálogo do /model). Sem ela, envia `/model x` como texto. */
  onModel?: (model: string) => Promise<boolean | void>;
}) {
  const [text, setText] = useState(initialText ?? '');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const [sel, setSel] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileIn = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText(initialText ?? '');
  }, [initialText]);
  useEffect(() => {
    if (!autoFocus) return;
    const t = setTimeout(() => {
      ta.current?.focus();
      const n = ta.current?.value.length ?? 0;
      ta.current?.setSelectionRange(n, n);
    }, 30);
    return () => clearTimeout(t);
  }, [autoFocus, initialText]);
  useEffect(
    () => () => {
      for (const a of atts) URL.revokeObjectURL(a.url);
    },
    [],
  );

  const addFiles = async (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) return;
    for (const f of imgs) {
      const id = Math.random().toString(36).slice(2);
      const att: Attachment = { id, name: f.name || 'imagem-colada.png', url: URL.createObjectURL(f) };
      setAtts((cur) => [...cur, att]);
      try {
        const r = await api<{ path: string }>('/api/upload', { body: { agentKey, target, name: att.name, mime: f.type, data: await toBase64(f) } });
        setAtts((cur) => cur.map((a) => (a.id === id ? { ...a, path: r.path } : a)));
      } catch (e) {
        setAtts((cur) => cur.map((a) => (a.id === id ? { ...a, error: (e as Error).message } : a)));
      }
    }
  };

  const uploading = atts.some((a) => !a.path && !a.error);
  const send = async (raw?: string) => {
    const msg = raw ?? withImages(text, atts.filter((a) => a.path).map((a) => a.path!));
    if (!msg.trim() || uploading) return;
    setBusy(true);
    setErr(null);
    try {
      const ok = await onSend(msg);
      if (ok !== false && raw === undefined) {
        setText('');
        for (const a of atts) URL.revokeObjectURL(a.url);
        setAtts([]);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // sugestões de comandos "/"
  const slash = text.startsWith('/') && !text.includes('\n') ? text : '';
  const modelArg = slash.match(/^\/model\s+(\S*)$/);
  const suggestions: { value: string; label: string; desc: string }[] = modelArg
    ? MODEL_ALIASES.filter((m) => m.id.startsWith(modelArg[1].toLowerCase())).map((m) => ({ value: `/model ${m.id}`, label: m.label, desc: `/model ${m.id}` }))
    : slash && !slash.includes(' ')
      ? COMMANDS.filter((c) => c.cmd.startsWith(slash.toLowerCase())).map((c) => ({ value: c.cmd === '/model' ? '/model ' : c.cmd, label: c.cmd, desc: c.desc }))
      : [];
  useEffect(() => setSel(0), [suggestions.length, slash]);

  const pick = (v: string) => {
    setText(v);
    ta.current?.focus();
  };

  return (
    <div
      className={`pbox ${drag ? 'drag' : ''}`}
      onDragOver={(e) => {
        if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) {
          e.preventDefault();
          setDrag(true);
        }
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        setDrag(false);
        const files = [...e.dataTransfer.files];
        if (files.length) {
          e.preventDefault();
          void addFiles(files);
        }
      }}
    >
      {suggestions.length > 0 && (
        <div className="pbox-suggest" role="listbox">
          {suggestions.map((s, i) => (
            <button key={s.value} className={`pbox-sug ${i === sel ? 'on' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(s.value)}>
              <b>{s.label}</b> <span className="muted small">{s.desc}</span>
            </button>
          ))}
        </div>
      )}
      {atts.length > 0 && (
        <div className="pbox-atts">
          {atts.map((a) => (
            <div key={a.id} className={`pbox-att ${a.error ? 'err' : ''}`} title={a.error ?? a.path ?? 'enviando…'}>
              <img src={a.url} alt={a.name} />
              {!a.path && !a.error && <span className="pbox-att-st">…</span>}
              {a.error && <span className="pbox-att-st">!</span>}
              <button
                className="pbox-att-x"
                aria-label="Remover imagem"
                onClick={() => {
                  URL.revokeObjectURL(a.url);
                  setAtts((cur) => cur.filter((x) => x.id !== a.id));
                }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="pbox-row">
        <textarea
          ref={ta}
          rows={rows}
          value={text}
          placeholder={placeholder ?? 'Mensagem… (⌘↩ envia · cole ou arraste imagens · / para comandos)'}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.items].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter((f): f is File => !!f);
            if (files.length) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (suggestions.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((x) => (x + (e.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length);
                return;
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && suggestions[sel].value !== text)) {
                e.preventDefault();
                pick(suggestions[sel].value);
                return;
              }
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (text.startsWith('/') && !text.includes('\n')))) {
              e.preventDefault();
              const mm = text.trim().match(/^\/model\s+(\S+)$/);
              if (mm && onModel && !atts.length) {
                setBusy(true);
                void onModel(mm[1])
                  .then((ok) => ok !== false && setText(''))
                  .catch((er) => setErr((er as Error).message))
                  .finally(() => setBusy(false));
              } else void send();
            }
          }}
        />
        <div className="pbox-side">
          <button className="btn primary" disabled={busy || uploading || (!text.trim() && !atts.some((a) => a.path))} onClick={() => send()}>
            {uploading ? '…' : sendLabel}
          </button>
          <div className="pbox-tools">
            <button className="btn ghost small" title="Anexar imagem" onClick={() => fileIn.current?.click()}>
              📎
            </button>
            <select
              className="pbox-model"
              value=""
              title="Trocar o modelo desta sessão (/model)"
              onChange={(e) => {
                const m = e.target.value;
                if (!m) return;
                if (onModel) {
                  setBusy(true);
                  setErr(null);
                  void onModel(m)
                    .catch((er) => setErr((er as Error).message))
                    .finally(() => setBusy(false));
                } else void send(`/model ${m}`);
              }}
            >
              <option value="">{model ? shortModel(model) : 'modelo'}</option>
              {MODEL_ALIASES.map((m) => (
                <option key={m.id} value={m.id}>
                  /model {m.id}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
      <input
        ref={fileIn}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        onChange={(e) => {
          void addFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      {err && <div className="error small">{err}</div>}
    </div>
  );
}
