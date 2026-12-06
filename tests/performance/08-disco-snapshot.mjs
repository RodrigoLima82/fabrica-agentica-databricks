// Onde está o peso do snapshot da pessoa (o que o roteador grava no Volume)? Um agente perf-teste- roda um `du`
// só de leitura na pasta de trabalho do Claude (HOME da Fábrica da pessoa) e a saída vai para o resultado.
// Uso: node tests/performance/08-disco-snapshot.mjs
import { criarAgente, esperarFeed, encerrar, limparTudo, save, stamp, PREFIX } from './lib.mjs';

const DU =
  'du -sh ~ ~/.claude ~/.fabrica ~/.claude/projects ~/.claude/debug ~/.claude/file-history ~/.claude/shell-snapshots ~/.claude/todos ~/.cache ~/.npm 2>/dev/null; du -sh ~/.claude/* ~/.fabrica/* 2>/dev/null | sort -h | tail -12; find ~/.claude/projects -name "*.jsonl" 2>/dev/null | wc -l; du -sh ~/.claude/projects/-tmp 2>/dev/null; ls -l ~/.claude/projects/-tmp 2>/dev/null | sort -k5 -n | tail -12; f=$(ls -t ~/.claude/projects/-tmp/*.jsonl 2>/dev/null | head -1); wc -l "$f"; awk \'{print length($0), substr($0,1,80)}\' "$f" | sort -rn | head -8';
const PROMPT = `Rode no Bash exatamente este comando, sem alterar nada: ${DU} . Depois responda só com a saída completa do comando, copiada tal como apareceu, dentro de um bloco de código.`;

const name = `${PREFIX}disco-${Date.now().toString(36)}`;
let key = null;
const run = {};
try {
  const c = await criarAgente({ name, prompt: PROMPT });
  key = c.key;
  const r = await esperarFeed(key, /\.fabrica[\s\S]*projects|projects[\s\S]*\.fabrica/, { timeoutMs: 180_000 });
  run.ok = r.ok;
  run.texto = r.texto;
  run.ms = r.ms;
} finally {
  if (key) run.limpeza = await encerrar(key);
}
const file = save('08-disco-snapshot', { quando: stamp(), ...run });
console.log(run.texto ?? '(sem saída)');
console.log(`ok=${run.ok}; resultados em ${file}`);
