// Só o app principal grava o estado durável. Uma cópia do mesmo pacote noutro app — a homologação
// da esteira de publicação, um app de teste — usa o mesmo Lakebase e o mesmo Volume da produção, e o
// service principal que conecta primeiro vira dono do schema `fabrica`: se fosse a cópia, a produção
// perderia o acesso ao próprio estado. Com FABRICA_APP_PRINCIPAL (o setup grava o nome do app) e
// DATABRICKS_APP_NAME diferente dele, a Fábrica sobe efêmera: sem espelho no Lakebase e sem snapshots
// no Volume. Sem uma das duas variáveis, nada muda.

/** Liga o modo cópia em `env` quando este app não é o principal; devolve os nomes, ou null. */
export function modoCopia(env = process.env) {
  const principal = String(env.FABRICA_APP_PRINCIPAL ?? '').trim();
  const atual = String(env.DATABRICKS_APP_NAME ?? '').trim();
  if (!principal || !atual || principal === atual) return null;
  env.FABRICA_LAKEBASE = 'off';
  env.FABRICA_VOLUME_SNAPSHOTS = 'off';
  return { principal, atual };
}
