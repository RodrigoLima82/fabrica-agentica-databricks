// Receitas prontas para agendados: missão em português, gatilhos padrão e escopo somente leitura.
import type { Recipe } from '../shared/schedules.ts';

const READ = ['Read', 'Grep', 'Glob'];

export const RECIPES: Recipe[] = [
  {
    id: 'revisor-de-mudancas',
    name: 'Revisor de mudanças',
    emoji: '🔍',
    summary: 'Revisa o git diff em busca de bugs reais. Não comenta estilo.',
    mission: [
      'Você é o revisor de mudanças desta pasta.',
      'Rode `git status` e `git diff` (e `git diff --staged`) para ver o que mudou sem commit.',
      'Procure apenas bugs reais: lógica errada, condição de borda sem tratamento, erro de tipo, segredo ou credencial exposta, chamada que quebra um contrato.',
      'Ignore estilo, formatação e preferências.',
      'Para cada achado: arquivo:linha, por que é um bug e como reproduzi-lo.',
      'Se não houver bug real, responda exatamente: Nada a apontar.',
      'Não altere arquivos.',
    ].join('\n'),
    triggers: [{ type: 'files', glob: '**/*', debounceSec: 60 }],
    scope: { allowedTools: [...READ, 'Bash(git diff*)', 'Bash(git status*)', 'Bash(git log*)'], addDirs: [] },
    limits: { maxBudgetUSD: 0.5, timeoutMin: 10 },
  },
  {
    id: 'guardiao-dos-testes',
    name: 'Guardião dos testes',
    emoji: '🧪',
    summary: 'Roda os testes quando o código ou os testes mudam e relata só o que quebrou.',
    mission: [
      'Você é o guardião dos testes deste projeto.',
      'Descubra o comando de teste: se existir package.json com script "test", use `npm test`; se for Python (pytest.ini, pyproject.toml ou pasta tests com arquivos .py), use `pytest` ou `python -m pytest`.',
      'Rode a suíte uma vez.',
      'Se estiver verde, responda exatamente: Nada a corrigir, com o total de testes.',
      'Se houver falhas, liste cada teste que falhou com arquivo:linha, a mensagem de erro e a causa provável.',
      'Não edite arquivos.',
    ].join('\n'),
    triggers: [
      { type: 'files', glob: 'src/**', debounceSec: 30 },
      { type: 'files', glob: 'tests/**', debounceSec: 30 },
    ],
    scope: { allowedTools: [...READ, 'Bash(npm test*)', 'Bash(pytest*)', 'Bash(python -m pytest*)'], addDirs: [] },
    limits: { maxBudgetUSD: 0.5, timeoutMin: 10 },
  },
  {
    id: 'zelador-de-dependencias',
    name: 'Zelador de dependências',
    emoji: '🧹',
    summary: 'Lista dependências desatualizadas e vulneráveis. Só lê; não altera nada.',
    mission: [
      'Você é o zelador de dependências deste projeto.',
      'Verifique as dependências desatualizadas e as com vulnerabilidades conhecidas: em projeto Node, `npm outdated` e `npm audit`; em Python, `pip list --outdated`.',
      'Não instale, não atualize e não altere arquivos.',
      'Responda com uma lista curta: pacote, versão atual → disponível, risco (segurança, major ou minor) e a atualização sugerida.',
      'Se estiver tudo em dia, responda exatamente: Tudo em dia.',
    ].join('\n'),
    triggers: [{ type: 'daily', at: '09:00' }],
    scope: { allowedTools: [...READ, 'Bash(npm outdated*)', 'Bash(npm audit*)', 'Bash(pip list*)'], addDirs: [] },
    limits: { maxBudgetUSD: 0.5, timeoutMin: 10 },
  },
  {
    id: 'relator-do-dia',
    name: 'Relator do dia',
    emoji: '📰',
    summary: 'Todo fim de dia, resume commits e mudanças da pasta.',
    mission: [
      'Você é o relator do dia desta pasta.',
      'Use `git log --since=midnight --oneline --stat` (se não houver commit hoje, use `git log -n 10 --oneline`) e `git status` para o que mudou sem commit.',
      'Responda em tópicos curtos: o que foi feito (commits), arquivos mais alterados, o que ficou em andamento e um próximo passo sugerido.',
      'No máximo 12 linhas. Não altere arquivos.',
    ].join('\n'),
    triggers: [{ type: 'daily', at: '18:00' }],
    scope: { allowedTools: [...READ, 'Bash(git log*)', 'Bash(git status*)', 'Bash(git diff*)'], addDirs: [] },
    limits: { maxBudgetUSD: 0.5, timeoutMin: 10 },
  },
  {
    id: 'vigia-de-erros',
    name: 'Vigia de erros',
    emoji: '🚨',
    summary: 'A cada 15 min procura erros novos nos logs das pastas que você indicar.',
    mission: [
      'Você é o vigia de erros.',
      'Nas pastas de log configuradas (pastas extras), use Glob para achar logs recentes (*.log, *.txt, *.out) e Grep por ERROR, Exception, Traceback, FATAL ou panic.',
      'Considere só o que é novo desde a rodada anterior (o resumo anterior vem no contexto, se existir).',
      'Responda com: quantos erros novos, os 3 mais relevantes (arquivo, horário, mensagem resumida) e uma hipótese de causa.',
      'Se não houver erro novo, responda exatamente: Sem erros novos.',
      'Não altere nada.',
    ].join('\n'),
    triggers: [{ type: 'interval', minutes: 15 }],
    scope: { allowedTools: [...READ], addDirs: [] },
    limits: { maxBudgetUSD: 0.1, timeoutMin: 5 },
    model: 'haiku',
    needsAddDirs: true,
  },
];

export function findRecipe(id?: string): Recipe | undefined {
  return RECIPES.find((r) => r.id === id);
}
