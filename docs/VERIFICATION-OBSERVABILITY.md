# Estratégia de verificação, operação e observabilidade — ARC-007

> Estado: especificação documental futura aprovada pela Issue [#27](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/27), contrato ARC-007-SPEC-R1. Não afirma implementação, execução, compatibilidade de runtime, cobertura, desempenho ou PASS funcional. Q-11 (compatibilidade real) e Q-13 (confirmação externa) permanecem abertas. Os nomes iniciais de sinais são propostas documentais, não escolha de biblioteca, exportador ou infraestrutura.

Esta estratégia complementa [ARCHITECTURE.md](../ARCHITECTURE.md), [REQUIREMENTS.md](REQUIREMENTS.md), [DOMAIN-RULES.md](DOMAIN-RULES.md), [DOMAIN-MODEL.md](DOMAIN-MODEL.md), [PERSISTENCE.md](PERSISTENCE.md), [CONCURRENCY-IDEMPOTENCY.md](CONCURRENCY-IDEMPOTENCY.md), [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md), [COMMUNICATION-CONTRACTS.md](COMMUNICATION-CONTRACTS.md), [ACCEPTANCE-MATRIX.md](ACCEPTANCE-MATRIX.md) e ADRs 0001–0006. A especificação mantém seus limites, sem redefinir BR, P, C, M, H, APIs, códigos, estados, prazos ou identidade.

## 1. Camadas e níveis de verificação

A suíte futura será organizada por responsabilidade, não por uma meta de cobertura presumida. Domínio puro e casos unitários usam o runner incluído no Bun 1.x e TypeScript strict já aprovados como direção; esta Issue não fixa versão exata, scripts ou tooling adicional.

| Nível | Responsabilidade e evidência | Limites |
|---|---|---|
| Unitário de domínio | Money, Wallet, factories/rehydrate, wagering, regras BR-01–10, estados, kinds, referência, reversões, identidade e conflitos; vetores positivos e negativos determinísticos. | Mocks/stubs apenas para colaboração pura e falhas controladas. Não provam SQL, lock, atomicidade, broker ou recovery. |
| Contrato e parsing | Rotas HTTP, schemas, gramática, limites, status/codes, privacidade, canonicalização e contratos wire HTTP/SQS/eventos; vetores exatos ARC-006. | Não prova persistência ou execução de transporte real. |
| Integração | PostgreSQL e serviço SQS local real em containers Compose conforme STK, UoW, constraints, migrations, inbox/outbox, eventos, health e lifecycle. | Q-11 exige missão técnica autorizada antes de escolher versão, ORM, emulador, mapeamento ou DDL. Mocks não substituem integração. Emulador não equivale a AWS. |
| Concorrência e resiliência | Processos/conexões independentes, barreiras de overlap, races, locks, crash, redelivery, fencing, restart, deadlines e oráculos persistidos. | Não inferir throughput, FIFO, scheduling ou exactly-once. Sleeps isolados não provam overlap nem ordenação. |
| E2E | Caminho por entradas públicas e roles/integrações, contratos e estado final observável. | Não substitui cenários determinísticos de camada nem inventa dependência externa ou auth. |

Cada teste deverá indicar camada, fixture, oráculo e evidência que produz. Evitar teste duplicado que apenas repete implementação; preservar os testes existentes e regressões. Harness/failpoints futuros são somente de teste e nunca endpoints ou failpoints de produção.

### Domínio e Money

Money será testado como valor exato em centavos inteiros, com parsing de strings segundo gramática, escala, valores válidos/inválidos, rejeição de arredondamento e coerção, overflow, carry, limites, sinais internos permitidos, imutabilidade e conflito de moeda. O oráculo unitário usa vetores independentes com resultados esperados explícitos; não converte por `number`/float/double nem reutiliza como única prova a implementação sob teste.

Cobrir Wallet, factories e rehydrate sem executar transição no rehydrate; BR-01–10; todos os kinds e combinações de valor, referência e saldo; transições válidas/inválidas, estados terminais, replay, rejeição, pendência e efeito; reversões em ambas as ordens, repetição e conflito de identidade. Distinguir ausência de movimento (incluindo LOSS, rejeição, pending e replay) de crédito/débito. Ver [DOMAIN-RULES.md](DOMAIN-RULES.md) para a semântica normativa.

## 2. Integração PostgreSQL e SQS

A integração futura usa dependências reais em containers descartáveis e isolados, em Compose conforme STK. Q-11 bloqueia fixação de versão, ORM, emulador, mapeamento e DDL; nenhum resultado desta Issue resolve essa questão. Registrar produto e versão efetivamente observados, imagem/configuração, recursos, papel/processo e limitações do emulador; não atribuir equivalência a AWS. Migrations serão avaliadas em base descartável com sequência up/down/up; não serão iniciadas automaticamente por cada réplica.

Protocolo futuro: criar namespace/base/filas isolados por execução; aguardar readiness efetiva de PostgreSQL e SQS; registrar versões e configuração relevante; aplicar migrations; executar casos; coletar estado e evidências; demonstrar quiescência; descartar os recursos apenas pelo setup autorizado. Testes negativos diretos de constraints/triggers/privilégios somente em ambiente descartável explicitamente autorizado, nunca produção.

Verificar unicidade e constraints de saldo, integridade e faixa NUMERIC sem typmod, append-only de ledger e privilégios/triggers aprovados; roundtrip exato string/bigint, overflow/carry e COUNT/version sem truncamento; transação e refresh após lock; locks, SQLSTATE e rollback; isolamento da reconciliação; índices e regras de inbox/outbox/jobs conforme documentos de persistência. Conferir broker FIFO, visibility/redelivery, DLQ, dedup e atributos conforme contrato escolhido. Exercitar múltiplos processos WSL2 apenas quando a compatibilidade real estiver definida e registrada.

Cada UoW aplicável deve abranger wallet, transação, ledger e inbox/outbox/job aplicáveis conforme caso normativo. Injetar falha controlada antes/depois de cada gravação e commit; consultar estado externo depois de quiescência. Provar rollback ou estado durável pelos dados/efeitos, não apenas por exception da aplicação. Se resultado do commit for incerto, SELECT ausente isolado não prova rollback; preservar a key e consultar fatos autoritativos numa visão consistente. Sem conclusão dentro do orçamento aprovado, resposta permanece incerta/temporária conforme contrato, sem FAILED, ACK ou publicação prematuros.

## 3. Cenários concorrentes obrigatórios (§13)

Os oito cenários mantêm precondições, barreiras, atores independentes, estado persistido e critérios positivos/negativos. Timeouts do teste são diferentes de deadlines de negócio. Um cenário de concorrência exige pelo menos três instâncias reais do mesmo tipo de operação, cada uma com processo e conexão próprios, e barreira observável demonstrando overlap. Quatro roles diferentes não contam como três instâncias da mesma operação. Scheduler/FIFO/sleeps não são prova de ordem.

| Cenário | Precondição, atores e barreira | Oráculo e critérios de aceite |
|---|---|---|
| C1 — 50 envios da mesma aposta | Mesma wallet e mesma identidade/key/hash; 50 envios concorrentes. OPENING é fixture separada. | Um único débito/efeito e uma transação inicial imutável; replays coerentes depois de resolver transitórios com a mesma key. Não exigir 49 respostas imediatas bem-sucedidas se o orçamento expirar. Conferir ledger, identidade, resposta inicial e saldo final. |
| C2 — duas BET 80.00 | Saldo inicial 100.00; duas transações distintas, barreira antes da disputa de wallet lock. | Exatamente uma PROCESSED e uma REJECTED; saldo 20.00; um débito; retry não altera novamente. Ver estado, ledger e versão. |
| C3 — progresso independente | Uma wallet mantida sob lock e operações concorrentes em wallets independentes, com barreira/registro de progresso. | Operações em wallets distintas progridem antes da liberação do lock alheio; sem lock global. Não é afirmação de throughput. |
| C4 — processos reais | Pelo menos três processos independentes da mesma role/tipo de operação e conexões distintas concorrendo; overlap instrumentado por barreira. | Estado e efeitos corretos sob concorrência real; identificar processos/conexões sanitizados e provar overlap. |
| C5 — crash consumer | Worker encerra após commit e antes de DeleteMessage; redelivery real. | Inbox durável impede duplicação financeira; ACK/disposition e estado final coerentes. Não assumir ordem entre ACK e publicação além de commit. |
| C6 — publishers concorrentes | Dois publishers reclamam outbox concorrente, com barreiras, lease/token e possibilidade send/crash. | Claim `SKIP LOCKED`, lease/token fenced; stale worker não marca claim novo. Duplicata após send/crash tolerada por eventId downstream; exhaustion retida para rearm auditável. |
| C7 — reversão antes da referência | REFUND/ROLLBACK elegível chega antes da referência; variar kinds, deadline e sequência de resolução. | Persiste PENDING_REFERENCE/job sem movimento; resolve uma vez sem reingresso. Validar quatro kinds elegíveis e limites temporais, precedência C7, referência processada antes do deadline mas observada depois, ausente/pendente/incompatível/terminal. |
| C8 — restart e reconciliação | Persistir identidades/snapshots e efeitos; reiniciar roles/serviço após quiescência comprovada. | Wallet, ledger, transações, inbox/outbox/jobs e estados preservados; wallet.balance igual ao ledger reconstruído, exceto fixture divergente intencional de teste. Nenhuma execução implícita de migration. |

## 4. Falhas, retries e recuperação

Todas as barreiras futuras devem ser observáveis antes/depois de cada gravação e commit. Falhas conhecidas antes do commit e resultado incerto são casos diferentes. Retry é por entrega, claim ou SQL conforme política existente; não inventar códigos, tentativas, deadlines ou estados. C8: três tentativas totais / janela 10s conforme parâmetros aprovados sujeitos a validação real. Lock/statement deadlines e jitter são parâmetros de desenho, não SLA. Se commit não puder ser determinado, manter resultado incerto e preservar idempotência; orçamento esgotado resulta em classificação temporária/503 do contrato, sem estado financeiro inventado.

- **M2/M3 inbound:** visibility/heartbeat, `maxReceiveCount`, DLQ real; raw-body hash divergente/poison; transação confirmada e disposition ACK antes de DeleteMessage. DLQ não é apagada por DeleteMessage. Erro local não prova chegada à DLQ.
- **Inbox/ACK:** worker morto entre commit e delete gera redelivery segura por inbox durável. Erro transitório permite retry; permanente/hash divergente segue classificação aprovada. ACK não precede commit confirmado.
- **M5/M6 outbox:** crash após send e antes de marcar, lease vencida, token stale, claim commit incerto, disputa por `SKIP LOCKED`, oito claims por geração, exhaustion e rearm auditável. Fencing rejeita worker antigo; rearm não muda efeito financeiro, eventId nem payload.
- **M7 reference job:** job persistente e relógio do banco; TTL original de 15 minutos configurável não reinicia no retry. Testar `t <`, `t =`, `t >` deadline; referência processada antes do limite e observada depois; ausente versus existente não processada; incompatível/terminal e precedência C7; backoff/due time inclusive overdue; disputa/fencing/restart. WIN/LOSS com referência elegível também pendem; ausência opcional não cria pendência.
- **M8/lifecycle:** SIGTERM e perda/retorno de dependências. Parar ingresso, receives e novos claims; resolver somente trabalho confirmado ou devolver visibilidade com segurança; não ACK resultado incerto nem converter em DLQ por shutdown; fencing de leases e fechamento de recursos; recovery após restart.

Harness pode controlar relógio/barreiras onde preserva semântica, mas não substitui prova real de DB, broker, locks e tempo aplicável. Logs de falha não expõem corpos financeiros, credentials, receipt handles ou segredos. O primeiro resultado falho de uma futura tentativa de validação permanece registrado mesmo após rerun diagnóstico; retries não mascaram falhas.

## 5. Oráculo financeiro e reconciliação

O oráculo não depende da resposta da API nem do cálculo financeiro da aplicação como única evidência. Depois de quiescência demonstrada ou por snapshot consistente `REPEATABLE READ READ ONLY`, obter saldo e ledger na mesma visão. Reconstruir a soma assinada com acumulador inteiro amplo e independente. Comparar `wallet.balance` ao ledger, validar não negatividade, `before +/- amount = after`, cadeia local de versões, OPENING positivo/zero, unicidade de efeito/identidade, ledger append-only, estados terminais e cardinalidade de eventos/inbox/outbox/jobs conforme as regras.

LOSS, rejeição, pendência e replay não geram movimento financeiro; evento segue suas regras específicas. Verificar independência de wallets e limites de representação sem truncar SUM/COUNT. Divergência deve ser detectada e reportada sem reparo. Um teste futuro de divergência intencional deve declarar a exceção esperada, afirmar mismatch/log/métrica, não exigir igualdade dessa fixture e restaurar ou descartar o ambiente via setup autorizado; nunca alterar ledger produtivo.

## 6. HTTP, SQS e eventos

Cobrir as nove rotas conforme [COMMUNICATION-CONTRACTS.md](COMMUNICATION-CONTRACTS.md): schemas, gramática, limites, status/codes, retryable, privacidade e correlação. Consultas distinguem estado atual de snapshot inicial imutável/replay. Verificar C3 e M3 usando os vetores UTF-8 exatos somente se incorporados, provider-scoped idempotency e identidade externa independente, conflito e cruzamento HTTP/SQS.

Cursor v1 mantém keyset e `H` fixos, `lastVersion` estrito, `limit` default/range e divergência, continuação até o fim com/sem OPENING, v9 fora de H, wallet incorreta e encoding inválido. Consumer `wager-transaction-requested-v1`; messageId da aplicação distinto do broker; hash M3 do raw body; envelope estrito; horário UTC válido e nenhum campo novo obrigatório.

IntegrationEvent abstrato e quatro subtipos respeitam origin/kind/status, campos readonly/serializáveis e MoneyProps; validar eventos mínimos e não emissão: LOSS emite Processed, sem BalanceChanged; WIN/LOSS/REFUND/ROLLBACK elegíveis com referência pendem; OPENING positivo é Processed/BalanceChanged sem provider fictício; zero sem evento; replay/FAILED sem evento extra. Regressões F01–F05/R2/R3 da PR #26 ficam explícitas, H1–H10 permanecem preservados. Nenhuma semântica nova é introduzida.

## 7. Logs, métricas e alertas

Logs JSON futuros registram apenas identificadores existentes e aplicáveis (`correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`, `eventId`), estado/classificação/tentativa e resultado de lease. Não inventar IDs ausentes. Nunca incluir credenciais, receipt handles, corpo financeiro, valores sensíveis ou dados internos. IDs não são labels métricas.

Catálogo conceitual inicial:

| Sinal | Tipo/unidade e fonte | Observação e uso |
|---|---|---|
| `wager_transitions_total` | Counter; transições confirmadas observadas na aplicação/estado persistido, por estado finito. | Incremento após confirmação; distinguir ausência de amostra de zero. |
| `duplicate_messages_total` | Counter; deduplicação observada pelo inbox. | Só duplicatas classificadas pelo inbox. |
| `idempotent_replays_total` | Counter; replay de key/payload coincidente. | Não prova exatamente uma entrega. |
| `retries_total` | Counter por componente/motivo finito. | Distinguir SQL, delivery, outbox e reference; não colapsar causa. |
| `lock_conflicts_total` | Counter; conflito/espera classificada de lock. | Origem no driver/persistência; não usar IDs como labels. |
| `dlq_messages_visible` | Gauge; leitura do broker. | Visibilidade observada no broker, nunca inferida por erro ou contagem local. |
| `outbox_oldest_unpublished_age_seconds` | Gauge em segundos; relógio do banco e `enqueued_at`. | Inclui mensagens exhausted; documentar leitura e indisponibilidade do DB. |
| `outbox_exhausted_messages` | Gauge; registros exhausted persistidos. | Fonte no estado de outbox, não erro em memória. |
| `reference_jobs_overdue` | Gauge; jobs vencidos persistidos segundo relógio DB. | Ausência de acesso ao DB não é zero. |
| `reference_jobs_oldest_pending_age_seconds` | Gauge em segundos; jobs pending e instante persistido. | Definir query/instantâneo, restart e ausência versus zero. |
| `processing_duration_seconds` | Histogram em segundos. | Fronteiras explícitas de início/fim por componente; não alegar duração end-to-end sem medi-la. |
| `reconciliation_mismatches_total` | Counter; mismatch encontrado pelo oráculo/reconcile. | Não repara estado nem é verdade financeira por si só. |
| sinais de conflito/stale/unknown/poison | Counter/classificação finita ou sinal separado. | Cobrir conflito de hash/identidade, lease stale e commit incerto/poison conforme M8. |

Para cada exportação futura, registrar tipo/unidade/fonte, instante e semântica, labels finitas, agregação por role/instância quando cabível, ausência versus zero, reset/restart, indisponibilidade e evidência esperada. Restart pode zerar counters de processo; não interpretar reset como ausência de eventos. Broker indisponível significa leitura desconhecida, não gauge zero. Métricas não substituem ledger, não garantem exactly-once e respeitam precisão real do broker.

Alertas futuros cobrem backlog/retention, exhaustion, jobs overdue, poison, stale lease/resultado incerto e mismatch. Limiares/SLA dependem de decisão posterior e não são fixados aqui. OpenTelemetry/dashboard são opcionais posteriores, sem seleção ou instalação de biblioteca/plataforma. Exemplos de log sanitizado:

```json
{"level":"info","event":"wager_transition","correlationId":"corr-example","transactionId":"tx-example","walletId":"wallet-example","status":"PROCESSED","attempt":1}
```

```json
{"level":"warn","event":"outbox_lease_fenced","eventId":"event-example","role":"outbox-publisher","leaseOutcome":"stale"}
```

Critério de observação: em cada cenário, localizar no estado persistido e nos logs/métricas disponíveis o efeito esperado, confirmar correlação apenas para IDs existentes, e registrar fonte/ausência/indisponibilidade. Exemplo não representa log efetivamente coletado.

## 8. Health, readiness e shutdown

Liveness indica se o processo responde e não depende de PostgreSQL/SQS. Readiness indica disponibilidade de PostgreSQL e SQS para a role e `not draining`; indisponibilidade retorna 503 no shape H/ARC-006 e preserva correlação/validação de header aplicável. Testar perda e retorno de cada dependência separadamente, startup e SIGTERM com trabalho em curso.

Grace inicial M8 é 45s configurável; futura configuração Compose `stop_grace_period` precisa ser pelo menos grace + margem, sujeito a validação Q-11. Este documento não altera configuração nem afirma que Compose foi validado. Sem auth neste timebox: local/teste, sem exposição pública. Durante shutdown, fechar ingresso/receive/claim, concluir apenas resultados confirmados ou devolver visibilidade de modo seguro, proteger leases com fencing, liberar somente quando seguro e fechar conexões. Após restart demonstrar recuperação e estado persistido.

## 9. Evidência futura e gates

Cada registro de verificação vincula revision/base/head, comando ou procedimento reproduzível, exit code e resultado observado; ambiente/versões/role/processos sanitizados; configuração relevante; fixture/seed e isolamento; precondições e barreiras; esperado/observado; artefatos/logs sanitizados; falhas/limites; e um estado TLOP: `PASS`, `FAIL`, `NOT_RUN`, `BLOCKED`, `NOT_APPLICABLE` (justificado) ou `UNKNOWN`. `PASS` significa apenas verificação aplicável executada com sucesso. Documento descrevendo comportamento é evidência documental, não funcional. Relato do executor não é revisão independente.

Gates futuros em ordem dependente: (1) estática/arquitetura/unidade; (2) contratos, migrations e integração real; (3) concorrência e oráculos; (4) falhas e recovery; (5) observabilidade/documentação/entrega. ELIM-01–08 e obrigatórios §§5/13/14 são gates; não enfraquecer/desabilitar teste, substituir integração real por mocks nem contar ausência como PASS. Registrar falha inicial e rerun diagnóstico. Double-entry, OpenTelemetry, dashboard e carga são opcionais somente após obrigatórios. Se carga for futuramente aprovada, `bun run test:load` e metodologia, ambiente, throughput, p50/p95/p99, erros/conflitos/lag serão medidos; não há RPS presumido nesta estratégia.

Q-11 e Q-13 permanecem no macro gate PLN-001. Esta Issue não autoriza spike, backend, execução de testes, containers, migrations, CI, benchmark ou infraestrutura.

## 10. Rastreabilidade dos 74 IDs existentes

| Critério ARC7 | Seção principal | Condição documental coberta |
|---|---|---|
| A01 | §§1–2 | Camadas, responsabilidades, isolamento e limite de mocks/test runner. |
| A02 | §1 | Money, domínio, BR-01–10, estados/efeitos e casos positivos/negativos. |
| A03 | §2 | Integração real futura, Q-11, migrations, constraints, roundtrip, atomicidade e mocks insuficientes. |
| A04 | §3 | Oito cenários §13, 50 envios, CON-02, wallets independentes, processos/barreiras, oráculos. |
| A05 | §4 | Falhas C8/M2–M8, fencing, TTL, ACK/commit incerto, recovery e estado observável. |
| A06 | §6 | Rotas/contratos HTTP/SQS/eventos, C3/M3, snapshots, F01–F05 e H1–H10. |
| A07 | §5 | Oráculo independente, reconciliação/ledger/version, divergência sem reparo e fixture excepcional. |
| A08 | §7 | Logs sanitizados, métricas com semântica/fonte/labels/indisponibilidade/restart, exemplos. |
| A09 | §8 | Lifecycle, health, SIGTERM, perda de dependência e shutdown conforme H/M8. |
| A10 | §10 | Rastreabilidade dos 74 IDs; oito rubricas e baseline de status preservadas. |
| A11 | §9 | Gates, evidência reproduzível, ELIM-01–08, obrigatórios antes de opcionais, sem desempenho inventado. |
| A12 | §§1–10/ADR 0007 | Quatro paths, ARC-001–006, GOV/TLOP, AI-ENV, Q-11/Q-13 e estado NOT_IMPLEMENTED preservados; sem execução. |


Os grupos abaixo enumeram os 74 IDs de critério/cenário sem reclassificar a matriz. Os oito rótulos de rubric são mantidos em seção separada. `Nível` indica o método futuro apropriado, `oráculo` a condição de aceite ligada à fonte normativa, e `evidência futura` o artefato a coletar; nenhum deles indica execução atual.

| ID(s) existente(s) | Nível/cenário e fonte normativa | Oráculo/condição de aceite | Evidência futura |
|---|---|---|---|
| STK-01 | Inspeção de ambiente; REQUIREMENTS/STK | Runtime, scripts e serviços documentados conforme stack aprovada | Inventário/versionamento observado e comandos |
| STK-02 | Integração; PERSISTENCE/Q-11 | Migration up/down/up reversível; escolha de ORM somente após decisão Q-11 | Saída SQL/migration em base descartável e decisão |
| DOM-01 | Unitário/inspeção; DOMAIN-MODEL | Factory cria invariantes; rehydrate não executa transição; domínio sem Nest/ORM | Casos unitários e dependências inspecionadas |
| FIN-01 | Unitário Money; DOMAIN-RULES BR-01/ADR-0002 | Exatidão, escala, parsing, limites e rejeições sem decimal binário | Vetores aceitos/rejeitados e resultados independentes |
| FIN-02 | Integração/concorrência; DOMAIN-RULES, PERSISTENCE, ADR-0003/0004 | Unicidade, saldo não negativo, moeda, version e ausência de lost update | Constraint, SQL e corrida com saldo/version |
| FIN-03 | Integração/oráculo; DOMAIN-RULES, PERSISTENCE | Ledger imutável; before ± amount = after; no máximo um movimento; LOSS/rejeição sem lançamento | Snapshot ledger, cadeia e tentativa controlada descartável |
| FIN-04 | Integração negativa; PERSISTENCE/ADR-0003 | DB rejeita duplicidade, saldo negativo, mutação/exclusão de ledger e valor inexato | SQLSTATE e estado anterior/posterior descartável |
| TX-01 | Contrato/integração; BR-09 | OPENING positivo atômico; zero sem crédito/evento; chamada pública bloqueada | Resposta HTTP/SQS e estado/ledger/evento |
| TX-02 | Unitário; DOMAIN-RULES BR-06 | Transições válidas; estados terminais não transitam | Tabela/casos e erro esperado |
| TX-03 | Unitário/integração; BR-02 | BET suficiente debita, insuficiente rejeita; WIN credita; LOSS não move saldo | Resultado, wallet e ledger por kind |
| TX-04 | Unitário/integração; BR-05 | Referência/valor/reversões/repetições e combinações seguem regra | Estados, códigos, ledger e disputa concorrente |
| TX-05 | Unitário/integração; BR-04/07 | Lookup provider-scoped, mismatch e insuficiência distinguíveis sem vazamento | Vetores de provider/escopo e resposta/código |
| TX-06 | Integração; BR-04/M7 | Pending durável; deadline e resolução pelo job persistente | Timeline DB, job, estado e evento |
| TX-07 | Unitário/contrato; BR-07/08 | Violações deixam saldo/ledger intactos e retornam code estável | Matriz de entradas, códigos e estado |
| CON-01 | Concorrência C3/C4; ADR-0004 | Wallets distintas progridem; mesma wallet serializa; sem FIFO como prova | Processos/conexões, barreira overlap, saldos/logs |
| CON-02 | Concorrência C2; ADR-0004 | Uma BET processa, outra rejeita; 20.00; um débito; retry sem efeito | Resultado e ledger após disputa/retry |
| IDE-01 | Unitário/integração; C3/M3/ADR-0004 | Key obrigatória e hash canônico determinístico, exclui metadados | Vetores byte-a-byte e persistência da identidade |
| IDE-02 | Integração/contrato; ADR-0004 | Replay preserva snapshot inicial; conflito de payload não produz efeito | Respostas antes/depois de saldo mudar e estado final |
| API-01 | Contrato/integração; COMMUNICATION-CONTRACTS/ADR-0006 | Rotas wallet/ledger, duplicata, limit/cursor/encoding conforme contrato | Request/response, páginas e SQL de leitura |
| API-02 | Contrato/integração; COMMUNICATION-CONTRACTS | Busca por id interno/externo preserva campos e identidade | Requests/responses por ambas as chaves |
| API-03 | Contrato; COMMUNICATION-CONTRACTS/BR-07/08 | Payload inválido, conflito, rejeição, pending e transitório mapeados corretamente | Vetores HTTP, codes/status e ausência de efeitos |
| API-04 | Integração/oráculo; ARCHITECTURE/RECONCILIATION | Snapshot consistente; retorna diferença, registra mismatch e não repara | Snapshot saldo/ledger, response/log/métrica |
| API-05 | Integração/lifecycle; H/ADR-0006 | Liveness independe de dependências; readiness reflete PG/SQS e draining | Respostas 200/503 e estados de dependências |
| MSG-01 | Contrato/integração; COMMUNICATION-CONTRACTS | Envelope válido, OPENING/provider conforme contrato e fila correta | Raw message, fila e estado resultante |
| MSG-02 | Integração; M2/M3 | Inbox durável, hash, ack pós-commit, redelivery idempotente, DLQ correta | Inbox, broker disposition, estado e classificação |
| MSG-03 | Integração/lifecycle; M8 | SIGTERM conclui confirmado ou devolve visibilidade sem perda | Timeline log/broker/DB antes/depois restart |
| MSG-04 | Integração/falhas; M1/ADR-0005 | Efeitos aplicáveis atômicos; nenhum evento antes do commit | Injeção por gravação e estado DB/broker |
| MSG-05 | Integração/concorrência; M5/M6 | Claims fenced, recuperação, retry bounded, exhaustion auditável e duplicata tolerada | Claims/tokens, outbox, broker, eventId e dedup |
| EVT-01 | Contrato/integração; COMMUNICATION-CONTRACTS | Evento correto para transição/resultado, sem emissão indevida | Payload serializado e estado/outbox correspondente |
| EVT-02 | Contrato/integração; COMMUNICATION-CONTRACTS | Campos, tipos, origin/kind/status/readonly MoneyProps estritos | Schema e vetores válidos/inválidos |
| OBS-01 | Inspeção/integração; OBS/ARC-007 §7 | Logs JSON correlacionam IDs existentes e não vazam dados vedados | Amostras sanitizadas e revisão de campos |
| OBS-02 | Integração/inspeção; OBS/ARC-007 §7 | Métricas com tipo, fonte, semântica e labels finitas; limites documentados | Scrape/consulta observada, reset/indisponibilidade |
| TST-01 | Unitário; V1 | Money/domínio e BR-01–10 cobertos por casos positivos/negativos | Relatório de runner e vetores |
| TST-02 | Integração; V2 | PostgreSQL/SQS reais e atomicidade; mocks não substituem | Ambiente, versões e estado persistido |
| TST-03 | Concorrência C1–C4; V3 | Concorrência com overlap e oráculo financeiro independente | Processos/conexões, barreiras, snapshot e resultados |
| TST-04 | Integração/falhas C5–C8; V4 | Crash, retry, DLQ, outbox/reference e restart recuperam corretamente | Timeline, broker/DB e exit code |
| TST-05 | Contrato/E2E; V6/V8 | Rotas e lifecycle observáveis preservam contratos e privacidade | Request/response, health e logs sanitizados |
| DOC-01 | Documental; V9/V10 | Decisões, trade-offs e evidência reproduzível sem declarar execução | Docs/ADR, comando, estado e limitações |
| SCP-01 | Documental/inspeção; GOV-001/Issue #27 | Escopo e limites permanecem dentro da autorização | Diff de paths e revisão de contrato |
| SCP-02 | Inspeção de segurança; COMMUNICATION-CONTRACTS | Sem auth neste timebox; local/teste não exposto publicamente | Configuração/rede de ambiente futuro |
| SCP-03 | Inspeção de segurança; OBS/COMMUNICATION-CONTRACTS | Sem segredos, dados financeiros sensíveis ou payload integral em logs | Varredura autorizada e amostras sanitizadas |
| SCP-04 | Documental; ARCHITECTURE/GOV | Boundaries e dependências respeitam arquitetura aprovada | Inspeção estática e diagrama atualizado |
| §13-C1 | Concorrência C1; C1/IDE-02 | 50 envios, um efeito, snapshot/replay coerente após resolver transitórios | Respostas, ledger, barrier/processos e identidade |
| §13-C2 | Concorrência C2; CON-02 | Uma aprovada, uma rejeitada, 20.00 e um débito | Estado/ledger/version e retry |
| §13-C3 | Concorrência C3; CON-01 | Outra wallet progride enquanto lock local persiste; sem alegar throughput | Timeline/barreira e saldo de wallets independentes |
| §13-C4 | Concorrência C4; ADR-0004 | ≥3 processos reais do mesmo tipo, conexões próprias e overlap | IDs sanitizados, conexões e barrier trace |
| §13-C5 | Integração/falha C5; M2 | Crash após commit/pré-delete redeliver sem movimento duplicado | DB/inbox/broker e estado pós-restart |
| §13-C6 | Concorrência/falha C6; M5/M6 | Dois publishers fenced; send/crash pode duplicar eventId; exhaustion recuperável | Token/lease, broker, outbox e dedup |
| §13-C7 | Integração temporal C7; M7/BR-04/05 | Pending resolve/deadline/kinds/referências conforme precedência C7 | Timeline relógio DB, jobs, estado e eventos |
| §13-C8 | Integração/restart C8; PERSISTENCE | Persistência e reconciliação exata após restart | Snapshot consistente e auditoria financeira |
| ELIM-01 | Estática/arquitetura; V1/FIN-01 | Nenhuma representação monetária number/float/double | Busca estática reproduzível e revisão |
| ELIM-02 | Concorrência/integração; V3/FIN-02 | Nenhum saldo negativo sob disputa; DB também protege | Estado final e constraints |
| ELIM-03 | Concorrência/retry; V3/IDE-02 | Nenhum débito/crédito duplicado | Ledger/identidade e retry |
| ELIM-04 | Integração/restart; C8/IDE-02 | Idempotência persiste após reinício | Identidade/response snapshot e estado |
| ELIM-05 | Concorrência C4; V3 | ≥3 instâncias reais do mesmo tipo preservam invariantes | Processos/conexões/barreira e oráculo |
| ELIM-06 | Falha/integração; MSG-04/C5–C6 | Nenhum evento pré-commit | Injeção de falha e ausência/presença no broker/outbox |
| ELIM-07 | Integração/oráculo; FIN-03/API-04 | Ledger auditável e reconciliação independente | Soma reconstruída e tentativas negativas descartáveis |
| ELIM-08 | Setup/integração; STK-02/TST-02 | PostgreSQL e SQS reais na integração, sem substituição integral por mock | Imagens/serviços/versões observados |
| TL-A1 | Integração; V2/TX-01 | OPENING, unicidade, versão, constraints e imutabilidade corretos | Estado, SQL e tentativa negativa descartável |
| TL-A2 | Unitário/integração; V1/BR-01–07 | Aritmética, referências, divergência, reversão e estados válidos | Vetores, códigos, ledger e reconciliação |
| TL-A3 | Integração/contrato; IDE-02/API-03 | Payload canônico, replay snapshot, conflito e HTTP/SQS cruzado | Vetores e respostas/estado por transporte |
| TL-A4 | Concorrência/integração; C1–C8 | Oito cenários completos, OPENING separado e oráculos/barreiras | Evidências individuais por cenário |
| TL-A5 | Falhas/lifecycle; V4/V8 | Atomicidade, crash, DLQ, recovery, shutdown, health/metrics | Timelines, estado, logs e sinais |
| TL-A6 | Integração/oráculo; V5/API-04 | Reconciliação consistente detecta divergência sem reparo | Snapshot, diferença, log/métrica e fixture isolada |
| BR-A1 | Unitário; BR-01/V1 | Gramática Money, escala, limites, carry/overflow, sinais e moeda | Vetores decimais e resultados independentes |
| BR-A2 | Unitário/integração; BR-02/V1 | Cada kind/valor/referência/saldo produz efeito previsto | Matriz kind × condições, saldo e ledger |
| BR-A3 | Integração; BR-03/09/V2 | OPENING e version; incremento apenas em saldo alterado | Wallet/version/ledger/eventos |
| BR-A4 | Integração temporal; BR-04/M7 | Referência provider-scoped, elegibilidade, TTL e terminais | IDs consultados, timeline/job e codes |
| BR-A5 | Unitário/concorrência; BR-05/C2 | Reversões e disputas seguem regras sem duplicidade | Timeline/estado/ledger/reconciliação |
| BR-A6 | Unitário/integração/falhas; BR-06/M1–M8 | Transições, replay, pendência e falhas sem estado inventado | Estado, efeitos, inbox/outbox/job |
| BR-A7 | Contrato/integração; BR-07 | Fronteira de pré-aceite, codes e privacidade | Requests inválidos e ausência de transação/saldo exposto |
| BR-A8 | Contrato; BR-08 | Status mínimos por classe e lookup em todo estado | Tabela de resposta e vetores request/response |
| BR-A9 | Integração/contrato; BR-09 | OPENING via entradas, namespace e eventos conforme regra | Eventos, wallet/ledger e rejeições |
| BR-A10 | Concorrência/integração/oráculo; BR-10 | Sem duplicação/saldo negativo/histórico mutável/ACK ou evento prematuros | Falhas/retries, snapshot e broker/ledger |

Rubricas de avaliação preservadas separadamente na matriz (correção financeira, concorrência, idempotência, mensageria e falhas, modelagem e arquitetura, testes, observabilidade, documentação). Seus pontos e status não são inferidos nem alterados por esta estratégia.
