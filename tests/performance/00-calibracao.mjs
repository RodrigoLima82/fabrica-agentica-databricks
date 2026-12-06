// Calibração: um agente haiku. Sem argumento: "2+2" (regex de resposta). Com "monitor": o comando de medição
// do container (regex no feed, aprovação de permissão pelo terminal). Imprime tela e feed. Limpa sempre.
// Uso: node tests/performance/00-calibracao.mjs [monitor]
import { criarAgente, esperarTela, esperarFeed, limparTudo, tela, feedUltimoTexto, resposta, sleep, PREFIX, MONITOR_PROMPT, MONITOR_OK } from './lib.mjs';

const modo = process.argv[2] === 'monitor' ? 'monitor' : 'soma';
const name = `${PREFIX}calib-${modo}-${Date.now().toString(36)}`;
try {
  const t0 = performance.now();
  const c = await criarAgente({ name, prompt: modo === 'monitor' ? MONITOR_PROMPT : 'Quanto é 2+2? Responda só o número.' });
  console.log(`criado em ${Math.round(c.createMs)} ms`);
  const r =
    modo === 'monitor'
      ? await esperarFeed(c.key, MONITOR_OK, { t0, timeoutMs: 200_000 })
      : await esperarTela(c.key, resposta('4'), { t0, timeoutMs: 150_000 });
  console.log(`${modo}: ok=${r.ok} em ${Math.round(r.ms)} ms, polls=${r.polls}, aprovações=${r.aprovacoes}`);
  console.log('--- tela (últimas 40 linhas) ---');
  console.log((await tela(c.key)).split('\n').filter((l) => l.trim()).slice(-40).join('\n'));
  console.log('--- último say do feed ---');
  console.log(await feedUltimoTexto(c.key));
  await sleep(300);
} finally {
  console.log('--- limpeza ---', JSON.stringify(await limparTudo()));
}
