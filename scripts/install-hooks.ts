import { installHooks, settingsPath } from '../server/install.ts';

const r = installHooks();
if (!r.added.length) {
  console.log(`✔ Hooks da Fábrica já estavam instalados em ${settingsPath()}`);
} else {
  console.log(`✔ Hooks adicionados em ${settingsPath()}: ${r.added.join(', ')}`);
  if (r.backup) console.log(`  backup: ${r.backup}`);
  console.log('  Sessões novas do Claude Code já usam os hooks; as abertas passam a usar quando recarregarem as configurações.');
}
