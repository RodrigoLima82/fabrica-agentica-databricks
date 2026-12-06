// MCP databricks-sql pelo agente (haiku). Três pedidos de SELECT 1 pela ferramenta execute_sql_read_only
// (pré-aprovada na configuração do container), todos depois de uma sessão já aquecida com "2+2": o pedido
// inicial entrava antes de o MCP terminar de conectar. Cada resposta tem rótulo próprio. Se o primeiro pedido
// falhar, a tela com o status do MCP (/mcp) vai para o resultado.
// Uso: node tests/performance/05-mcp-sql.mjs
import { criarAgente, esperarTela, enviarPrompt, encerrar, tela, sleep, save, ms, stamp, PREFIX, MODEL, resposta } from './lib.mjs';

const PEDIDOS = [
  {
    rotulo: 'SQL 1º pedido (sessão já aquecida)',
    texto: 'Use a ferramenta execute_sql_read_only do MCP databricks-sql para executar exatamente: SELECT 1 AS perf. Depois responda só com: resultado=<valor da coluna perf>',
    resposta: /[●⏺]\s*resultado=1\b/,
  },
  {
    rotulo: 'SQL 2º pedido (mesmo agente)',
    texto: 'De novo, sem mudar nada: use execute_sql_read_only do MCP databricks-sql para executar SELECT 1 AS perf. Responda só com: repetido=<valor>',
    resposta: /[●⏺]\s*repetido=1\b/,
  },
  {
    rotulo: 'SQL 3º pedido',
    texto: 'Mais uma vez: execute_sql_read_only do MCP databricks-sql, SELECT 1 AS perf. Responda só com: terceiro=<valor>',
    resposta: /[●⏺]\s*terceiro=1\b/,
  },
];
// Linha de chamada de ferramenta do MCP na tela ("  Called databricks-sql"), não o texto do pedido.
const CHAMADA_MCP = /^\s*(Called|●|⏺)\s*(databricks-sql|execute_sql_read_only)\b/m;

const name = `${PREFIX}sql-${Date.now().toString(36)}`;
const run = { modelo: MODEL, pedidos: [] };
let key = null;
try {
  const c = await criarAgente({ name, prompt: 'Quanto é 2+2? Responda só o número.' });
  key = c.key;
  run.criarMs = c.createMs;
  const aquece = await esperarTela(key, resposta('4'), { timeoutMs: 120_000 });
  run.aquecimentoMs = aquece.ms;
  if (!aquece.ok) throw new Error('sessão não respondeu ao aquecimento');
  for (const p of PEDIDOS) {
    const t = performance.now();
    const postMs = await enviarPrompt(key, p.texto);
    const r = await esperarTela(key, p.resposta, { t0: t, timeoutMs: 150_000 });
    const usouMcp = CHAMADA_MCP.test(r.tela);
    run.pedidos.push({ rotulo: p.rotulo, postMs, respostaMs: r.ms, ok: r.ok, aprovacoes: r.aprovacoes, usouMcp, avisos: r.avisos });
    console.log(`${p.rotulo}: ok=${r.ok} em ${(r.ms / 1000).toFixed(1)} s, chamada ao MCP na tela=${usouMcp}, aprovações=${r.aprovacoes}`);
    if (!r.ok) {
      // Diagnóstico: o que a sessão enxerga do MCP.
      await enviarPrompt(key, '/mcp');
      await sleep(4000);
      run.statusMcp = (await tela(key)).split('\n').filter((l) => l.trim()).slice(-25).join('\n');
      break;
    }
  }
  run.telaFinal = (await tela(key)).split('\n').filter((l) => l.trim()).slice(-14).join('\n');
} catch (e) {
  run.erro = e.message;
  console.log(`ERRO: ${e.message}`);
} finally {
  if (key) run.limpeza = await encerrar(key);
}
const file = save('05-mcp-sql', { quando: stamp(), ...run });
console.log(`criar agente ${ms(run.criarMs)} ms, aquecimento ${ms(run.aquecimentoMs)} ms; resultados em ${file}`);
