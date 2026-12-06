# Fábrica Agêntica — Roadmap

Referência de produto: <https://maestro.moriarty.com.br/> (Windows). Aqui é a versão **Mac**, local, sobre tmux + cmux + Claude Code.
Legenda: ✅ feito · 🟡 parcial · 🔜 próxima onda · 🗓️ depois · ⛔ não se aplica ao Mac / fora de escopo

## Já entregue (v0.1)

| Feature | Status | Como ficou aqui |
|---|---|---|
| Monitorar todas as sessões do Claude Code do Mac | ✅ | `~/.claude/sessions` + transcripts + hooks globais (instalados com backup) |
| Estados trabalhando / esperando / precisa de você / parado / encerrado | ✅ | hooks (tempo real) > registro > transcript > leitura da tela (tmux) |
| Aviso do sistema quando alguém precisa de você | ✅ | notificação do macOS (osascript) |
| Avisos que somem sozinhos | ✅ | aba Alertas: precisa de você, travado, esperando há muito, morreu, custo |
| Timeline / logs ao vivo | 🟡 | Timeline com filtros por tipo e agente (sem regex/agrupamento ×N ainda) |
| Criar agente (papel, modelo, permissões, prompt) | ✅ | sessão tmux `-L fabrica`, terminal interativo no navegador |
| Abrir no cmux / focar sessão do cmux | ✅ | `cmux workspace create --command "tmux attach"` / `workspace select` |
| Times estilo `/team` (planejar → aprovar → um agente por papel) | ✅ | planner `claude -p --json-schema`, backlog com dependências, CLI `fabrica`, desafio + síntese |
| **Palco** (aqui: Chão de Fábrica) pixel-art | ✅ | prédio top-down 3/4 com arte procedural (módulo de arte do Habblaud, MIT): salas por projeto/time com ilhas de mesas e quadro kanban do time, corredores, Recepção (sino), Reunião, Copa e descanso, Servidores; rua com carros, dia/noite pela hora do Mac, caminhos por A* |
| Anima só com evento real | ✅ | quem trabalha digita; precisa de você → toca o sino; parado → Descanso; desafio → Reunião |
| Cartão do personagem (papel, modelo, última fala, ações) | ✅ | Ir ao terminal, Abrir a conversa, Seguir, Avatar…, Pedir…, Pausar; duplo clique → terminal |
| Personagem até personagem = pedido em nome dele | ✅ | arrastar no Chão de Fábrica |
| Voltar no tempo (última hora) | 🟡 | estados e falas por agente com play/slider (sem trajetos/“quem falou com quem” ainda) |
| Reduzir movimento / vista Lista | ✅ | respeita `prefers-reduced-motion`; vista Lista |
| Avatar por personagem | ✅ | camisa/cabelo/pele, salvo no navegador |
| Mestre de obras distribui o trabalho | ✅ | Agente Claude dedicado (`~/.fabrica/mestre`) com `fabrica agents/read/send/wait/spawn/teams`; o personagem de capacete leva cada pedido até a mesa |
| Sino para chamar o Mestre · Falar com a sala | ✅ | sino da Recepção, clique no Mestre, placa da sala ou ⌘K → painel de conversa |
| Conversa com qualquer agente | ✅ | aba Conversa em formato de chat (markdown) + caixa de envio; sessões do cmux recebem prompt via `cmux paste --submit` (recusa se houver rascunho/diálogo), Tela ao vivo via `cmux read-screen`, Interromper e Encerrar (`/exit`) |
| Apelido por agente | ✅ | aparece em todo o painel e o Mestre entende o apelido |
| Esperando você → toca o sino | ✅ | fila na Recepção (precisa de você na frente); opção "esperando → sino" |
| Pedido entre agentes leva o balão até a mesa | ✅ | `fabrica msg` de um papel faz o personagem ir até o colega |
| Quem encerra sai andando | ✅ | anda até a saída do corredor |
| Chips de estado destacam no mapa | ✅ | contorno pulsante; os outros ficam apagados |
| **Residente** (Hoje · Avisos · Diário) | ✅ | resumo por IA desde a última visita + próximos passos, Ignorar/Resolvidos, diário de ações, teto de gasto do dia (US$ 10 padrão) — ⌘⇧Espaço |
| **Agentes agendados + Receitas** | ✅ | missão, escopo (`--allowedTools`), gatilhos (horário, intervalo, arquivos, agente parou, Rodar agora), limite de custo/tempo, Quadro dos agentes; 5 receitas prontas |

## 🔜 Onda 2 — O Mestre (o "Maestro" daqui) e o Residente

| Feature | Plano |
|---|---|
| Pedidos entre agentes animados | Balão viaja até a mesa do destinatário (`fabrica msg`) |
| **Residente** (painel de fundo) | Painel lateral com abas Hoje · Avisos · Conversa · Diário; atalho global |
| Hoje: "o que aconteceu enquanto você estava fora" | Resumo por `claude -p` dos eventos desde a última visita + próximos passos |
| Responde só o que é seguro | Prompts de permissão de baixo risco (ler, rodar testes) aprovados sozinhos; o resto vira aviso com resposta pronta |
| Mostra o plano antes | Pedidos com passo irreversível (push, apagar, deploy) viram cartão de plano: Executar · Ajustar · Cancelar |
| Barreiras + diário + teto de gasto | Bloqueios fixos (Keychain/senhas/banco), diário de ações com Desfazer onde der, teto US$/dia |
| Limite da conta chegando | Projeção pelo ritmo de custo/uso dos últimos 30 min |

## 🗓️ Onda 3 — Trabalho que anda sozinho

| Feature | Plano |
|---|---|
| Agente agendado (missão, escopo, gatilhos) | Rodadas headless `claude -p` com `--max-budget-usd`, limite de turnos/tempo |
| Gatilhos | horário (cron), arquivos mudados (glob), terminal parou, cartão entrou em Fazendo, Rodar agora |
| Escopo que vale | `--allowedTools`/`--add-dir` gerados do escopo; o que passar vira "precisa de você" com a regra exata |
| Receitas prontas | Revisor de mudanças, Guardião dos testes, Zelador de dependências, Relator do dia, Vigia de erros |
| Quadro dos agentes | Nota com o resumo de cada rodada |
| Quadro de Tarefas global | A fazer · Fazendo · Feito; arrastar post-it até um personagem = pedido |
| Partitura | Etapas encadeadas entre agentes existentes (implementar → revisar → testar) |

## 🗓️ Onda 4 — Workspace e andares

| Feature | Plano |
|---|---|
| Workspace com canvas | Terminais lado a lado com abas coloridas pelo estado, notas, browser embutido |
| Contexto entre nós | Arrastar terminal até nota/terminal para passar contexto |
| Andares (git worktree) | Pasta + branch por andar, Pousar (merge no Térreo com aviso de conflito), abrir/acompanhar PR com `gh` |
| Vista Prédio | Um andar por workspace; tema Sala de concerto; decoração arrastável |
| Conversas para sempre | Cópia incremental dos transcripts com busca, Retomar (`claude --resume`) e ramificação |
| Contas e uso | Custo por agente/time/dia; limites e renovação |
| Retomada | Ao reiniciar o servidor, sessões tmux continuam vivas (já acontece) e reaparecem |

## 🗓️ Onda 5 — Integrações

| Feature | Plano |
|---|---|
| Fluxos (automações em cadeia) | Canvas de passos: pedir a um agente, rodar agente, se/laço, HTTP, webhook, código, Claude |
| Conectores | Slack, GitHub, Jira, Confluence via MCP já configurados no Claude Code |
| Bancos | Começando por **Databricks SQL** (warehouses dos seus perfis) + SQLite/Postgres locais; produção somente leitura |
| Editor e Git | Diff do que o agente acabou de mudar, stage por trecho, commit com Desfazer |
| Logs | regex, agrupamento ×N, mascarar segredos |
| Remoto | Acesso pelo celular via Tailscale com senha própria |
| Usar o computador | Via `cmux-cua` (já instalado), em segundo plano |

## ⛔ Não se aplica

Instalador/SmartScreen/Windows Hello, RDP e adb (Windows/Android), WSL. Google Drive sync fica como opcional bem depois.
