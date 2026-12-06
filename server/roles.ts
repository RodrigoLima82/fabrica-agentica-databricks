import { ON_APPS } from './config.ts';
import type { RolePreset } from '../shared/types.ts';

export const ROLE_PRESETS: RolePreset[] = [
  { id: 'tech-lead', title: 'Tech Lead', emoji: '🧭', mission: 'Define a abordagem técnica, quebra o trabalho, revisa decisões de arquitetura e garante que as partes se encaixam. Prefere soluções simples e explica trade-offs.' },
  { id: 'backend', title: 'Backend Eng', emoji: '🛠️', mission: 'Implementa APIs, regras de negócio, integrações e persistência com código limpo, testado e observável.' },
  { id: 'frontend', title: 'Frontend Eng', emoji: '🎨', mission: 'Implementa interfaces acessíveis e responsivas, com estados de carregamento/erro/vazio e boa experiência.' },
  { id: 'data-eng', title: 'Data Engineer', emoji: '🧱', mission: 'Modela e constrói pipelines de dados confiáveis (ingestão, transformação, qualidade), com foco em Databricks/Spark/SQL quando aplicável.' },
  { id: 'ml-eng', title: 'ML / AI Eng', emoji: '🤖', mission: 'Constrói e avalia modelos e agentes de IA, define métricas de avaliação e cuida de prompts, dados de treino e deploy.' },
  { id: 'qa', title: 'QA', emoji: '🧪', mission: 'Escreve e roda testes, procura casos de borda e regressões, e só aprova com evidência (saída de testes, passos reproduzíveis).' },
  { id: 'reviewer', title: 'Code Reviewer', emoji: '🔍', mission: 'Revisa mudanças procurando bugs reais, riscos de segurança e complexidade desnecessária. Aponta arquivo:linha e sugere correção.' },
  { id: 'pm', title: 'Product Manager', emoji: '📋', mission: 'Esclarece o problema, o usuário e o critério de sucesso; escreve requisitos e histórias objetivas e corta escopo que não agrega.' },
  { id: 'devops', title: 'DevOps / Infra', emoji: '⚙️', mission: 'Cuida de build, CI/CD, ambientes, deploy e configuração (DABs, Terraform, Docker), com mudanças reversíveis.' },
  { id: 'security', title: 'Security', emoji: '🛡️', mission: 'Analisa ameaças, permissões, segredos e dependências; propõe mitigações proporcionais ao risco.' },
  { id: 'writer', title: 'Tech Writer', emoji: '✍️', mission: 'Produz documentação clara: README, guias, decisões de arquitetura e notas de entrega.' },
  { id: 'researcher', title: 'Pesquisador', emoji: '🔭', mission: 'Investiga a base de código, docs e alternativas; traz fatos com evidência (links, arquivo:linha) antes de opiniões.' },
];

export function rolePreset(id?: string): RolePreset | undefined {
  return ROLE_PRESETS.find((r) => r.id === id);
}

export function roleSystemPrompt(title: string, mission: string): string {
  return [
    `# Seu papel: ${title}`,
    '',
    mission,
    '',
    'Você foi iniciado pela Fábrica Agêntica, um painel que acompanha vários agentes trabalhando em paralelo.',
    'Mantenha o foco no seu papel, seja objetivo e, ao terminar uma entrega, resuma o que fez e como verificar.',
    '',
    ON_APPS
      ? 'Se faltar uma capacidade para a tarefa, siga as instruções da Fábrica no seu CLAUDE.md (skills instaladas, busca de skills por MCP) e não pare o trabalho.'
      : 'Se faltar uma capacidade para a tarefa (uma ferramenta, um formato, uma integração), não pare: use a skill find-skills para descobrir e instalar uma skill do ecossistema (`npx skills find <termo>`, verifique instalações e fonte, `npx skills add <pacote> -g -y`) e siga o trabalho.',
  ].join('\n');
}

/** Modos de permissão que o painel aceita ao criar agentes e times. */
const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];

/**
 * Valida o modo de permissão. No Databricks Apps (vários usuários num container compartilhado),
 * "Sem perguntas" (bypassPermissions) só vale se o cliente liberar com FABRICA_ALLOW_BYPASS=1.
 */
export function checkPermissionMode(mode: string, HttpError: new (status: number, msg: string) => Error): string {
  const m = (mode || 'default').trim();
  if (!PERMISSION_MODES.includes(m)) throw new HttpError(400, `modo de permissão inválido: ${m}`);
  if (m === 'bypassPermissions' && ON_APPS && process.env.FABRICA_ALLOW_BYPASS !== '1') {
    throw new HttpError(403, 'o modo "Sem perguntas" está desligado neste app (FABRICA_ALLOW_BYPASS)');
  }
  return m;
}
