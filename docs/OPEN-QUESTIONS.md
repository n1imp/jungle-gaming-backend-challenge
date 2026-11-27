# Decisões de escopo e questões abertas — REQ-001

Este documento preserva decisões e dúvidas da Issue #3. As opções são possibilidades para análise; nenhuma opção é selecionada aqui. Decisões de arquitetura cabem ao Tech Lead na fase de arquitetura e permanecem sujeitas à revisão do proprietário.

## Decisões de escopo registradas

| ID | Decisão do Tech Lead | Efeito e limite |
|---|---|---|
| SCP-01 | BRL é a moeda operacional. | Manter modelo multi-moeda e testes de conflito (§6.1). Revisável pelo proprietário. |
| SCP-02 | Autenticação não será implementada neste timebox. | Documentar desenho com IdP externo e ponto de extensão explícito em código futuro; health aberto e identidade do provider validada. Autenticação não pontua (§2). |
| SCP-03 | Double-entry, OpenTelemetry, dashboard e teste de carga são opcionais; priorizar requisitos obrigatórios. | Se adotar carga, seguir §14: `bun run test:load`, ambiente, metodologia, throughput, p50/p95/p99, erros, conflitos e lag. |
| SCP-04 | MikroORM é preferência inicial, não ADR aprovado. | Não fixar emulador SQS, versões de dependências, layout de módulos ou lock nesta Issue (§4). |

## Questões para resolver na fase de arquitetura

| ID | Questão/ambiguidade | Impacto | Opções a avaliar (sem seleção) |
|---|---|---|---|
| Q-01 | REFUND e ROLLBACK diretamente sobre a mesma BET: o enunciado limita reversão por tipo; é preciso preservar correção econômica entre tipos e permitir ROLLBACK de REFUND (§7). | Pode permitir estorno econômico duplicado ou impedir uma reversão admitida pelo contrato. | Definir regra de combinação e elegibilidade de reversões; modelar relação de reversão ou regra de saldo/efeito líquido. |
| Q-02 | Unicidade de identidade externa versus key personalizada: mesmo provider+externalTransactionId com key diferente; mesma key entre providers. | Afeta constraints, conflitos, normalização, resposta original e fonte de verdade idempotente. | Avaliar unicidade por key global ou escopada; unicidade externa composta; política para divergência entre identidades. |
| Q-03 | Replay enquanto PENDING_REFERENCE e após transição: resposta original versus estado atualizado. | Define estabilidade de replay e separação entre comando idempotente e consulta de estado. | Preservar sempre resposta inicial; retornar status corrente; ou separar resposta original da consulta atual. |
| Q-04 | WIN com referência ausente/inválida, referência existente não PROCESSED, referência terminal inválida, self-reference e cadeias; regras de LOSS e referência opcional não estão integralmente especificadas. | Afeta elegibilidade, ordenação, estados e risco de ciclos ou créditos sem base válida. | Definir regras por kind e estado de referência, incluindo self-reference/cadeias; explicitar quando referência é permitida ou ignorada. |
| Q-05 | Zero por kind, escala de entrada (1/2 casas versus formato estrito 2), arredondamento, sinais, magnitude/precisão e canonicalização sem equivalências acidentais. | Afeta validação monetária, hash idempotente e comportamento de negócio. | Definir escala aceita e canonicalização; limites de precisão/magnitude; política para zero e arredondamento sem escolher aqui. |
| Q-06 | Máquina de estados, classificação de FAILED permanente versus REJECTED, failureCodes e mapeamento HTTP. | Afeta resposta ao provider, retries, terminalidade, métricas e testes. | Definir transições completas, catálogo de códigos e tabela de mapeamento consistente; documentar taxonomia e critérios de classificação. |
| Q-07 | Unidade e ordem dos locks, isolamento, tratamento de conflitos, concorrência de abertura e referências, prevenção de deadlocks/lost updates. | Afeta correção sob concorrência, throughput e possibilidade de deadlock. | Comparar lock pessimista, otimista com retry limitado, update condicionado ou combinação; determinar ordenação e retry. |
| Q-08 | Claim/lease ou locks da outbox, crash após publish antes de marcar, destino dos eventos, dedup downstream, ordering, retry/DLQ/visibilidade e TTL/backoff de referência. | Afeta duplicidade, entrega eventual, disputa dos publishers e expiração de referência. | Avaliar mecanismos de claim, chave/eventId de dedup, ordenação e políticas de retry/TTL sem escolher solução. |
| Q-09 | Cursor determinístico, sequência do ledger, reconciliação durante transações concorrentes, enforcement da imutabilidade e constraints SQL. | Afeta paginação estável, auditoria e consistência da leitura de reconciliação. | Definir ordenação/chave de cursor, snapshot/isolamento e enforcement em schema. |
| Q-10 | OPENING: identidade interna e eventos aplicáveis sem colisão com provider, abertura zero e efeito na versão. | Afeta constraints de identidade, auditoria, eventos e semântica de criação de wallet. | Definir namespace/identidade interna, eventos pertinentes e regra de versão para abertura sem crédito. |
| Q-11 | Compatibilidade real Bun/Nest/ORM/emulador SQS, comandos de migration/testes multiprocesso e recursos locais WSL2. | Afeta viabilidade do stack obrigatório e reprodutibilidade local. | Validar combinações de versões/execução e comandos dentro do ambiente disponível antes de fixar escolhas. |
| Q-12 | Mensagens inválidas, mesma inbox identity com hash divergente, ack de PENDING_REFERENCE e coordenação entre worker agendado e redelivery. | Afeta ack/retry, integridade da inbox, conflito e processamento concorrente da referência. | Definir classificação de mensagem inválida, política para hash divergente, ack e coordenação de reprocessamento. |
| Q-13 | Limites de uso de IA no processo seletivo e timebox/prazo não estão definidos no README. | Pode impor condições externas de autoria/uso e limitar escopo ou cronograma. | Proprietário confirma regras externas aplicáveis e prazo, caso existam. |

## Rastreabilidade para a matriz

Critérios dependentes de decisões são identificados na [matriz](ACCEPTANCE-MATRIX.md) com `BLOCKED_BY_DECISION`. As dependências explícitas incluem Q-01 em reversões; Q-03 em replay pendente; Q-06 em status/códigos; Q-08 em TTL, outbox e publishers; e Q-12 em inbox/ack. Outros cenários da matriz podem depender de Q-02, Q-04, Q-05, Q-07, Q-09, Q-10, Q-11 ou Q-13 conforme a decisão que os afeta. A marcação não escolhe comportamento nem altera prioridade.
