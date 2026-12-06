// Rede de segurança: encerra e esquece todo agente com o prefixo perf-teste- (e só esses).
// Uso: node tests/performance/99-limpeza.mjs
import { limparTudo, req, PREFIX } from './lib.mjs';

const antes = await req('GET', '/api/agents');
const meus = (Array.isArray(antes.data) ? antes.data : []).filter((a) => String(a.key).startsWith(PREFIX));
console.log(`agentes com o prefixo ${PREFIX} antes: ${meus.length} (de ${Array.isArray(antes.data) ? antes.data.length : '?'} na Fábrica)`);
const feitos = await limparTudo();
console.log(JSON.stringify(feitos));
const depois = await req('GET', '/api/agents');
const restam = (Array.isArray(depois.data) ? depois.data : []).filter((a) => String(a.key).startsWith(PREFIX));
console.log(`restaram com o prefixo: ${restam.length}`);
