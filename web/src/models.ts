// Modelos dos menus. No Databricks Apps vêm do Unity Gateway (/api/models): os model services que
// falam a API Anthropic, com o nome completo (ex.: system.ai.claude-opus-5-5) indo direto no --model.
// No Mac (ou se o gateway falhar), ficam os apelidos do Claude Code.
import { createElement, Fragment, useEffect, useState, type ReactElement } from 'react';
import { api } from './api.ts';
import { MODELS } from './util.ts';

export interface ModelOption {
  id: string;
  label: string;
  group?: 'Claude' | 'Outros';
}

let cache: ModelOption[] | null = null;
let inflight: Promise<ModelOption[]> | null = null;

function load(): Promise<ModelOption[]> {
  inflight ??= api<{ models: ModelOption[] | null }>('/api/models')
    .then((r) => (r.models?.length ? [{ id: '', label: 'Padrão do Claude Code' }, ...r.models] : MODELS))
    .catch(() => MODELS)
    .then((list) => (cache = list));
  return inflight;
}

export function useModels(): ModelOption[] {
  const [list, setList] = useState<ModelOption[]>(cache ?? MODELS);
  useEffect(() => {
    let alive = true;
    void load().then((l) => alive && setList(l));
    return () => {
      alive = false;
    };
  }, []);
  return list;
}

const GROUP_LABEL = { Claude: 'Claude (Unity Gateway)', Outros: 'Outros modelos (via API Anthropic do gateway)' } as const;

/** <option>s do menu de modelo, agrupados quando vêm do gateway. `extra` mantém um valor que não está na lista. */
export function ModelOptions({ models, extra }: { models: ModelOption[]; extra?: string }): ReactElement {
  const opt = (m: ModelOption) => createElement('option', { key: m.id, value: m.id }, m.label);
  const loose = models.filter((m) => !m.group);
  const groups = (['Claude', 'Outros'] as const).filter((g) => models.some((m) => m.group === g));
  const known = extra === undefined || models.some((m) => m.id === extra);
  return createElement(
    Fragment,
    null,
    ...loose.map(opt),
    ...(known ? [] : [createElement('option', { key: `extra:${extra}`, value: extra }, extra)]),
    ...groups.map((g) => createElement('optgroup', { key: g, label: GROUP_LABEL[g] }, ...models.filter((m) => m.group === g).map(opt))),
  );
}
