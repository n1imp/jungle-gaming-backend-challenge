# Decisões de escopo e questões abertas — REQ-001

Este documento preserva decisões e dúvidas da Issue #3. As opções são possibilidades para análise; nenhuma opção é selecionada aqui. Decisões de arquitetura cabem ao Tech Lead na fase de arquitetura e permanecem sujeitas à revisão do proprietário.

## Decisões de escopo registradas

| ID | Decisão do Tech Lead | Efeito e limite |
|---|---|---|
| SCP-01 | BRL é a moeda operacional. | Manter modelo multi-moeda e testes de conflito (§6.1). Revisável pelo proprietário. |
| SCP-02 | Autenticação não será implementada neste timebox. | Documentar desenho com IdP externo e ponto de extensão explícito em código futuro; health aberto e identidade do provider validada. Autenticação não pontua (§2). |
| SCP-03 | Double-entry, OpenTelemetry, dashboard e teste de carga são opcionais; priorizar requisitos obrigatórios. | Se adotar carga, seguir §14: `bun run test:load`, ambiente, metodologia, throughput, p50/p95/p99, erros, conflitos e lag. |
| SCP-04 | MikroORM é preferência inicial, não ADR aprovado. | Não fixar emulador SQS, versões de dependências, layout de módulos ou lock nesta Issue (§4). |

## Questões preservadas e status após REQ-002

Os IDs, textos históricos, impactos e opções abaixo foram preservados da REQ-001. A coluna de status registra a decisão de domínio da [Issue #5](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/5); “resolvida” limita-se à semântica indicada e não encerra decisões de arquitetura/contrato.

| ID | Questão/ambiguidade | Impacto | Opções a avaliar (sem seleção) | Status REQ-002 |
|---|---|---|---|---|
| Q-01 | REFUND e ROLLBACK diretamente sobre a mesma BET: o enunciado limita reversão por tipo; é preciso preservar correção econômica entre tipos e permitir ROLLBACK de REFUND (§7). | Pode permitir estorno econômico duplicado ou impedir uma reversão admitida pelo contrato. | Definir regra de combinação e elegibilidade de reversões; modelar relação de reversão ou regra de saldo/efeito líquido.  | Resolvida em [DOMAIN-RULES.md](DOMAIN-RULES.md) |
| Q-02 | Unicidade de identidade externa versus key personalizada: mesmo provider+externalTransactionId com key diferente; mesma key entre providers. | Afeta constraints, conflitos, normalização, resposta original e fonte de verdade idempotente. | Avaliar unicidade por key global ou escopada; unicidade externa composta; política para divergência entre identidades.  | Aberta |
| Q-03 | Replay enquanto PENDING_REFERENCE e após transição: resposta original versus estado atualizado. | Define estabilidade de replay e separação entre comando idempotente e consulta de estado. | Preservar sempre resposta inicial; retornar status corrente; ou separar resposta original da consulta atual.  | Aberta |
| Q-04 | WIN com referência ausente/inválida, referência existente não PROCESSED, referência terminal inválida, self-reference e cadeias; regras de LOSS e referência opcional não estão integralmente especificadas. | Afeta elegibilidade, ordenação, estados e risco de ciclos ou créditos sem base válida. | Definir regras por kind e estado de referência, incluindo self-reference/cadeias; explicitar quando referência é permitida ou ignorada.  | Resolvida em [DOMAIN-RULES.md](DOMAIN-RULES.md) |
| Q-05 | Zero por kind, escala de entrada (1/2 casas versus formato estrito 2), arredondamento, sinais, magnitude/precisão e canonicalização sem equivalências acidentais. | Afeta validação monetária, hash idempotente e comportamento de negócio. | Definir escala aceita e canonicalização; limites de precisão/magnitude; política para zero e arredondamento sem escolher aqui.  | Resolvida em [DOMAIN-RULES.md](DOMAIN-RULES.md) |
| Q-06 | Máquina de estados, classificação de FAILED permanente versus REJECTED, failureCodes e mapeamento HTTP. | Afeta resposta ao provider, retries, terminalidade, métricas e testes. | Definir transições completas, catálogo de códigos e tabela de mapeamento consistente; documentar taxonomia e critérios de classificação.  | Resolvida em [DOMAIN-RULES.md](DOMAIN-RULES.md) |
| Q-07 | Unidade e ordem dos locks, isolamento, tratamento de conflitos, concorrência de abertura e referências, prevenção de deadlocks/lost updates. | Afeta correção sob concorrência, throughput e possibilidade de deadlock. | Comparar lock pessimista, otimista com retry limitado, update condicionado ou combinação; determinar ordenação e retry.  | Aberta |
| Q-08 | Claim/lease ou locks da outbox, crash após publish antes de marcar, destino dos eventos, dedup downstream, ordering, retry/DLQ/visibilidade e TTL/backoff de referência. | Afeta duplicidade, entrega eventual, disputa dos publishers e expiração de referência. | Avaliar mecanismos de claim, chave/eventId de dedup, ordenação e políticas de retry/TTL sem escolher solução.  | Aberta |
| Q-09 | Cursor determinístico, sequência do ledger, reconciliação durante transações concorrentes, enforcement da imutabilidade e constraints SQL. | Afeta paginação estável, auditoria e consistência da leitura de reconciliação. | Definir ordenação/chave de cursor, snapshot/isolamento e enforcement em schema.  | Aberta |
| Q-10 | OPENING: identidade interna e eventos aplicáveis sem colisão com provider, abertura zero e efeito na versão. | Afeta constraints de identidade, auditoria, eventos e semântica de criação de wallet. | Definir namespace/identidade interna, eventos pertinentes e regra de versão para abertura sem crédito.  | Resolvida em [DOMAIN-RULES.md](DOMAIN-RULES.md) |
| Q-11 | Compatibilidade real Bun/Nest/ORM/emulador SQS, comandos de migration/testes multiprocesso e recursos locais WSL2. | Afeta viabilidade do stack obrigatório e reprodutibilidade local. | Validar combinações de versões/execução e comandos dentro do ambiente disponível antes de fixar escolhas.  | Aberta |
| Q-12 | Mensagens inválidas, mesma inbox identity com hash divergente, ack de PENDING_REFERENCE e coordenação entre worker agendado e redelivery. | Afeta ack/retry, integridade da inbox, conflito e processamento concorrente da referência. | Definir classificação de mensagem inválida, política para hash divergente, ack e coordenação de reprocessamento.  | Aberta |
| Q-13 | Limites de uso de IA no processo seletivo e timebox/prazo não estão definidos no README. | Pode impor condições externas de autoria/uso e limitar escopo ou cronograma. | Proprietário confirma regras externas aplicáveis e prazo, caso existam.  | Aberta |

## Rastreabilidade para a matriz

No estado da matriz anterior à ARC-004, critérios dependentes de decisões são identificados com `BLOCKED_BY_DECISION`. Q-01/04/05/06/10 foram resolvidas no nível de domínio em [DOMAIN-RULES.md](DOMAIN-RULES.md); detalhes técnicos ficam nas questões/ADRs pertinentes. Replay idempotente constava como bloqueio histórico; o estado posterior de Q-02/03/07 e os bloqueios de entrega ainda vigentes em TTL/outbox/publishers e inbox/ack estão registrados abaixo. A matriz remove o bloqueio somente quando todas as dependências do cenário estão resolvidas; isso não é evidência de implementação.

## Registro histórico de ARC-003 e status integrado de Q-09

O histórico da coluna `Status REQ-002` acima foi preservado. A Issue [#13 (ARC-003)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/13) propôs resolver Q-09 no nível de desenho: sequência monotônica local `wallet_version`, cursor keyset descendente com high-water mark e limites, reconciliação em snapshot `REPEATABLE READ READ ONLY` e proteção append-only planejada do ledger. O proprietário aprovou e integrou essa decisão na main no commit `8d8a134`; ela permanece uma decisão de desenho, sem afirmar implementação, DDL executável, compatibilidade ou evidência de banco. Envelope/encoding ficam ARC-006 e verificação futura Q-11/ARC-007. Especificação em [PERSISTENCE.md](PERSISTENCE.md) e [ADR 0003](adr/0003-postgresql-integrity-and-ledger-order.md).

Q-02, Q-03, Q-07, Q-08, Q-11, Q-12 e Q-13 permanecem abertas no estado imediatamente após ARC-003. Q-01/04/05/06/10 continuam resolvidas no escopo histórico de REQ-002. Esse registro histórico não é sobrescrito pela ARC-004; o status posterior segue abaixo.

## Histórico de status após ARC-004 — antes da integração

Na revisão anterior à integração, a Issue [#15 (ARC-004)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/15) propunha decisões no nível de desenho para Q-02 (key por provider, identidade externa separada, tabela explícita de conflitos), Q-03 (snapshot inicial imutável no replay do POST e snapshot terminal separado para status) e Q-07 (`READ COMMITTED`, `FOR NO KEY UPDATE`, ordem de locks e retry limitado). Ack, deduplicação inbox e coordenação de entrega continuavam em Q-08/Q-12. O estado atual integrado é registrado abaixo; este histórico permanece para rastreabilidade.

Q-08, Q-11, Q-12 e Q-13 continuam abertas. Q-09 está aprovada e integrada no nível de desenho pela ARC-003/P9; isso não afirma implementação. Q-01/04/05/06/10 permanecem resolvidas no escopo histórico de REQ-002. A [matriz](ACCEPTANCE-MATRIX.md) retira bloqueio decisório apenas de critérios cujas dependências de desenho foram resolvidas; status de implementação permanece `NOT_IMPLEMENTED`, nunca `PASS`.

## Status após integração ARC-004 e proposta ARC-005

A ARC-004 foi integrada e validada na `main` no commit `41f1d7f300bb888e516082281f86cb6bc47a06b5` (PR #16; Issue #15 concluída). Q-02 (key por provider, identidade externa e conflitos), Q-03 (snapshot inicial imutável e resultado terminal separado) e Q-07 (READ COMMITTED, lock de wallet, ordem e retry limitado) são decisões vigentes no nível de desenho. Isso não implica código, migration ou teste operacional.

A Issue [#18 (ARC-005)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/18) propõe resolver Q-08 (destinos, inbox/outbox, claim/fencing, retry/DLQ, TTL e recuperação) e Q-12 (mensagem inválida/hash divergente, ack de pendência e coordenação entre redelivery/job) no nível de desenho condicionado à revisão e integração. M1–M10, trade-offs, limites e validação futura estão em [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md) e [ADR 0005](adr/0005-durable-messaging-and-recovery.md); extensões físicas complementares em [PERSISTENCE.md](PERSISTENCE.md). Até integração, Q-08/Q-12 são decisões propostas e não autorizam implementação/infra. Q-11 continua gate para compatibilidade real e DDL/stack; Q-13 permanece para confirmação do proprietário sobre limites de IA/timebox. Q-09 está integrada como desenho ARC-003. As questões de domínio preservam seu histórico REQ-002.

## Status documental após integração ARC-005 e contrato ARC-006

A ARC-005 foi integrada na main pelo PR #20; Q-08 e Q-12 estão decididas no nível de desenho pelas políticas M1–M10 em [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md) e [ADR 0005](adr/0005-durable-messaging-and-recovery.md). Isso não comprova execução de broker/DB, compatibilidade ou implementação. Q-11 continua gate de compatibilidade real de Bun/Nest/ORM/SQS/NUMERIC/COUNT/ambiente; Q-13 continua aguardando confirmação do proprietário sobre regras externas e timebox.

A ARC-006 documenta formatos wire, validações, limites, respostas HTTP, cursor, envelope SQS e eventos v1 em [COMMUNICATION-CONTRACTS.md](COMMUNICATION-CONTRACTS.md), com alternativas e trade-offs em [ADR 0006](adr/0006-http-and-event-contracts.md). Essa especificação fecha detalhes dentro do contrato H1–H10; não encerra Q-11 ou Q-13 e não afirma implementação. Os registros históricos acima, incluindo o status histórico “aberta” de Q-08/Q-12 após ARC-003/antes da integração ARC-005, permanecem intactos.
