import { useEffect, useState } from 'react';
import { api, nativeBridge, onApps } from '../api.ts';
import { FolderBrowser } from './FolderBrowser.tsx';

/** Abre o seletor de pastas do macOS: nativo dentro do app; pelo serviço (osascript) no navegador. */
export function pickFolder(): Promise<string | null> {
  const bridge = nativeBridge();
  if (!bridge) {
    return api<{ path?: string; cancelled?: boolean }>('/api/pick-folder', { body: {} }).then((r) => r.path || null);
  }
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const onPick = (e: Event) => {
      const d = (e as CustomEvent<{ id: string; path: string }>).detail;
      if (d?.id !== id) return;
      window.removeEventListener('fabrica-folder', onPick);
      resolve(d.path || null);
    };
    window.addEventListener('fabrica-folder', onPick);
    bridge.postMessage({ pickFolder: id });
  });
}

/** Campo "Pasta de trabalho": começa vazio, sugere as pastas recentes e tem "Escolher…" do Mac. */
export function FolderInput({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  const [cwds, setCwds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const apps = onApps();
  useEffect(() => {
    api<string[]>('/api/cwds').then(setCwds).catch(() => {});
  }, []);
  const choose = async () => {
    if (apps) return setBrowsing(true); // no Apps não há seletor do macOS: navegador de pastas no painel
    setBusy(true);
    try {
      const p = await pickFolder();
      if (p) onChange(p);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="folder-input">
      <input
        list={`${id}-list`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={apps ? 'Sua pasta no app (vazio = ~) ou um Volume: /Volumes/catálogo/schema/volume/…' : 'Escolha uma pasta ou digite o caminho (~/Documents/…)'}
      />
      <datalist id={`${id}-list`}>
        {cwds.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <button type="button" className="btn" disabled={busy} onClick={choose}>
        📁 {busy ? 'Escolhendo…' : 'Escolher…'}
      </button>
      {browsing && (
        <FolderBrowser
          start={value}
          onClose={() => setBrowsing(false)}
          onPick={(p) => {
            onChange(p);
            setBrowsing(false);
          }}
        />
      )}
    </div>
  );
}
