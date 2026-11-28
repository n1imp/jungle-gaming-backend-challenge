# Matriz de aceitação — REQ-001

Os itens usam `NOT_IMPLEMENTED`; não há `PASS` nem `BLOCKED_BY_DECISION`. Nenhum status é evidência de teste executado; esta Issue entrega documentação e não declara implementação nem testes executados. A matriz mantém 74 IDs de critérios/cenários únicos, os oito cenários §13, as oito linhas da rubric e as falhas eliminatórias. Níveis: Unitário, Integração (PostgreSQL/SQS real em containers), Concorrência real, Contrato/inspeção, ou Avaliação documental. Evidências futuras serão adicionadas quando existirem.

## Requisitos

| ID | Cenário de aceitação | Resultado esperado | Nível | Evidência futura | Status |
|---|---|---|---|---|---|
| STK-01 | Inspecionar runtime, scripts e serviços locais | Bun 1.x, TS strict, NestJS, PostgreSQL, SQS LocalStack/MiniStack e Compose configurados | Inspeção | Configuração e comandos | NOT_IMPLEMENTED |
| STK-02 | Migrar banco para frente e reverter | MikroORM ou TypeORM; migrations versionadas/reversíveis; justificativas documentadas | Integração/Docs | Saída migration e ARCHITECTURE | NOT_IMPLEMENTED |
| DOM-01 | Criar e reidratar entidades | Factories e estado encapsulado; rehydrate não executa validação de transição; domínio sem dependências Nest/ORM | Unitário/Inspeção | Testes e dependências | NOT_IMPLEMENTED |
| FIN-01 | Exercitar Money com casos válidos/inválidos e operações | Exatidão, imutabilidade, escala string 2, erros definidos; nenhuma representação monetária binária | Unitário | Relatório Money e revisão estática | NOT_IMPLEMENTED |
| FIN-02 | Abrir wallet, repetir player+currency e concorrência de atualizações | Unicidade, saldo não negativo, moeda compatível, version 1; version só muda com saldo; sem lost update | Integração/Concorrência | Migrations e corrida reproduzível | NOT_IMPLEMENTED |
| FIN-03 | Comparar cada movimento ao ledger e tentar alterar/remover entrada | before ± amount = after; no máximo uma entrada; ledger imutável; LOSS/rejeição sem lançamento | Integração | Consultas/testes do ledger | NOT_IMPLEMENTED |
| FIN-04 | Tentar violar invariantes diretamente no banco | Schema rejeita duplicidade, saldo negativo e mutação/exclusão de ledger; valor exato | Integração | DDL e resultados SQL | NOT_IMPLEMENTED |
| TX-01 | Criar wallet com saldo inicial positivo e zero; enviar OPENING por entradas públicas | Positivo cria OPENING/credit/ledger atomicamente; zero não credita; chamada pública rejeitada | Integração/Contrato | Teste e resposta de API/fila | NOT_IMPLEMENTED |
| TX-02 | Exercitar transições válidas e tentar transição de estado terminal | Estados documentados; PROCESSED/REJECTED/FAILED não transitam; tentativa inválida gera erro | Unitário | Tabela de transição e testes | NOT_IMPLEMENTED |
| TX-03 | BET suficiente/insuficiente, WIN e LOSS | BET debita ou rejeita; WIN credita; LOSS registra sem movimentar saldo nem ledger | Unitário/Integração | Casos por kind | NOT_IMPLEMENTED |
| TX-04 | REFUND/ROLLBACK com referência processada, valor divergente e repetição | Regras por tipo e valor integral; no máximo uma reversão de cada tipo; combinações entre tipos conforme BR-05 | Unitário/Integração | Casos e decisão Q-01 em [DOMAIN-RULES.md](DOMAIN-RULES.md) | NOT_IMPLEMENTED |
| TX-05 | Referência em provider/player/wallet/moeda/rodada distintos e reversão sem saldo | Lookup somente em `providerId + referenceExternalTransactionId`; se não encontrada nesse provider, `PENDING_REFERENCE` sem revelar existência em outro provider; se encontrada no próprio provider com player/wallet/currency/round divergentes, `REJECTED` com `REFERENCE_SCOPE_MISMATCH`; reversão que negativaria saldo rejeitada com código distinto de saldo insuficiente | Unitário/Integração | Casos de domínio e persistência | NOT_IMPLEMENTED |
| TX-06 | Entregar transação antes da referência e avançar além do limite/TTL | PENDING_REFERENCE persistida; elegibilidade por BR-04 e continuação/expiração pelo job durável ARC-005 | Integração | Timeline, deadline DB, estado e evento conforme M7; execução real futura | NOT_IMPLEMENTED |
| TX-07 | Rejeitar várias violações de negócio | Saldo/ledger inalterados; failureCode estável, documentado e apropriado para cliente | Unitário/Contrato | Tabela de códigos e respostas | NOT_IMPLEMENTED |
| CON-01 | Executar com ≥3 processos, wallets distintas e mesma wallet sem FIFO como garantia | Wallets independentes progridem em paralelo; nenhuma race/lost update; unidade de sincronização walletId | Concorrência real | Logs e saldos finais | NOT_IMPLEMENTED |
| CON-02 | Duas BET 80.00 concorrentes sobre saldo 100.00 e repetir retry | Uma PROCESSED, uma REJECTED, saldo 20.00, um débito, sem débito duplicado | Concorrência real | Resultado por transação e ledger | NOT_IMPLEMENTED |
| IDE-01 | Submeter sem key; variar metadados; canonizar campos de negócio | Key obrigatória; hash determinístico de JSON canônico exclui header/metadados; persistente | Unitário/Integração | Vetores de canonicalização | NOT_IMPLEMENTED |
| IDE-02 | Repetir key/payload depois que saldo mudou; repetir key com payload alterado | Key provider-scoped e identidade externa independente; replay idêntico retorna snapshot inicial e saldo originalmente observado; payload diferente conflita sem efeito | Integração | Respostas e estado/ledger conforme ARC-004 | NOT_IMPLEMENTED |
| API-01 | Criar, buscar wallet e paginar ledger; criar duplicata | Rotas e contratos existem; conflito em player+currency; verificar `limit` e cursor opaco e estável; default 50, limites 1–100 e rejeição de valores inválidos conforme ARC-003; encoding e validação HTTP específica conforme ARC-006 | Contrato/Integração | Requests/responses e paginação | NOT_IMPLEMENTED |
| API-02 | Criar e consultar transação por id interno e identidade externa | Rotas e campos monetários/campos do contrato preservados | Contrato/Integração | Requests/responses | NOT_IMPLEMENTED |
| API-03 | Enviar payload inválido, key conflitante, rejeição, pendência e simular falha transitória | Status e códigos mínimos conforme BR-07/08; conflitos de key/identidade e replay conforme decisão de desenho ARC-004 | Contrato | Tabela de status e respostas em [DOMAIN-RULES.md](DOMAIN-RULES.md) e snapshots em ARC-004 | NOT_IMPLEMENTED |
| API-04 | Reconciliar wallet consistente e divergente | Resposta inclui armazenado, reconstruído, diferença, consistência e contagem; divergência logada/metrificada, sem reparo | Integração | Respostas, log e métrica | NOT_IMPLEMENTED |
| API-05 | Verificar liveness/readiness com dependências disponíveis e indisponíveis | Liveness reflete processo; readiness PostgreSQL/SQS; ambos sem autenticação | Integração | Respostas em ambos estados | NOT_IMPLEMENTED |
| MSG-01 | Publicar envelope válido e OPENING ou provider inválido | Filas nomeadas; mensagem usa mesmo caso de uso HTTP; OPENING bloqueado e provider validado | Integração | Payload, fila e resultado | NOT_IMPLEMENTED |
| MSG-02 | Redeliver mesma mensagem e variar hash/erro de processamento | Inbox persistente; hash de transporte v1; ack pós-commit; duplicata segura; transitório retry, permanente/hash divergente DLQ | Integração | Inbox, hash, ack, retry/DLQ conforme ARC-005; execução real futura | NOT_IMPLEMENTED |
| MSG-03 | Enviar SIGTERM com mensagem em andamento | Termina trabalho ou devolve visibilidade sem perda de processamento | Integração | Logs e estado após restart | NOT_IMPLEMENTED |
| MSG-04 | Forçar falha em cada gravação e observar publicação | WagerTransaction, wallet, ledger, inbox aplicável e outbox são atômicos; evento não precede commit | Integração | Injeção de falha e DB/broker | NOT_IMPLEMENTED |
| MSG-05 | Matar processo após commit/pré-publicação e concorrer publishers | Claim concorrente com lease fenced; outra instância recupera evento estável; retries bounded/exhaustion auditável; duplicação tolerada | Integração/Concorrência | Outbox, broker e dedup consumidor conforme ARC-005; execução real futura | NOT_IMPLEMENTED |
| EVT-01 | Processar/rejeitar/pender operação e executar LOSS | Eventos requeridos são gravados; LOSS tem Processed; BalanceChanged só quando saldo muda | Integração | Payloads outbox publicados | NOT_IMPLEMENTED |
| EVT-02 | Serializar cada evento concreto e validar envelope | Campos requeridos, data readonly JSON com MoneyProps, ISO-8601 e tipo/versão concretos | Unitário/Contrato | Fixtures JSON | NOT_IMPLEMENTED |
| OBS-01 | Inspecionar logs de sucesso, falha e mensageria | Logs JSON com ids de correlação aplicáveis, sem dados sensíveis/valor financeiro completo | Inspeção | Amostras redigidas | NOT_IMPLEMENTED |
| OBS-02 | Gerar cada situação operacional | Métricas cobrem status, duplicatas, retry, DLQ, lock, lag, latência e divergência | Integração | Nomes e amostras de métricas | NOT_IMPLEMENTED |
| TST-01 | Revisar e executar suíte unitária exigida | Casos da seção 13 unidade presentes e verificáveis | Unitário | Saída da suíte | NOT_IMPLEMENTED |
| TST-02 | Subir PostgreSQL e LocalStack/MiniStack reais | Casos de migração, constraints, atomicidade, inbox, publishers, retry/DLQ e restart passam | Integração real | Saída e configuração de containers | NOT_IMPLEMENTED |
| TST-03 | Executar quatro cenários de concorrência da seção 13 | 50 cópias geram um débito; CON-02 correto; wallets distintas em paralelo; ≥3 processos | Concorrência real | Resultados por cenário | NOT_IMPLEMENTED |
| TST-04 | Executar crash pós-commit/pré-ack, publishers concorrentes, referência fora de ordem e restart | Aplicar políticas ARC-005: sem ack prematuro, recuperação via inbox/outbox/job e saldo/ledger consistentes | Integração/Concorrência | Timeline, DB, broker, inbox/outbox/job; execução futura ARC-007 | NOT_IMPLEMENTED |
| TST-05 | Conferir invariável em todo cenário aplicável | Saldo armazenado é igual ao saldo reconstruído pelo ledger | Integração | Consulta de reconciliação por cenário | NOT_IMPLEMENTED |
| DOC-01 | Avaliar documentação de setup e arquitetura após implementação | README cobre setup/comandos; ARCHITECTURE cobre decisões, trade-offs, limites e justificativas | Avaliação documental | Links e checklist | NOT_IMPLEMENTED |
| SCP-01 | Inspecionar moeda e conflitos | BRL operacional; modelo multi-moeda e teste de conflito | Unitário/Inspeção | Teste e configuração | NOT_IMPLEMENTED |
| SCP-02 | Inspecionar autenticação, health e identidade de provider | Sem auth no timebox; desenho IdP e extensão documentados; health aberto; provider validado | Inspeção/Contrato | ARCHITECTURE e testes | NOT_IMPLEMENTED |
| SCP-03 | Confirmar priorização de opcionais e eventual teste de carga | Diferenciais só após obrigatórios; se carga existir, comando/metodologia/métricas de §14 registrados | Docs/Inspeção | Evidência de execução, se adotada | NOT_IMPLEMENTED |
| SCP-04 | Revisar escolhas de stack sem ADR | MikroORM permanece preferência; decisões de emulador, versões, layout e lock não são fixadas prematuramente | Avaliação documental | ARCHITECTURE/ADRs futuros | NOT_IMPLEMENTED |

## Cobertura explícita da seção 13 — cenários de concorrência

| ID da seção | Cenário | Resultado esperado | Nível | Evidência futura | Status |
|---|---|---|---|---|---|
| §13-C1 | Mesma aposta enviada 50 vezes em paralelo | Um único débito e respostas/replays coerentes | Concorrência real | Estados e ledger | NOT_IMPLEMENTED |
| §13-C2 | Disputa de saldo da seção 8 | Resultado CON-02; distinguir crédito OPENING dos débitos | Concorrência real | Ledger e estados | NOT_IMPLEMENTED |
| §13-C3 | Wallets distintas concorrentes | Paralelismo sem lock global, saldos corretos | Concorrência real | Timeline e saldos | NOT_IMPLEMENTED |
| §13-C4 | ≥3 processos/instâncias simultâneos | Invariantes mantidas em múltiplas instâncias | Concorrência real | Identidade de processos e resultados | NOT_IMPLEMENTED |
| §13-C5 | Matar worker após commit e antes do ack | Redelivery recupera sem efeito financeiro duplicado | Integração/Concorrência | Inbox, ledger e ack | NOT_IMPLEMENTED |
| §13-C6 | Dois publishers sobre a mesma outbox | Claim SKIP LOCKED/lease token fenced permite recuperação; duplicata após send/crash é tolerada por eventId downstream; exhaustion fica retida para rearm auditável | Integração/Concorrência | Outbox/eventos e dedup downstream segundo ARC-005; execução futura | NOT_IMPLEMENTED |
| §13-C7 | REFUND/ROLLBACK antes da referência | Operação válida entregue antes da referência persiste como PENDING_REFERENCE sem efeito financeiro; job retoma uma vez referência elegível, incluindo processada antes do deadline e observada depois; na avaliação em/apos deadline ausente vira REFERENCE_NOT_FOUND e não processada até deadline vira REFERENCE_NOT_PROCESSED_TIMEOUT. Incompatível/conhecida terminal segue precedência C7; sem ressuscitar terminal | Integração | Sequência, deadline/`processed_at`, estados, saldo/ledger, failureCode/evento; ARC-005 | NOT_IMPLEMENTED |
| §13-C8 | Reiniciar serviço e conferir consistência final | Estado durável; wallet.balance = ledger reconstruído | Integração | Reconciliação depois do restart | NOT_IMPLEMENTED |

## Avaliação e falhas eliminatórias

Os pontos são cobertura de avaliação, não nota atribuída. Não inferir pontuação sem evidência.

| Área (§14) | Pontos | Requisitos rastreados | Evidência futura | Status |
|---|---:|---|---|---|
| Correção financeira | 20 | FIN-01–04, TX-01–07, TST-01/05 | Money, ledger, reversões e reconciliação | NOT_IMPLEMENTED |
| Concorrência | 20 | FIN-02, CON-01/02, TST-03/04 | Races e múltiplas instâncias | NOT_IMPLEMENTED |
| Idempotência | 15 | IDE-01/02, MSG-02 | Persistência, replay e conflitos | NOT_IMPLEMENTED |
| Mensageria e falhas | 15 | MSG-01–05, EVT-01/02 | Inbox/outbox, retry, DLQ, crash e shutdown | NOT_IMPLEMENTED |
| Modelagem e arquitetura | 10 | STK-02, DOM-01, SCP-04 | Boundaries, invariantes e justificativas | NOT_IMPLEMENTED |
| Testes | 10 | TST-01–05 | Testes reais, paralelismo e cobertura de falhas | NOT_IMPLEMENTED |
| Observabilidade | 5 | OBS-01/02, API-04/05 | Logs, métricas e health | NOT_IMPLEMENTED |
| Documentação | 5 | DOC-01 | Setup, decisões e trade-offs | NOT_IMPLEMENTED |

| ID | Falha eliminatória (§5/§13/§14) | Verificação | Status |
|---|---|---|---|
| ELIM-01 | number/float/double monetário | Busca estática e revisão | NOT_IMPLEMENTED |
| ELIM-02 | saldo negativo por race | Testes paralelos e constraints | NOT_IMPLEMENTED |
| ELIM-03 | débito/crédito duplicado | Retry e ledger persistido | NOT_IMPLEMENTED |
| ELIM-04 | idempotência só em memória | Reinício e consulta persistida | NOT_IMPLEMENTED |
| ELIM-05 | correto somente em instância única | Teste ≥3 instâncias | NOT_IMPLEMENTED |
| ELIM-06 | evento pré-commit | Falha controlada e ordem de publicação | NOT_IMPLEMENTED |
| ELIM-07 | falta de ledger auditável | Inspeção de schema e reconciliação | NOT_IMPLEMENTED |
| ELIM-08 | PostgreSQL e SQS integralmente substituídos por mocks | Configuração de integração real | NOT_IMPLEMENTED |

## Cenários propostos pelo Tech Lead

Os casos TL-A1–TL-A6 são cenários propostos pelo Tech Lead na Issue. Os cenários BR-A1–BR-A10 abaixo operacionalizam as regras aprovadas; não são requisitos literais extras do README. Status indica implementação futura, nunca resultado executado. Cada bloqueio remanescente cita suas decisões pendentes.

| ID | Cenário de verificação adicional | Resultado esperado | Nível | Status |
|---|---|---|---|---|
| TL-A1 | Abertura positiva/zero, unicidade, versão, constraints e tentativa UPDATE/DELETE no ledger | OPENING conforme TX-01; sem crédito para zero; constraints conforme FIN-04 | Integração | NOT_IMPLEMENTED |
| TL-A2 | Aritmética de ledger, não-negatividade, operações, referências, valores divergentes, repetição de reversão e estados terminais | Invariantes válidas conforme BR-01–07; lock wallet/READ COMMITTED conforme ARC-004 | Unitário/Integração | NOT_IMPLEMENTED |
| TL-A3 | Replay após mudança posterior do saldo; payload canônico; conflito; HTTP/SQS cruzados | Key provider-scoped, canonical hash e conflito conforme ARC-004; POST preserva resposta inicial pendente e GET mostra status terminal | Integração | NOT_IMPLEMENTED |
| TL-A4 | Oito cenários §13, sem omissões, separando OPENING de débitos | Todos têm resultado verificável e reconciliação; pending/ref/outbox usam políticas ARC-005; desenho não é evidência de execução | Concorrência/Integração | NOT_IMPLEMENTED |
| TL-A5 | Falhas atômicas, crash antes/depois do commit e ack, duplicação de publicação, recovery, DLQ, SIGTERM, TTL, health e métricas | Verificar políticas ARC-005 sem perda/duplicação financeira; evidência real permanece ARC-007/Q-11 | Integração | NOT_IMPLEMENTED |
| TL-A6 | Reconciliação consistente e divergente | Detecta diferença e emite log/métrica, sem reparo silencioso | Integração | NOT_IMPLEMENTED |

### Cenários adicionais por regra de domínio

| ID | Cenário de aceitação | Resultado esperado | Nível | Evidência futura | Status |
|---|---|---|---|---|---|
| BR-A1 | Exercitar gramática Money, strings/números inválidos, limites, overflow, carry, imutabilidade, negativos internos, BRL/USD e acumulador amplo | Exemplos BR-01 aceitos/rejeitados exatamente; sem arredondamento/perda; moedas divergentes falham | Unitário | Vetores decimais e resultados aritméticos | NOT_IMPLEMENTED |
| BR-A2 | Enviar cada kind com valor zero/positivo, referência permitida/proibida e saldo suficiente/insuficiente | Efeitos e limites iguais à tabela BR-02; LOSS não altera saldo/ledger | Unitário/Integração | Resultado, saldo e ledger por kind | NOT_IMPLEMENTED |
| BR-A3 | Abrir wallet zero/positiva e executar crédito, débito, LOSS, rejeição, pendência e replay | Version 1 na abertura; incrementa uma vez só em saldo mudado; ledger completo e sem entradas em casos sem efeito | Integração | Wallet, versões e ledger | NOT_IMPLEMENTED |
| BR-A4 | Resolver referência ausente, pendente que se torna PROCESSED, expirada, terminal, tipo/escopo incompatível e autorreferência | BR-04/C7; TTL/deadline e coordenação pelo job ARC-005; consulta nunca atravessa provider | Integração | Estados, códigos, IDs consultados e timeline futura | NOT_IMPLEMENTED |
| BR-A5 | Exercitar REFUND/ROLLBACK em ambas as ordens, reversões repetidas, rollback do refund, saldo insuficiente e disputa concorrente | Resultados BR-05 e códigos distintos; estado financeiro serializado por wallet lock conforme ARC-004 | Unitário/Integração/Concorrência | Timeline, estado, ledger e reconciliação | NOT_IMPLEMENTED |
| BR-A6 | Exercitar todas as transições válidas/inválidas, replay/re-hydrate, retries pendentes e falhas transitória/incerta/permanente | BR-06; um evento lógico por transição aplicável; commit incerto nunca vira FAILED; replay ARC-004 e entrega ARC-005 | Unitário/Integração | Estados, efeitos, inbox/outbox/job; execução futura | NOT_IMPLEMENTED |
| BR-A7 | Validar fronteira pré-aceite, códigos de todas as classes, wallet incompatível e ausência de saldo exposto | BR-07; contrato inválido não cria transação; rejeições de domínio são auditáveis | Contrato/Integração | Tabela de códigos e respostas | NOT_IMPLEMENTED |
| BR-A8 | Mapear cada resultado de API para status mínimo e consultar transação existente em cada estado | Tabela BR-08; erro mapeado por code; resultado incerto não inventado | Contrato | Casos request/response | NOT_IMPLEMENTED |
| BR-A9 | Abrir wallet zero/positiva, duplicar player+currency e tentar OPENING em HTTP/SQS | Eventos, saldo, ledger, namespace e version conforme BR-09 | Integração/Contrato | Eventos, wallet e ledger | NOT_IMPLEMENTED |
| BR-A10 | Injetar falhas/retries e reconciliar wallet materializada contra ledger/outbox | Invariantes BR-10; sem duplicação, saldo negativo, histórico mutável, ack prematuro ou evento pré-commit; aplicar recuperação ARC-005 | Integração/Concorrência | Reconciliação e atomicidade futuras; nenhuma evidência real nesta Issue | NOT_IMPLEMENTED |

## Referência documental ARC-006

Os contratos documentais ARC-006 estão em [COMMUNICATION-CONTRACTS.md](COMMUNICATION-CONTRACTS.md) e [ADR 0006](adr/0006-http-and-event-contracts.md). Eles fornecem referência documental para API-01–05, MSG-01, EVT-01/02, OBS-01/02, SCP-02 e AC01–AC12 da Issue #24. Esta referência não significa implementação nem PASS funcional.

Os 74 IDs de verificação, oito cenários §13, oito linhas da rubric e falhas eliminatórias acima permanecem preservados. Nenhum status funcional é alterado por esta Issue documental; Q-11/Q-13 continuam abertas.

## Rastreabilidade da especificação ARC-007

A especificação documental e o mapeamento de cada ID existente para nível/cenário, fonte normativa, oráculo e evidência futura estão em [VERIFICATION-OBSERVABILITY.md](VERIFICATION-OBSERVABILITY.md). Esta referência não cria status ou rubrica paralela: preserva os 42 IDs de requisitos/decisões, oito cenários §13, oito falhas eliminatórias, seis TL-A, dez BR-A, as oito rubricas de avaliação e todos os 82 status `NOT_IMPLEMENTED` da baseline. ARC-007 descreve validação futura; não muda nenhum status nem declara execução.
