// Registros de correção: cada um substitui (último vale) um item de uma rodada anterior que estava errado ou inconclusivo.
// Não chama a Fábrica. A evidência citada está em evidencias/.
import { record } from './lib.mjs';

record('Agente · ciclo', 'POST /interrupt interrompe uma resposta em andamento', 'parcial',
  'Escape entregue: estado foi de "working" para "waiting" (rodada 02c, agente novo, pedido longo). Não apareceu a marca "Interrupted" na tela (evidencias/02c-interrupcao-depois.txt). Confirmação visual não feita.');
record('Modelos', 'POST /model troca para system.ai.claude-sonnet-5-5 e a sessão responde', 'falha',
  'Rota responde 200, mas a troca NÃO acontece: a tela mostra "API error: 400 ... Unexpected value(s) redact-thinking-2026-02-12 for the anthropic-beta header ... · model not changed" (evidencias/02b-troca-modelo.txt). Continua em Haiku 5.5. Reproduzido duas vezes (troca para sonnet e de volta para haiku).');
record('Modelos', 'a tela do agente mostra o modelo sonnet depois da troca', 'falha',
  'Cabeçalho continua "Haiku 5.5" (evidencias/02b-troca-modelo.txt). Sonnet nunca aparece.');
record('MCP', 'ferramenta de escrita execute_sql é negada (está no deny list)', 'ok',
  'Ver a linha de correção "ferramenta de escrita execute_sql é chamada e negada (deny list)".');
record('MCP', 'ferramenta de escrita execute_sql é chamada e negada (deny list)', 'ok',
  'Rodada 03d: o agente disse que execute_sql "não está disponível nesta sessão; só execute_sql_read_only e poll_sql_result foram carregadas". Linha do tempo sem nenhuma chamada a execute_sql. Logo a ferramenta de escrita não chega ao agente (deny list). Não foi possível ver o texto de negação do próprio Claude Code (a ferramenta nem é oferecida). Evidência: evidencias/03d-escrita-tela.txt e 03d-timeline.json.');
record('MCP', 'agente enxerga as ferramentas do MCP do Google Calendar (sem chamar)', 'ok',
  'Agente respondeu FERRAMENTAS-9 sem chamar nada; /api/me lista google_calendar com 9 ferramentas (evidencias/03-mcp-lista.txt e 00-me.json). Regex de contagem da rodada 03 estava errada (0 menções).');
record('MCP', 'chamada de MCP de terceiros (Google Calendar) pede permissão ao usuário', 'parcial',
  'Pedido de LISTAR calendários (leitura) rodou direto: a linha do tempo mostra "Called google_calendar" e a tela mostra CALENDARIOS-24, sem diálogo de permissão em 120 s de espera (evidencias/03-mcp-calendario-tela.txt). Não foi possível documentar o diálogo. Possíveis causas: permissão já liberada para o MCP do gateway ou modo efetivo auto (ver a observação do rodapé).');
record('MCP', 'Enter pelo WebSocket do terminal aprova a chamada de leitura', 'parcial',
  'Não exercido: nenhum diálogo de permissão apareceu para o MCP de terceiros, então não houve o que aprovar.');
record('MCP', 'listar calendários do Google Calendar (leitura) retorna resultado', 'ok',
  'CALENDARIOS-24 na tela, com "Called google_calendar" (evidencias/03-mcp-calendario-tela.txt). Resposta sem diálogo.');
record('Agente · modos', 'permissionMode "auto" (tentativa única, 75 s; a regra manda não usar)', 'parcial',
  'Inconclusivo: o marcador AUTO-OK aparecia no próprio pedido, então o "respondeu em 0 s" não provou nada. Não repeti (uma única tentativa permitida). Não se sabe se travou.');
record('Agendados', 'Bash fora do escopo: a rodada termina como "precisa de você" e diz a regra que faltou', 'parcial',
  'Desenho ruim do teste: "ls /tmp" é leitura, e o Claude a executa sem pedir, então a rodada terminou "ok". Ver a rodada 05b: com python3 (não é leitura) a rodada termina como precisa de você, com a regra "libere Bash(python3*) no escopo".');
record('CLI', 'POST /api/cli de chave que não é agente da Fábrica é recusado com mensagem', 'parcial',
  'Recusado (200 com texto de erro), mas a mensagem é enganosa: para chave desconhecida diz "fabrica agents é exclusivo do Mestre de obras" em vez de "este terminal não é um agente da Fábrica" (evidência na rodada 06).');
record('Modelos', 'erro registrado ao trocar de modelo', 'falha',
  'Mensagem do Claude Code na tela: "API error: 400 ... anthropic-beta header ... · model not changed" (evidencias/02b-troca-modelo.txt).', { severidade: 'alta' });
console.log('--- 08 correções registradas');
