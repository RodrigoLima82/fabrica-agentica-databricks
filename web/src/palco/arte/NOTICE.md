# Módulo de arte

Esta pasta é uma adaptação do módulo de arte procedural do [Habblaud](https://github.com/marmottajr/habblaud)
(commit `5ea66ed`), distribuído sob a licença MIT. O texto original da licença está em [LICENSE](LICENSE).

O que veio de lá:

- `api.ts`, `index.ts`, `dynamic.ts`, `icons.ts`, `pixelfont.ts`, `seasonal.ts`, `theme.ts` e as pastas
  `core/`, `character/`, `furniture/` e `surfaces/`: geração dos personagens, móveis, pisos, paredes e telas.
- `shared/`: sorteio de aparência e hash (no Habblaud ficam em `shared/` na raiz do repositório).
- `mundo/daylight.ts`, `mundo/props.ts`, `mundo/grid.ts` e `mundo/astar.ts`: ciclo dia/noite, árvores e
  carros, grade de caminhada e A*.

O que mudou: só os caminhos dos imports, um `i18n.ts` mínimo (a Fábrica só fala português) e os tipos
`DaylightMode` e `ExteriorProp`, que passaram a ser declarados aqui. O layout do prédio, a simulação e o
desenho do Chão de Fábrica (`../mapa.ts`, `../sim.ts`, `../desenho.ts`) são da Fábrica.
