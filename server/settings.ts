// ⚙️ Configurações do menu (Databricks Apps): o roteador guarda os valores do app inteiro e esta Fábrica
// os aplica como variáveis de ambiente — na subida e a cada 30 s —, chamando `aoMudar` para reconfigurar
// o Claude Code (modelos, permissões, MCPs, instruções). Agentes novos já usam o valor novo.
const ROUTER = (process.env.FABRICA_ROUTER_URL ?? '').replace(/\/+$/, '');
let versao = -1;

async function aplicar(): Promise<boolean> {
  if (!ROUTER) return false;
  const r = await fetch(`${ROUTER}/_interno/config`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) return false;
  const j = (await r.json()) as { versao: number; env: Record<string, string> };
  if (j.versao === versao) return false;
  versao = j.versao;
  for (const [k, v] of Object.entries(j.env ?? {})) {
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
  return true;
}

/** Aplica já (antes de configurar o Claude) e depois confere a cada 30 s. */
export async function iniciarConfiguracoes(aoMudar: () => Promise<void> | void): Promise<void> {
  try {
    await aplicar();
  } catch {}
  if (!ROUTER) return;
  setInterval(async () => {
    try {
      if (await aplicar()) {
        console.log(`[fabrica] configurações do menu aplicadas (versão ${versao})`);
        await aoMudar();
      }
    } catch (err) {
      console.error('[fabrica] configurações do menu:', (err as Error).message);
    }
  }, 30_000).unref();
}
