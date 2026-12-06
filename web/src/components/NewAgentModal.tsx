import { useCallback, useEffect, useRef, useState } from 'react';
import type { RolePreset } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { PERMISSION_MODES } from '../util.ts';
import { ModelOptions, useModels } from '../models.ts';
import { FolderInput } from './FolderInput.tsx';
import { useDialog } from './useDialog.ts';

export function useCwds(): string[] {
  const [cwds, setCwds] = useState<string[]>([]);
  useEffect(() => {
    api<string[]>('/api/cwds').then(setCwds).catch(() => {});
  }, []);
  return cwds;
}

export function NewAgentModal({ onClose, onCreated }: { onClose: () => void; onCreated: (key: string) => void }) {
  const models = useModels();
  const [roles, setRoles] = useState<RolePreset[]>([]);
  const [f, setF] = useState({ name: '', cwd: '', role: '', roleTitle: '', mission: '', prompt: '', model: '', permissionMode: 'default' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  useEffect(() => {
    api<RolePreset[]>('/api/roles').then(setRoles).catch(() => {});
  }, []);

  const preset = roles.find((r) => r.id === f.role);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body = {
        ...f,
        name: f.name || (preset ? preset.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') : ''),
        roleTitle: f.role === 'custom' ? f.roleTitle : undefined,
        mission: f.role === 'custom' ? f.mission : undefined,
        role: f.role === 'custom' ? undefined : f.role || undefined,
      };
      const m = await api<{ id: string }>('/api/agents', { body });
      onCreated(m.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Clicar fora ou Esc não joga fora o que já foi preenchido sem perguntar.
  const dialogRef = useRef<HTMLDivElement>(null);
  const dirty = Boolean(f.name.trim() || f.prompt.trim() || f.cwd.trim() || f.mission.trim());
  const tryClose = useCallback(() => {
    if (busy) return;
    if (!dirty || window.confirm('Descartar o que foi preenchido?')) onClose();
  }, [busy, dirty, onClose]);
  useDialog(dialogRef, tryClose);

  return (
    <div className="modal-bg" onClick={tryClose}>
      <div ref={dialogRef} className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Novo agente">
        <h2>🏭 Novo agente</h2>
        <div className="form">
          <label>
            Nome
            <input autoFocus value={f.name} onChange={set('name')} placeholder={preset ? preset.title : 'ex.: backend-api'} />
          </label>
          <label>
            Pasta de trabalho
            <FolderInput id="new-agent-cwd" value={f.cwd} onChange={(v) => setF({ ...f, cwd: v })} />
          </label>
          <label>
            Papel
            <select value={f.role} onChange={set('role')}>
              <option value="">Sem papel (Claude Code puro)</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.emoji} {r.title}
                </option>
              ))}
              <option value="custom">✳️ Personalizado…</option>
            </select>
          </label>
          {preset && <div className="hint">{preset.mission}</div>}
          {f.role === 'custom' && (
            <>
              <label>
                Título do papel
                <input value={f.roleTitle} onChange={set('roleTitle')} placeholder="ex.: Especialista em Unity Catalog" />
              </label>
              <label>
                Missão
                <textarea rows={3} value={f.mission} onChange={set('mission')} placeholder="O que este agente deve fazer e como se comportar" />
              </label>
            </>
          )}
          <label>
            Prompt inicial
            <textarea rows={4} value={f.prompt} onChange={set('prompt')} placeholder="O que ele deve fazer agora? (opcional)" />
          </label>
          <div className="row">
            <label>
              Modelo
              <select value={f.model} onChange={set('model')}>
                <ModelOptions models={models} extra={f.model} />
              </select>
            </label>
            <label>
              Permissões
              <select value={f.permissionMode} onChange={set('permissionMode')}>
                {PERMISSION_MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {err && <div className="error">{err}</div>}
        </div>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn primary" disabled={busy || (!f.name && !preset) || !f.cwd.trim()} onClick={submit} title={!f.cwd.trim() ? 'Escolha a pasta de trabalho' : undefined}>
            {busy ? 'Criando…' : 'Criar e iniciar'}
          </button>
        </div>
      </div>
    </div>
  );
}
