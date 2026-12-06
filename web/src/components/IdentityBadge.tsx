// No Databricks Apps: quem é você e com qual identidade os seus agentes falam com o gateway agora.
// Também mantém o token renovado: o proxy só entrega um token novo junto com uma requisição, então
// o painel chama /api/me de tempos em tempos (e ao voltar para a aba). No Mac não aparece.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

interface Me {
  onApps: boolean;
  owner: string | null;
  identity: { kind: 'user' | 'app'; expiresInMin?: number; reason?: string };
  mcps: { name: string; tools: number }[];
}

export function IdentityBadge() {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => void api<Me>('/api/me').then((m) => alive && setMe(m)).catch(() => {});
    load();
    const timer = setInterval(load, 4 * 60_000);
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);
  if (!me?.onApps || !me.owner) return null;
  const user = me.identity.kind === 'user';
  const mcps = me.mcps.map((m) => `${m.name} (${m.tools})`).join(', ') || 'nenhum';
  const title = user
    ? `Seus agentes usam a sua identidade no Unity Gateway (modelos, MCPs e databricks CLI). MCPs disponíveis: ${mcps}.`
    : `Os agentes estão usando o service principal do app — ${me.identity.reason ?? 'sem um token seu válido agora'}. MCPs de terceiros, como Gmail, ficam indisponíveis. MCPs: ${mcps}.`;
  return (
    <span className={`chip static ${user ? "" : "warn"}`} title={title}>
      {user ? '👤' : '⚠'} {me.owner.split('@')[0]} · {user ? 'sua identidade' : 'identidade do app'} · {me.mcps.length} MCPs
    </span>
  );
}
