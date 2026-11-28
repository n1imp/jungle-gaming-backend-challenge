# Concorrência e idempotência durável — ARC-004

> **Estado:** proposta de desenho da Issue [#15 (ARC-004)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/15), sujeita à revisão do Tech Lead e do proprietário. Não declara implementação, migration, DDL executável, teste PostgreSQL, compatibilidade com ORM/driver ou prova de desempenho. A decisão correspondente está na [ADR 0004](adr/0004-wallet-row-locking-and-durable-idempotency.md); extensões físicas estão em [PERSISTENCE.md](PERSISTENCE.md). Este documento complementa, sem substituir, a baseline, BR-01–10, P1–P9, ADRs 0001–0003 e Q-09.

## Escopo e vocabulário

O identificador de concorrência é `walletId`. Uma UoW financeira é uma transação PostgreSQL curta que contém identidade/estado, saldo, ledger e registros inbox/outbox/snapshots aplicáveis. HTTP e SQS convergem para o mesmo comando de domínio; replays puros e consultas não executam mutações. A semântica de transporte, claim/lease, ack, TTL, DLQ, visibilidade e formato final de resposta continuam em ARC-005/006 e Q-08/Q-12.

`Idempotency-Key` identifica a tentativa externa; `externalTransactionId` preserva a identidade de negócio externa. `payload_hash` compara o payload de negócio canônico, não o envelope de transporte. Uma resposta inicial é o resultado durável da aceitação original; o snapshot terminal registra o desfecho final de uma operação inicialmente pendente. São registros diferentes quando há `PENDING_REFERENCE`.

## C1 — Unidade de escrita, isolamento e lock da wallet (Q-07)

Toda escrita financeira usa PostgreSQL `READ COMMITTED` e obtém, na linha de wallet já existente, `SELECT ... FOR NO KEY UPDATE` por `id`, antes de ler saldo, versão, referência ou fatos financeiros autoritativos. O lock permanece até commit ou rollback. Depois de uma espera, a aplicação usa a versão da linha que foi efetivamente bloqueada; um objeto já carregado em identity map não é fonte autoritativa e deve ser atualizado/refrescado no mesmo contexto transacional. Escritores de saldo, referências e reprocessamentos obedecem ao mesmo protocolo. `wallet_version` é a sequência financeira e uma guarda opcional, não substitui o lock.

```sql
-- SQL ilustrativo, não executável como migration nem promessa de SQL gerado por ORM.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT id, player_id, currency, balance_minor, version
  FROM wallets
 WHERE id = :wallet_id
 FOR NO KEY UPDATE;
-- Revalidar fatos depois de obter o lock; escrever tudo na mesma UoW.
COMMIT;
```

No PostgreSQL 18, `FOR NO KEY UPDATE` bloqueia outros escritores e locks incompatíveis da mesma linha, mas permite `FOR KEY SHARE`, usado em verificações de FK. A proteção depende de não alterar colunas de chave referenciadas. `FOR UPDATE` é mais restritivo e pode bloquear `KEY SHARE`; não foi escolhido. `READ COMMITTED` dá snapshot por statement; um locking SELECT que espera outro escritor segue a versão atualizada da linha, e `FOR NO KEY UPDATE` tem a semântica de espera/retorno de linha de `FOR UPDATE` com conjunto de conflitos mais fraco. Isso permite reler saldo e fatos sob o lock. `REPEATABLE READ` e `SERIALIZABLE` podem abortar se a linha mudou desde o início; eles exigiriam outro contrato de retry. A escolha não promete ausência de deadlocks, FIFO ou throughput.

| Estratégia | Trade-off | Decisão |
|---|---|---|
| Lock da linha wallet | Serializa todos os efeitos daquela wallet e permite revalidar saldo, referências e reversões juntos. | Escolhida: `FOR NO KEY UPDATE`. |
| `FOR UPDATE` | Lock de linha mais forte, inclusive contra `KEY SHARE` de FK. | Não escolhido: força contenção desnecessária quando as chaves não mudam. |
| Optimistic version/CAS com retry | Reduz espera em alguns padrões, mas precisa reaplicar e revalidar todo o conjunto de fatos/referências/ledger após conflito. | Não escolhido nesta decisão; nenhuma evidência de volume justifica esse custo. |
| `UPDATE` condicional isolado | Pode proteger um saldo específico, mas não serializa elegibilidade de reversões, estado, referência, ledger e outbox juntos. | Insuficiente como garantia única. |
| `SERIALIZABLE` | Detecta anomalias de serialização, podendo abortar e exigir retry integral. | Não escolhido; isolamento por wallet mais simples para as invariantes definidas. |
| Advisory/Redis/global lock | Adiciona ciclo de vida, coordenação e falhas fora da transação SQL; lock global impede paralelismo entre wallets. | Não escolhido; sem mecanismo extra-banco. |

O modo SQL real, o flush e a interação com identity map dependem de Q-11: validar em stack aprovada antes de implementação. Se o ORM não produzir o lock requerido, a port pode usar SQL parametrizado pelo mesmo contexto/UoW; não se afirma que um `LockMode` específico gere esta cláusula sem prova. Abertura é protegida por `UNIQUE(player_id,currency)`, pois ainda não existe linha wallet a bloquear. Uma wallet por UoW; consultas/replays puros não adquirem lock financeiro. FIFO do broker permanece otimização.

## C2 — Identidade do comando e resolução de conflitos (Q-02)

O header HTTP `Idempotency-Key` e o campo SQS `data.idempotencyKey` são obrigatórios. A key ausente não é gerada pelo serviço. A sugestão do README `providerId:externalTransactionId` é um valor recomendado ao cliente, não um default do servidor. Para `EXTERNAL`, a key é única por provider em `UNIQUE(provider_id,idempotency_key) WHERE origin='EXTERNAL'`; a identidade continua única por `UNIQUE(provider_id,external_transaction_id) WHERE origin='EXTERNAL'`. Cada linha aceita tem exatamente uma key e uma identidade imutáveis. Sem aliases, TTL de dedup, tabela separada de reserva ou mistura com inbox. `OPENING` usa o namespace interno existente e não tem hash/key externa.

IDs e keys são comparados exatamente, case-sensitive. Não aplicar trim, lowercase, normalização Unicode ou concatenação de strings como chave física. O mesmo valor de key em providers distintos é independente; conflito em um provider não consulta nem revela dados de outro. Limites/formato e regras de parsing de strings permanecem ARC-006/Q-11. Identidade não é autenticação; SCP-02 continua valendo.

Tabela de decisão no escopo de um provider:

| Key `K` | Identidade externa `E` | Hash canônico | Resultado |
|---|---|---|---|
| Livre | Livre | — | Reservar uma linha nova e processar. |
| Existente na mesma linha | Mesma linha | Igual | Replay imutável da linha existente. |
| Existente | Qualquer, inclusive `E` diferente | Diferente | `IDEMPOTENCY_CONFLICT` (409); precedência da key, sem sobrescrever nem revelar outro resultado. |
| Livre | Existente em outra linha | Igual ou diferente | `EXTERNAL_TRANSACTION_CONFLICT` (409); sem alias e sem retornar resultado de outra key. |
| `K` e `E` existentes em linhas distintas | Cruzadas | Qualquer | `IDEMPOTENCY_CONFLICT` (409); não fundir linhas. |
| Mesma string de key em outro provider | Livre nesse provider | Qualquer | Independente; avaliar somente o provider do comando. |

Validação estrutural precede reserva e conflito: inválido não consome identidade. Rejeição de negócio válida e terminal consome identidade; replay devolve o snapshot persistido. Conflitos não incluem saldo nem identidade de outra operação. A tabela é a interpretação documentada da exigência de key idempotente e unicidade externa do desafio.

## C3 — Canonicalização e SHA-256

Depois da validação estrutural e BR-01/02, o adaptador de entrada mapeia para uma lista permitida e o serviço calcula SHA-256 sobre UTF-8 de JSON canônico v1. O formato persistido é 64 dígitos hexadecimais minúsculos e `hash_version=1` para `EXTERNAL`; em `OPENING`, ambos são nulos. O domínio não calcula hash.

Campos incluídos: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money:{amount,currency}` e, somente quando fornecido e válido, `referenceExternalTransactionId`. Campo ausente é omitido; `null` e string vazia não equivalem à ausência. As chaves fixas são ordenadas recursivamente pela ordem lexicográfica ASCII de seus nomes (sem ordenação locale-dependent); serializar JSON compacto, sem espaços, com semântica de string de `JSON.stringify`, codificar em UTF-8 e hashear os bytes. Tipos não são coercidos. Valores mantêm grafia exata, sem trim, case-fold, normalização Unicode ou conversão. `money.amount` é string de escala 2, nunca number. Regras de JSON ambíguo, chaves repetidas/desconhecidas, NUL, Unicode inválido e limites de transporte exigem definição de entrada em ARC-006.

Excluir key/header, `messageId`, `consumerName`, `correlationId`, `causationId`, `occurredAt`, timestamps locais e metadados de transporte. Portanto, o mesmo comando HTTP e SQS converge ao mesmo hash. Não confundir com hash do envelope/inbox (Q-12). Imutabilidade de payload/hash/key e da versão do hash é enforcement físico futuro; comparação assume resistência prática a colisão SHA-256, não prova matemática. Nunca recalcular registro histórico com algoritmo/version posterior: uma futura versão preservará a capacidade de comparação na versão gravada.

### Vetores v1

Cada bloco abaixo é a string canônica exata, sem newline final. SHA-256 é calculado sobre seus bytes UTF-8. Os dados são fictícios.

**BET**

```text
{"externalTransactionId":"tx-bet-001","gameId":"game-3","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"player-42","providerId":"provider-7","roundId":"round-88","walletId":"wallet-9"}
```

```text
SHA-256 = 66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4
```

**REFUND**

```text
{"externalTransactionId":"tx-refund-002","gameId":"game-3","kind":"REFUND","money":{"amount":"25.00","currency":"BRL"},"playerId":"player-42","providerId":"provider-7","referenceExternalTransactionId":"tx-bet-001","roundId":"round-88","walletId":"wallet-9"}
```

```text
SHA-256 = e3050f0c7e8ac0da581501c1ae0200feb350975e61688544c77b4072b4e3757f
```

Reordenação de propriedades antes da canonicalização e alteração somente de metadados excluídos mantêm os vetores acima; no BET, acrescentar `correlationId` ao envelope ou fornecer as mesmas propriedades em ordem diferente não muda a string canônica nem o hash. Como mutação de campo incluído ainda válida, no BET trocar `money.amount` para `26.00` produz hash `950e29973eb6670d1c795b52591abbe6f08f11730163ce570a1120b446e6e458`. Mudar `money.currency` de `BRL` para `USD` altera os bytes, mas a operação pública USD é recusada por BR-01 antes do hash, portanto não há vetor operacional USD. Mudar qualquer outro campo aceito incluído, como kind, playerId, walletId, referência ou identidade externa, também altera bytes/hash. Valores monetários numéricos, amount fora da gramática, referência presente inválida ou campos estruturalmente inválidos são recusados antes do hash.

## C4 — Reserva atômica das duas identidades

Após validação/hash, a UoW única tenta inserir a linha `EXTERNAL` em `PENDING` com IDs solicitados, hash/key/version já presentes e sem `resolved_wallet_id` ou referência resolvida. Nenhum efeito ou snapshot é gravado ainda. Uma forma ilustrativa é `INSERT ... ON CONFLICT DO NOTHING RETURNING id`, sem conflict target para cobrir ambos os índices únicos parciais, sem `DO UPDATE`.

```sql
-- Pseudocódigo SQL: parâmetros, colunas e tabela seguem o dicionário ARC-003/004.
INSERT INTO wager_transactions (..., status, idempotency_key, payload_hash, hash_version,
                                resolved_wallet_id, reference_transaction_id)
VALUES (..., 'PENDING', :key, :sha256, 1, NULL, NULL)
ON CONFLICT DO NOTHING
RETURNING id;
```

Se a linha foi inserida, somente essa UoW pode concluí-la em estado durável permitido; `PENDING` intermediário não é visível e não pode ser commitado. Snapshot inicial, efeito, ledger, estado final, snapshot terminal quando aplicável, inbox e outbox participam do mesmo commit. Um `ON CONFLICT DO NOTHING` pode esperar por transação concorrente e não inserir embora a linha que venceu não estivesse visível no snapshot do statement. Então, ainda na mesma UoW aberta, um **novo statement** `READ COMMITTED` consulta key e identidade externa juntos (por `OR`/subconsultas em um único snapshot), classifica conforme C2 e não bloqueia wallet nem altera a linha concorrente. Replay só é classificado quando K e E apontam para a mesma linha e o hash é igual. Se nenhuma correspondência estiver visível ou houver anomalia, rollback integral e repetir o protocolo limitado numa UoW nova. Se a concorrente reverter, a inserção atual pode vencer. Na classificação sem insert, confirmar a UoW antes de responder, preservando writes inbox aplicáveis segundo ARC-005; não definir aqui ack, nem descartar a reserva inbox por regra geral. Resposta/ack exige o commit aplicável confirmado.

Uma violação única inesperada sem `ON CONFLICT` aborta a transação PostgreSQL; não capturar e continuar nessa UoW. Reverter antes de consultar/reclassificar. Não há savepoint escolhido. Não executar `SELECT`-then-`INSERT` desprotegido, não usar UPSERT que altera a identidade histórica, não commitar uma reserva intermediária. SQL é parametrizado; não se escolhe SQL final via ORM nesta etapa. O mesmo protocolo de domínio vale para HTTP/SQS; a inclusão/ordem da reserva inbox permanece ARC-005/Q-12.

## C5 — Ordem de locks, abertura e worker

Ordem lógica de uma nova operação: (1) inbox reservation se aplicável, conforme ARC-005; (2) reserva da identidade nova por insert único; (3) lock da wallet solicitada; (4) revalidar player/moeda e reler referência/fatos de reversão depois do lock; (5) aplicar domínio; (6) gravar vínculo/estado, wallet, ledger, snapshots e eventos; (7) commit; (8) responder/ack conforme política futura. Nunca manter lock da wallet enquanto aguarda identidade concorrente. Nunca lockar wallet de referência; referência elegível pertence à mesma wallet. Não manter lock de referência/transação enquanto aguarda wallet. Referência ausente ou conhecida não terminal, mas estruturalmente elegível, vira `PENDING_REFERENCE` sem espera dentro da UoW. Referência conhecida incompatível ou terminal inválida é rejeitada conforme BR-04. Não se locka wallet de outra identidade/provider nem se cria FK/efeito para referência inválida; referências elegíveis da mesma wallet são relidas após o lock da wallet solicitada.

Wallet inexistente ou incompatível resulta em `REJECTED` auditável, sem saldo, com `resolved_wallet_id` nulo; não há gap lock, criação implícita nem saldo exposto. A ausência pode ser observada antes de uma abertura ainda não commitada. Abertura usa `INSERT` protegido por `UNIQUE(player_id,currency)`. Uma concorrente vence; a outra recebe `WALLET_ALREADY_EXISTS`, sem segundo `OPENING`. Com saldo inicial positivo, `OPENING` nasce `PENDING` em memória e chega a `PROCESSED` antes do primeiro INSERT/flush; wallet v1 e registros aplicáveis são persistidos juntos conforme P2/BR-09. Com saldo zero, criar somente a wallet: não construir nem transicionar `OPENING`. Não se aplica key/hash de aposta à abertura. Commit incerto de abertura é consultado por player+currency; duplicata é conflito, sem promessa de resposta replay/201.

Fatos cross-row de reversão são lidos sob lock da wallet: escopo, estado terminal, ledger original, prazo já definido por regra vigente, reversões PROCESSED e regras BR-05. Revalidar antes de aplicar. Nenhuma consulta autoritativa é feita via snapshot anterior à espera do lock. Ausência do ledger esperado é falha de integridade, não rejeição inventada. Uma referência em outra wallet/provider não autoriza lock da wallet alheia. Não inventar elegibilidade para fato incompatível.

O worker seleciona candidatos/claim fora da UoW financeira conforme ARC-005. Não mantém lock operacional de transação enquanto espera wallet. Abre UoW, bloqueia a wallet e depois bloqueia/recarrega a própria transação; valida status/identidade/prazo atual e termina no-op se terminal. Continua a transação existente, nunca reentra no ingresso idempotente nem reserva uma segunda identidade. Retry de `PENDING_REFERENCE` que ainda não transiciona atualiza somente metadados operacionais: não repete transição/evento e não altera `initial_result`. Incompatibilidade/desaparecimento anômalo da wallet é falha de integridade, sem fabricar saldo nem rejeitar/ressuscitar silenciosamente. Redelivery não reaplica efeito. Ack, claim, due-time e visibilidade continuam Q-08/Q-12. Ordem concreta de flush, FKs e integração com o contexto ORM permanece gate Q-11; não é fixada aqui.

## C6 — Snapshots e semântica de replay (Q-03)

Toda key/payload aceita preserva a resposta **inicial** de forma durável e imutável para todos os POSTs idênticos, inclusive quando a primeira resposta foi `202 PENDING_REFERENCE` e a operação depois terminou. Essa escolha interpreta literalmente “requisição idêntica → mesma resposta” no §9 e separa o replay do POST do estado atualizado consultado por GET. Resultado terminal é armazenado separadamente para auditoria e GET; não sobrescreve a resposta inicial. Quando a primeira resposta já foi terminal, seu snapshot inicial também é o resultado terminal preservado pela BR-08.

| Primeira aceitação | Snapshot inicial | Depois da transição | POST idêntico | GET de status |
|---|---|---|---|---|
| `PENDING_REFERENCE`, 202, saldo observado 75.00 | 202/75.00 | `PROCESSED`, saldo observado final 100.00 em `terminal_result` | 202/75.00, `idempotentReplay=true` | `PROCESSED`, resultado terminal e saldo histórico 100.00 |
| Terminal `PROCESSED`, 200 | Resposta/saldo observados no aceite | Imutável | Mesma resposta/saldo inicial | Estado e resultado terminal persistidos |
| Terminal `REJECTED`, 422 | Código de negócio e resultado inicial | Imutável | Mesmo status/código/resultado | Estado/código terminal persistidos |
| `FAILED` durável, 500 | Resultado inicial, quando autorizado por C8 | Imutável | Mesma resposta inicial | Estado/código terminal persistidos |

Snapshots conceituais persistem `transactionId`, status, failureCode quando aplicável, `MoneyProps` do saldo histórico apenas quando permitido, classificação/resultado e versão do schema do snapshot. HTTP traduz o snapshot segundo BR-08/ARC-006; domínio não armazena envelope HTTP. SQS cria o mesmo snapshot semântico. Header/correlation transitórios não são dados de negócio; replay só altera o indicador `idempotentReplay`. Conflito 409, inválido 400 e falha transitória 503 não criam uma nova aceitação/snapshot.

No físico, adicionar `initial_result JSONB`, `terminal_result JSONB` e versionamento do schema de cada snapshot. Para `EXTERNAL`, `initial_result` pode ser nulo somente durante o INSERT não commitado; toda linha aceita durável que não está `PENDING` exige snapshot inicial. `terminal_result` é obrigatório para estado terminal, nulo em estado pendente; somente quando a primeira aceitação já é terminal os snapshots inicial e terminal são semanticamente equivalentes. Se a operação começou em `PENDING_REFERENCE`, o snapshot inicial permanece imutável e pode diferir do terminal. `OPENING` interno não exige snapshots de comando externo. CHECKs validam forma/compatibilidade local, com `NOT NULL`/predicados explícitos para evitar CHECK `UNKNOWN`; trigger futuro impede mudança após preenchimento. CHECK não pode provar que uma UoW não commitou `PENDING`; essa garantia é do protocolo/UoW e dos testes de integração futuros. GET/replay não alteram transação nem saldo atual.

## C7 — Proteção de transições e reversões

Sob lock da wallet, avaliar predicados vigentes e estados terminais antes de efeito. `PROCESSED`, `REJECTED` e `FAILED` não podem transitar. Permitidas: `PENDING` para `PENDING_REFERENCE`, `PROCESSED`, `REJECTED` ou `FAILED`; `PENDING_REFERENCE` para um estado terminal permitido; `OPENING` somente inserida no estado final autorizado. Os campos de identidade/payload `id`, `provider_id`, `external_transaction_id`, `requested_wallet_id`, `requested_player_id`, `currency`, `round_id`, `game_id`, `reference_external_transaction_id`, `kind`, `amount_minor`, `origin`, `idempotency_key`, `payload_hash`, `hash_version` e `created_at` são imutáveis. Vínculos resolvidos podem receber primeira atribuição legítima uma vez; snapshots podem ser preenchidos uma vez. Nunca re-hidratar via UPDATE. Transição terminal não pode modificar campos terminais. Tentativa concorrente é protegida por wallet lock e predicados do update; trigger físico futuro é segunda barreira, não mecanismo de efeito financeiro.

Em referência a uma transação, validar deterministicamente: formato/contrato antes de identidade; key antes de `externalTransactionId`; wallet ausente antes de player mismatch e currency mismatch; autorreferência, kind da referência, escopo, terminal/elegibilidade, política temporal já aprovada, valor integral de reversão, duplicidade por tipo, incompatibilidade econômica, e por fim saldo/limite. Não criar códigos ou regras além de BR-01–10. Fronteira de expiração/processamento segue Q-08/ARC-005 e BR-04; não introduzir política temporal nova. Sob o mesmo lock e ordem de leitura, aplicar BR-05: uma reversão bem-sucedida por tipo/referência, REFUND ativo versus ROLLBACK direto, rollback do refund, WIN e validação de saldo. Índice parcial `uq_processed_reversal_reference_kind` existente em ARC-003 protege mesmo tipo; a regra cross-kind continua cross-row e requer UoW protegida. Cada movimento altera saldo, wallet version e ledger atomicamente, com `before ± amount = after` e saldo não negativo; LOSS, pendência, rejeição e replay não alteram saldo/version nem criam ledger. Uma transição/evento lógico por efeito; evento só é publicável depois do commit.

## C8 — SQLSTATE, retry limitado e commit incerto

Classificar por SQLSTATE e campo estruturado de constraint, nunca parseando mensagem humana. Conflitos de identidade/abertura seguem protocolo único, não loop de retry. Violação inesperada: rollback; em contexto novo, reler fatos protegidos para classificar somente se conflito de negócio comprovado; caso contrário registrar como integridade. CHECK/FK inesperado, corrupção/mapping e erro de programação não viram rejeição. `FAILED` durável só é permitido depois de falha permanente confirmada, prova de que efeito não foi commitado e nova reserva/validação protegida que pode registrar o estado terminal. Para worker existente, lock e revalidar status antes de terminalizar. Concorrente que venceu é preservado. Erro transitório não vira FAILED.

| Condição | Tratamento proposto |
|---|---|
| `40P01` deadlock, `40001` serialization failure, `55P03` lock indisponível/lock timeout | Rollback integral conhecido; contexto/UoW nova; recarregar todos os fatos e repetir com a mesma key/hash, dentro dos limites. |
| `57014` query canceled | Distinguir deadline/lock/statement timeout de cancelamento explícito; não repetir cancelamento explícito nem timeout indiscriminadamente. |
| UNIQUE esperada de identidade/abertura | Usar protocolo de conflito e reconsulta; sem retry ilimitado. UNIQUE inesperada: rollback e investigar. |
| CHECK/FK, erro de integridade inesperado, bug/mapping | Não retry de negócio nem mascaramento; rollback e evidência operacional. |
| Exaustão de erro recuperável conhecido | `INFRASTRUCTURE_UNAVAILABLE` (503/retryable), sem gravar FAILED. Política de retry SQS permanece Q-08/Q-12. |
| Desconexão/timeout durante COMMIT (`08007` ou outcome sem confirmação) | Resultado desconhecido; descartar conexão/contexto, consultar primário por provider+key/hash/snapshot. Nunca assumir rollback ou reenviar efeitos cegamente. |

Valores iniciais configuráveis, ainda a validar em Q-11/ARC-007, não SLA: máximo 3 tentativas totais (inicial + 2 retries); full jitter exponencial em `[0,50ms]` e `[0,100ms]`; `lock_timeout=2s`, `statement_timeout=5s` por statement e orçamento monotônico total de 10s incluindo conexão/espera. Espera sempre fora da UoW/locks. Não iniciar nova tentativa sem orçamento; respeitar deadline e cancelamento do caller. Não prometer timeout estrito do COMMIT.

Em commit incerto, snapshot consultado pode confirmar resultado e então responder replay. Ausência da linha em um SELECT isolado **não** prova rollback: transação anterior pode seguir em andamento. Reutilizar a mesma identidade via reserva única para arbitrar/aguardar a anterior; responder 503 se o orçamento terminar antes de confirmação, nunca gerar nova key. Para abertura, consultar player+currency e aplicar a unicidade. Não fazer ack/publish antes de commit confirmado. Se o resultado do commit não for conhecido, evidência incerta não autoriza ack. Não se promete exactly-once de transporte.

## C9 — Fluxos

### Reserva, replay e conflito

```mermaid
flowchart TD
  A[Entrada HTTP ou SQS] --> B{Validar contrato e BR}
  B -->|inválido| X[Rejeitar sem reservar identidade]
  B -->|válido| C[Canonicalizar v1 e calcular SHA-256]
  C --> D[UoW READ COMMITTED: INSERT PENDING ON CONFLICT DO NOTHING]
  D -->|inseriu| E[Lock wallet e revalidar fatos]
  E --> F[Persistir estado, snapshots, efeito, ledger e eventos aplicáveis]
  F --> G[COMMIT]
  G -->|confirmado| H[Responder snapshot inicial]
  D -->|não inseriu| I[Novo statement RC na mesma UoW: consultar K e E juntos]
  I --> J{Classificar C2}
  J -->|K e E na mesma linha + hash igual| K[Replay inicial imutável]
  J -->|K divergente ou K/E cruzadas| L[409 IDEMPOTENCY_CONFLICT]
  J -->|E existente com outra K| M[409 EXTERNAL_TRANSACTION_CONFLICT]
  J -->|sem linha visível/anomalia| N[Rollback e retry limitado em UoW nova]
  K --> O[Confirmar commit de writes inbox aplicáveis]
  L --> O
  M --> O
  O -->|commit confirmado| P[Responder replay/conflito C2 após confirmação aplicável]
  O -->|commit incerto| Q[Recovery no orçamento original: confirmar C2 pela K/E/hash recebida; sem confirmação: 503]
  G -->|commit incerto| Q
```

### Lock e UoW de operação/reprocessamento

```mermaid
sequenceDiagram
  participant I as HTTP/SQS ingresso ou reference-worker
  participant DB as PostgreSQL
  participant W as Wallet
  participant T as Wager transaction
  I->>I: Validar contrato e canonicalizar antes da reserva
  alt payload inválido
    I-->>I: Rejeitar sem reservar identidade
  else nova operação externa
    I->>DB: BEGIN READ COMMITTED; reservar inbox aplicável conforme ARC-005
    I->>DB: INSERT PENDING + ON CONFLICT DO NOTHING RETURNING id
    alt identidade inserida
      DB->>W: SELECT wallet FOR NO KEY UPDATE
      W-->>DB: linha atual depois da espera
      I->>I: Revalidar wallet, referência e fatos de reversão
      I->>DB: Gravar estado, snapshots, efeito, ledger e outbox aplicáveis
      I->>DB: COMMIT
      alt commit confirmado
        DB-->>I: snapshot inicial durável
      else commit incerto
        Note over I,DB: Recovery usa o mesmo orçamento e a mesma K/E/hash; sem confirmação, responder 503
      end
    else DO NOTHING sem linha
      I->>DB: Novo SELECT READ COMMITTED de K e E juntos, ainda na UoW
      alt replay: K e E na mesma linha e hash igual, ou conflito K/E conforme C2
        DB-->>I: Resultado classificado por C2; sem resultado de outra identidade
        I->>DB: Confirmar writes inbox aplicáveis antes de responder
        alt commit aplicável confirmado
          DB-->>I: Responder replay inicial ou conflito C2
        else commit incerto
          Note over I,DB: Recovery da confirmação financeira e dos writes aplicáveis no mesmo orçamento; ack segue Q-12; sem confirmação, 503
        end
      else nenhuma linha visível ou anomalia
        I->>DB: ROLLBACK integral; não confirmar inbox nem responder
        Note over I,DB: Retry limitado em UoW nova somente dentro do orçamento original
      end
    end
  else worker de referência
    Note over I,DB: Seleção/claim fora da UoW financeira; não retém lock ao aguardar wallet (ARC-005)
    I->>DB: BEGIN READ COMMITTED
    DB->>W: SELECT wallet FOR NO KEY UPDATE
    W-->>DB: linha atual depois da espera
    DB->>T: Bloquear/reler transação depois da wallet
    T-->>DB: status e identidade atuais
    alt estado terminal
      Note over I,DB: No-op sem mudança; aguarda a única finalização comum da UoW
    else referência ainda ausente ou não terminal, estruturalmente elegível e dentro da política temporal futura Q-08
      I->>DB: Atualizar somente metadados operacionais; sem nova transição/evento/snapshot inicial
    else referência conhecida incompatível/terminal inválida, ou política temporal Q-08 expirada
      I->>DB: Transicionar para REJECTED; gravar terminal_result e evento, sem efeito/ledger
    else referência elegível
      I->>I: Revalidar e aplicar uma única vez
      I->>DB: Gravar transição, saldo/ledger, terminal_result e outbox
    end
    I->>DB: COMMIT antes de reportar resultado durável
  end
```

### Pseudocódigo de ingresso e recuperação

```text
validate_contract_and_business_shape(command) or reject_without_reservation
canonical = canonical_json_v1(allowlisted_business_fields(command))
hash = sha256(utf8(canonical))

for attempt in 1..3 while original_monotonic_budget_remains:
  outcome_for_this_attempt = NONE
  begin READ COMMITTED UoW
  reserve_inbox_if_applicable_without_deciding_ack_policy()  # ARC-005/Q-12
  inserted = reserve_external_identity(command, hash)  # unique indexes arbitrate K and E
  if inserted:
    wallet = lock_wallet_by_id(command.walletId, NO_KEY_UPDATE)
    refresh_from_locked_row(wallet)
    revalidate_wallet_and_reference_facts(command, wallet)
    apply_domain_once()
    persist_state_wallet_ledger_initial_snapshot_terminal_snapshot_and_outbox()
    commit
    if commit_confirmed:
      financial_result = stored_initial_snapshot
      return financial_result  # this UoW commit is confirmed; transport ack remains a separate Q-12 decision
    else:
      discard_context_and_recover_unknown_commit_within_same_attempt_budget
  else:
    # Keep this UoW open after DO NOTHING returned no row; lookup is a new RC statement.
    existing_rows = lookup_key_and_external_id_in_one_new_RC_statement_same_UoW()
    if key_and_external_id_same_row_and_hash_equal:
      outcome_for_this_attempt = existing_initial_snapshot_as_replay
    else if conflict_classified_by_C2:
      outcome_for_this_attempt = conflict_without_other_operation_details
    else:
      rollback_entire_uow
      continue  # fresh attempt-local result; only within the original attempt and time budgets
    if outcome_for_this_attempt is CONFIRMED_CONFLICT:
      outcome_for_this_attempt = C2_conflict_without_other_operation_details
    if outcome_for_this_attempt:
      commit_applicable_inbox_writes_and_finish_uow
      if commit_confirmed:
        financial_result = outcome_for_this_attempt
        return financial_result  # UoW writes are confirmed; transport ack is separate and remains Q-12
      else:
        discard_context_and_recover_unknown_commit_within_same_attempt_budget
  on_retryable_sqlstate:
    rollback_entire_uow
    wait_full_jitter_outside_uow
    reload_everything_with_same_identity_and_hash
    continue  # total attempts remain capped at 3; preserve original monotonic budget
  if_attempts_or_monotonic_budget_exhausted_without_confirmation:
    return 503_retryable_without_marking_FAILED

on_unknown_commit_within_same_attempt_and_original_monotonic_budget:
  discard_connection_and_identity_map
  if primary_lookup_confirms_replay_or_conflict_exactly_under_C2_for_incoming_provider_key_external_id_and_hash:
    return confirmed_initial_snapshot_or_C2_conflict_without_other_operation_details
  else if same_unique_reservation_protocol_can_confirm_C2_within_budget:
    arbitrate_using_exact_incoming_provider_key_external_id_and_hash
  else: return 503
  # Apply the same UoW/inbox confirmation rules before responding; ack remains Q-12.
  # Any recovery reservation consumes one of the same 3 total attempts and original budget; never recurse/reset either.
  # Never treat uncertainty as replay under another K/E/hash.
```

### Pseudocódigo de abertura e worker

```text
open_wallet(player, currency, initial_balance):
  begin READ COMMITTED UoW
  insert wallet(player, currency, version=1) under UNIQUE(player_id, currency)
  if initial_balance > 0:
    construct OPENING as PENDING in memory; transition to PROCESSED before INSERT/flush
    insert OPENING + one CREDIT ledger + applicable outbox atomically
  else:
    persist wallet only; do not construct or transition OPENING
  commit; on unique conflict rollback and return WALLET_ALREADY_EXISTS
  on uncertain commit query player+currency; never create a second opening

reprocess(existing_transaction_id):
  select candidate/claim outside financial UoW (ARC-005)
  begin READ COMMITTED UoW
  lock existing wallet FOR NO KEY UPDATE
  then lock/re-read transaction; if terminal, commit no-op without transition/event/snapshot change
  if wallet is missing: report integrity failure; do not fabricate balance or continue
  refresh wallet and transaction; revalidate current reference and policy
  if reference is absent or non-terminal but structurally eligible and still within future Q-08 policy:
    update only operational metadata; do not transition, emit an event, or change initial_result
  else if reference is known incompatible/terminal-invalid or future Q-08 policy has expired:
    transition to REJECTED; persist terminal_result and one event; no wallet effect or ledger
  else:
    apply one effect or eligible terminal transition
  do not rewrite initial_result or emit another PendingReference event
  commit before worker reports durable outcome; ack policy remains Q-12
```

### Matriz de testes futuros (não executados nesta missão)

| Concorrência/falha | Invariante/evidência esperada |
|---|---|
| 50 BET idênticas em pelo menos 3 instâncias | Uma identidade/efeito/débito, demais replay, snapshot inicial invariável. |
| Duas BET de 80.00 contra saldo 100.00 | Uma `PROCESSED`, uma `REJECTED INSUFFICIENT_FUNDS`, saldo 20.00, um débito além do `OPENING`. |
| Wallets diferentes concorrentes | Progresso independente, sem lock global. |
| Mesma key, payload diferente (inclui outro wallet/E); mesma E com outra key (payload igual/diferente); K/E cruzadas | C2 classifica conflitos sem efeito, alias ou vazamento. |
| Mesmo valor de key em providers distintos | Operações independentes. |
| Corrida de abertura player+currency | Uma wallet e no máximo um `OPENING`; segunda chamada é conflito. |
| Replay inicial pendente depois de terminalização + GET; dois workers/redelivery | POST preserva snapshot inicial; GET mostra terminal; um único efeito/transition event. |
| Referência chega enquanto worker e comando concorrem | Wallet lock revalida referência; não há efeito duplicado nem lock cruzado. |
| REFUND vs ROLLBACK direto, rollback do refund e terceira reversão | BR-05, índice e invariantes cross-row mantidos serialmente. |
| Lock timeout/deadlock, atomicidade parcial, crash antes/depois do commit | Retry limitado integral ou recovery incerto; wallet/ledger/inbox/outbox/snapshot reconciliam. |
| Constraint direta e mutação de snapshot/identidade terminal | DB futura rejeita; nenhum saldo, ledger, snapshot ou evento duplicado. |

Todos exigem integração PostgreSQL com conexões/instâncias independentes e barreiras controladas. Nenhum cenário concorrente foi executado por esta Issue. Testes reais ficam ARC-007/Q-11; cenários de entrega seguem ARC-005/Q-08/Q-12.

## C10 — Rastreabilidade e status

| Decisões | Requisitos/rastreabilidade |
|---|---|
| C1, C5, C7, C8 | CON-01/02, FIN-02/03/04, TX-01–07, BR-01–10, ELIM-02/03/05. |
| C2–C4, C6 | IDE-01/02, API-03, TL-A3, BR-A5/A6/A8/A10, ELIM-03/04. |
| C5, C8, C9 | MSG-02/04/05, EVT-01/02, TST-01–05, TL-A2/A4/A5, ELIM-06. |
| C10 | Preserva Q-09 e as cinco decisões REQ-002; resolve Q-02/Q-03/Q-07 no desenho, condicionadas à integração; mantém Q-08/Q-11/Q-12/Q-13 abertas. |

A [matriz de aceitação](ACCEPTANCE-MATRIX.md) muda apenas bloqueios cuja dependência de desenho terminou. Status continua `NOT_IMPLEMENTED`, nunca `PASS`: decisões documentais e vetores não são teste do sistema. BR-A6, BR-A10, TL-A4/A5 e critérios de mensagens continuam bloqueados por Q-08/Q-12 onde aplicável. Q-09 e ADRs 0001–0003 permanecem preservados.

## Base técnica e limites de validação

A semântica do SQL ilustrativo foi comparada à documentação oficial do [PostgreSQL 18: row-level locks](https://www.postgresql.org/docs/18/explicit-locking.html), [transaction isolation](https://www.postgresql.org/docs/18/transaction-iso.html), [`INSERT ... ON CONFLICT`](https://www.postgresql.org/docs/18/sql-insert.html) e [SQLSTATE](https://www.postgresql.org/docs/18/errcodes-appendix.html). Essas páginas confirmam as regras de lock/snapshot descritas acima; não comprovam execução na versão de runtime escolhida. O escopo do desafio, §§8–9, está no [README oficial](https://github.com/junglegaming/backend-challenge/blob/main/README.md). Diagramas Mermaid foram revisados textualmente; renderer não foi instalado nem executado.
