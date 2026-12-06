// Seletor de pastas do Databricks Apps: a sua pasta no app e os Volumes do Unity Catalog.
// Um Volume escolhido vira um espelho perto do agente (baixa ao subir, devolve cada mudança em ~2 s).
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { useDialog } from './useDialog.ts';

interface Entry {
  name: string;
  path: string;
  kind: 'dir' | 'catalog' | 'schema' | 'volume' | 'file';
}
interface Listing {
  path: string;
  parent: string | null;
  selectable: boolean;
  aviso?: string;
  entries: Entry[];
}

const ICON: Record<Entry['kind'], string> = { dir: '📁', catalog: '📚', schema: '🗂️', volume: '📦', file: '📄' };

export function FolderBrowser({ start, onPick, onClose }: { start?: string; onPick: (path: string) => void; onClose: () => void }) {
  const [path, setPath] = useState(start && (start.startsWith('/Volumes/') || start.startsWith('/') || start.startsWith('~')) ? start : '');
  const [list, setList] = useState<Listing | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [newName, setNewName] = useState('');

  const load = (p: string) => {
    setLoading(true);
    setErr('');
    api<Listing>(`/api/fs/browse?path=${encodeURIComponent(p)}`)
      .then((l) => {
        setList(l);
        setPath(l.path);
      })
      .catch((e: Error) => {
        setErr(e.message); // fica onde estava e mostra o motivo
        if (!list) load(''); // só na abertura (caminho inválido): começa do início
      })
      .finally(() => setLoading(false));
  };
  useEffect(() => load(path), []); // eslint-disable-line react-hooks/exhaustive-deps

  const mkdir = async () => {
    const name = newName.trim();
    if (!name || !list?.selectable) return;
    if (/[\\/]/.test(name)) return setErr('o nome não pode ter barras');
    try {
      await api('/api/fs/mkdir', { body: { path: `${list.path}/${name}` } });
      setNewName('');
      load(`${list.path}/${name}`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const dialogRef = useRef<HTMLDivElement>(null);
  useDialog(dialogRef, onClose);
  const isVolume = path.startsWith('/Volumes/') && path.split('/').filter(Boolean).length >= 4;
  return (
    <div className="modal-bg folder-browser-bg" onClick={onClose}>
      <div ref={dialogRef} className="modal folder-browser" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Escolher pasta de trabalho">
        <h2>📁 Pasta de trabalho</h2>
        <div className="fb-path mono" title={path}>
          {path || 'Início'}
        </div>
        <div className="fb-list" aria-busy={loading}>
          {list?.parent !== null && list?.parent !== undefined && (
            <button type="button" className="fb-item" onClick={() => load(list.parent ?? '')}>
              ⬆ Voltar
            </button>
          )}
          {list?.entries.map((e) =>
            e.kind === 'file' ? (
              <div key={e.path} className="fb-item fb-file">
                {ICON.file} {e.name}
              </div>
            ) : (
              <button key={e.path} type="button" className="fb-item" onClick={() => load(e.path)}>
                {ICON[e.kind]} {e.name}
              </button>
            ),
          )}
          {list && !list.entries.length && <div className="muted small">Pasta vazia.</div>}
          {loading && <div className="muted small">Carregando…</div>}
        </div>
        {isVolume && (
          <p className="muted small">
            📦 Volume do Unity Catalog: os arquivos são copiados para perto do agente quando ele sobe, e cada arquivo que ele criar, alterar ou apagar volta para o Volume em
            segundos, com a sua identidade. Limite de 2.000 arquivos / 500 MB.
          </p>
        )}
        {list?.selectable && (
          <div className="row fb-new">
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Nova pasta aqui…" onKeyDown={(e) => e.key === 'Enter' && void mkdir()} />
            <button type="button" className="btn" disabled={!newName.trim()} onClick={() => void mkdir()}>
              ＋ Criar
            </button>
          </div>
        )}
        {list?.aviso && <div className="muted small">⚠ {list.aviso}</div>}
        {err && <div className="error">{err}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="btn primary" disabled={!list?.selectable} onClick={() => onPick(list!.path)}>
            Usar esta pasta
          </button>
        </div>
      </div>
    </div>
  );
}
