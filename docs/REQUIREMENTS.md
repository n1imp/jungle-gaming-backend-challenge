# Baseline de requisitos — REQ-001

Esta baseline deriva do [README oficial do desafio](https://github.com/junglegaming/backend-challenge/blob/main/README.md), conferido nesta entrega (blob `f4e8e6677e1af8e5e79aea544b63c8b01b52501d`). A Issue #3 acrescenta critérios observáveis e decisões do Tech Lead para rastreabilidade; esses acréscimos estão identificados como critérios propostos, não como texto literal do README. Esta documentação não aprova arquitetura nem estado de implementação.

**Classificações:** Obrigatório = exigência literal; Opcional = diferencial explicitamente opcional; Decisão = decisão de escopo registrada pelo Tech Lead; Aberto = depende de decisão futura. Requisitos obrigatórios têm critérios verificáveis. Onde um critério depende de questão aberta, a verificação fica bloqueada pela decisão correspondente.

## Catálogo

| ID | Classe | Origem | Requisito e critério observável |
|---|---|---|---|
| STK-01 | Obrigatório | §4 | Usar Bun 1.x como runtime, gerenciador e test runner, TypeScript strict, NestJS, PostgreSQL, SQS via LocalStack ou MiniStack e Docker Compose. Verificar configurações e execução documentada. |
| STK-02 | Obrigatório | §4 | Usar MikroORM (preferencial) ou TypeORM, migrations versionadas e reversíveis; justificar ORM, mapeamento de Money e estratégia transacional em ARCHITECTURE.md. |
| DOM-01 | Obrigatório | §6.0–6.1 | Modelar classes encapsuladas com construtores privados/protegidos e factories; `rehydrate` reconstrói sem revalidar transições. Domínio não depende de decorators Nest nem de tipos monetários ORM. |
| FIN-01 | Obrigatório | §5, §6.1 | Money imutável, aritmética exata e serialização decimal string em escala 2. Rejeitar NaN, Infinity, notação científica, vazio, mais de 2 casas e negativos em contratos de entrada; moedas divergentes geram erro de domínio. Dinheiro nunca usa number/float/double. |
| FIN-02 | Obrigatório | §6.2 | No máximo uma wallet por playerId+currency; saldo não negativo e moeda compatível. Version começa em 1 e só incrementa quando o saldo muda; concorrência não perde atualização. |
| FIN-03 | Obrigatório | §5, §6.2–6.4 | Ledger append-only e estruturalmente imutável; `before ± money = after`; corresponde às mudanças de saldo; no máximo uma entrada por wallet+transação. LOSS, rejeições e operações sem mudança não produzem ledger. |
| FIN-04 | Obrigatório | §5.9, §6 | Schema aplica unicidade, imutabilidade e não-negatividade; índices/constraints são avaliados e valores persistidos exatamente. |
| TX-01 | Obrigatório | §6.3, §9 | OPENING é interno e não aceito por HTTP/SQS. Abertura positiva gera crédito/ledger na mesma transação SQL, com version inicial 1; abertura zero não gera crédito. |
| TX-02 | Obrigatório | §6.3 | Estados PENDING, PENDING_REFERENCE, PROCESSED, REJECTED e FAILED. Os três últimos são terminais; transição inválida lança erro. Documentar transições válidas. |
| TX-03 | Obrigatório | §7 | BET debita e rejeita saldo insuficiente; WIN credita e pode referenciar BET da rodada; LOSS registra resultado sem movimentar saldo. |
| TX-04 | Obrigatório | §7 | REFUND requer BET PROCESSED e credita o mesmo valor. ROLLBACK requer BET/WIN/REFUND PROCESSED e inverte o efeito pelo mesmo valor. Sem parcial; cada referência admite no máximo uma reversão de cada tipo. |
| TX-05 | Obrigatório | §7 | Resolver por providerId+referenceExternalTransactionId; exigir mesmo provider, player, wallet, moeda e rodada. Rejeitar reversão que negativaria saldo com código distinto de BET insuficiente. |
| TX-06 | Obrigatório | §7.1 | Referência ausente persiste PENDING_REFERENCE; worker agendado reprocessa com backoff exponencial e limite ou TTL justificado; esgotamento rejeita com código de referência inexistente e evento. |
| TX-07 | Obrigatório | §7.2 | Rejeições não alteram saldo nem geram ledger. failureCode estável, legível por máquina e documentado. |
| CON-01 | Obrigatório | §5, §8 | Unidade de concorrência é walletId, sem lock global. Estratégia justificada e correta sem FIFO, com ≥3 instâncias e wallets distintas em paralelo; não usar read-calculate-update desprotegido. |
| CON-02 | Obrigatório | §8 | Com saldo 100.00 e duas BET de 80.00 simultâneas, uma processa e uma rejeita, saldo termina 20.00, há exatamente um débito e retry não duplica. |
| IDE-01 | Obrigatório | §5, §9 | Idempotência persistente; `Idempotency-Key` obrigatório e fonte de verdade HTTP. Hash usa JSON canônico com chaves ordenadas dos campos de negócio, excluindo header/metadados; algoritmo documentado. |
| IDE-02 | Obrigatório | §7, §9 | Mesma key e payload retorna resposta original, `idempotentReplay=true` e saldo originalmente observado. Mesma key com payload diferente conflita sem novo efeito. |
| API-01 | Obrigatório | §9 | Implementar POST /wallets, GET /wallets/:walletId e GET /wallets/:walletId/ledger?cursor=...&limit=50 com cursor opaco estável; wallet duplicada por player+currency é conflito. |
| API-02 | Obrigatório | §9 | Implementar POST /wagering/transactions, GET /wagering/transactions/:transactionId e GET /providers/:providerId/wagering/transactions/:externalTransactionId, preservando contrato monetário e campos de negócio. |
| API-03 | Obrigatório | §9 | Status HTTP consistentes distinguem payload inválido, conflito de idempotência, rejeição de negócio, processamento pendente e falha transitória. Mapeamento específico permanece decisão futura. |
| API-04 | Obrigatório | §9 | POST /wallets/:walletId/reconciliation informa saldo armazenado/reconstruído, diferença, consistência e contagem. Divergência é explícita, logada e metrificada, sem reparo silencioso. |
| API-05 | Obrigatório | §9, §12 | GET /health/live e /health/ready sem auth; readiness verifica PostgreSQL e SQS alcançáveis. |
| MSG-01 | Obrigatório | §2, §10 | Filas wager-transactions.fifo e wager-transactions-dlq.fifo; envelope WagerTransactionRequested conforme enunciado; mesmo use case de HTTP e identidade de provider validada no domínio. |
| MSG-02 | Obrigatório | §6.5, §10 | Inbox persistente por consumerName+messageId com payloadHash; ack só após commit; redelivery segura. Terminal de negócio ack, transitório retry/backoff e permanente DLQ, com limite de tentativas. |
| MSG-03 | Obrigatório | §10 | SIGTERM conclui mensagens em andamento ou devolve a visibilidade. |
| MSG-04 | Obrigatório | §5, §6.5, §11 | Uma transação SQL atômica grava WagerTransaction, wallet, ledger, inbox quando aplicável e outbox; evento nunca publica antes do commit. |
| MSG-05 | Obrigatório | §6.5, §11 | Worker de outbox durável com retry/backoff e múltiplos publishers concorrentes; recupera commit anterior à publicação e torna duplicatas seguras com eventId estável. |
| EVT-01 | Obrigatório | §11 | Eventos: WagerTransactionProcessed inclusive LOSS, WagerTransactionRejected, WagerTransactionPendingReference e WalletBalanceChanged somente quando o saldo muda. |
| EVT-02 | Obrigatório | §11 | IntegrationEvent abstrata e subclasses concretas; eventId, eventType, aggregateId, correlationId, causationId opcional, occurredAt ISO-8601, version e data readonly serializável com MoneyProps, não Money. |
| OBS-01 | Obrigatório | §12 | Logs JSON incluem correlationId/messageId/transactionId/walletId/providerId quando aplicáveis, sem payload financeiro completo ou dados sensíveis. |
| OBS-02 | Obrigatório | §9, §12 | Métricas cobrem status de transação, duplicatas, retries, DLQ, conflito de lock, outbox lag, latência e divergência de reconciliação. |
| TST-01 | Obrigatório | §13 Unidade | Testar Money (escala, arredondamento, entradas inválidas), Wallet, BET/WIN/LOSS/REFUND/ROLLBACK, moeda divergente e key conflitante. |
| TST-02 | Obrigatório | §13 Integração | PostgreSQL e LocalStack/MiniStack reais em containers: migrations/constraints, atomicidade, inbox/redelivery, publishers concorrentes, retry/DLQ e recovery após restart. |
| TST-03 | Obrigatório | §13 Concorrência | Paralelismo real: mesma BET 50 vezes, disputa CON-02, wallets distintas e ≥3 processos/instâncias simultâneos. |
| TST-04 | Obrigatório | §13 Concorrência | Testar morte do worker após commit e antes de ack; dois publishers na mesma outbox; REFUND/ROLLBACK antes da referência; restart com consistência final. |
| TST-05 | Obrigatório | §13 | Em todo cenário aplicável, saldo da wallet igual à reconstrução pelo ledger; documentar evidência real. |
| DOC-01 | Obrigatório | §14 | README.md documenta setup/comandos e ARCHITECTURE.md decisões, trade-offs, limitações e justificativas do enunciado. Esta Issue não altera esses arquivos. |
| SCP-01 | Decisão | §6.1; Tech Lead | Moeda operacional BRL; modelo segue multi-moeda e testa conflito. Revisável pelo proprietário. |
| SCP-02 | Decisão | §2; Tech Lead | Sem autenticação neste timebox; documentar desenho com IdP externo e ponto de extensão explícito no código futuro. Health aberto e validação de provider preservados. Auth não pontua. |
| SCP-03 | Decisão | §11–14; Tech Lead | Double-entry, OpenTelemetry, dashboard e carga são opcionais; priorizar obrigatórios. Se carga adotada, cumprir §14 e registrar ambiente, metodologia, throughput, p50/p95/p99, erros, conflitos e lag. |
| SCP-04 | Decisão | §4; Tech Lead | MikroORM é preferência inicial, não ADR aprovado. Não fixar emulador SQS, versões de dependência, layout de módulos ou lock nesta Issue. |

## Decisões de escopo e limites

SCP-01–SCP-04 são decisões registradas do Tech Lead, revisáveis pelo proprietário, e não decisões arquiteturais definitivas. O README oficial permite algumas escolhas; os detalhes ainda não aprovados constam em [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md). A autenticação não será implementada neste timebox segundo SCP-02. Testes de carga são opcionais conforme SCP-03.

## Falhas eliminatórias da avaliação

| ID | Origem | Critério observável |
|---|---|---|
| ELIM-01 | §5, §14 | Nenhum caminho monetário usa number/float/double. |
| ELIM-02 | §5, §8, §14 | Race não produz saldo negativo. |
| ELIM-03 | §5, §7, §14 | Retry/concorrência não duplicam débito ou crédito. |
| ELIM-04 | §5, §9, §14 | Idempotência persiste fora da memória de processo. |
| ELIM-05 | §5, §8, §14 | Correção mantém-se com múltiplas instâncias. |
| ELIM-06 | §5, §11, §14 | Nenhum evento é publicado antes do commit. |
| ELIM-07 | §5, §6, §14 | Existe ledger auditável, append-only e consistente. |
| ELIM-08 | §13, §14 | Integrações de PostgreSQL e SQS não são substituídas completamente por mocks. |

## Questões abertas

Q-01–Q-13 estão preservadas, com impacto e opções, em [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md). Nenhuma é decidida nesta entrega. Dependências da matriz recebem `BLOCKED_BY_DECISION` quando aplicável.
