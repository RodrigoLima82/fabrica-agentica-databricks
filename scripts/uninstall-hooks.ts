import { uninstallHooks, settingsPath } from '../server/install.ts';

const r = uninstallHooks();
if (!r.removed.length) console.log(`Nenhum hook da Fábrica encontrado em ${settingsPath()}`);
else {
  console.log(`✔ Hooks removidos de ${settingsPath()}: ${r.removed.join(', ')}`);
  console.log(`  backup: ${r.backup}`);
}
