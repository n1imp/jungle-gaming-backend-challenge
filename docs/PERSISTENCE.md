# Desenho de persistência PostgreSQL — ARC-003

> Estado: P1–P9/ARC-003 e as decisões de desenho ARC-004 estão integradas na main. A extensão ARC-005 abaixo é proposta sujeita à revisão do Tech Lead e do proprietário. Este documento contém desenho lógico/físico e exemplos SQL ilustrativos; não é migration, DDL executável, nem evidência de compatibilidade com versão de PostgreSQL, driver ou ORM. Consulte as [ADR 0003](adr/0003-postgresql-integrity-and-ledger-order.md), [ADR 0004](adr/0004-wallet-row-locking-and-durable-idempotency.md) e [ADR 0005](adr/0005-durable-messaging-and-recovery.md). Não altera requisitos, regras BR ou arquitetura macro.

## Escopo

PostgreSQL é fonte de verdade do saldo materializado, transações financeiras, ledger e integração durável. Cinco tabelas formam o schema nuclear: `wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages` e `outbox_messages`. ARC-004 estabelece identidade durável e snapshots na própria `wager_transactions`; DDL e execução permanecem futuros. Claim, entrega, ack, retry, DLQ e extensões inbox/outbox/job são detalhados como proposta ARC-005 nesta página e em [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md). Não criar tabelas fictícias de provider/player/game/round.

## Decisões P1–P9

| Decisão | Registro |
|---|---|
| P1 — Money físico e mapping exato | `NUMERIC` sem typmod, cents inteiros, checks de faixa/integralidade, `TEXT` currency e roundtrip string/bigint sem float; Q-11 gate real. |
| P2 — Schema e chaves | Cinco tabelas, dicionário com nullability/PK/FKs/checks/uniqueness, requested vs resolved, campos por origem/estado; identidade/snapshots complementados em ARC-004. |
| P3 — Integridade local e cross-row | UNIQUE/FKs/checks locais; invariantes entre linhas atribuídas à UoW, lock wallet e reconciliação. |
| P4 — Ledger append-only | Runtime não-owner sem mutações, trigger contra UPDATE/DELETE/TRUNCATE, migrations separadas; limites de owner documentados. |
| P5 — Cursor ledger | `wallet_version` local monotônica, keyset DESC e high-water; default 50, min 1, max 100, invalidez rejeitada. |
| P6 — Reconciliação | Transação curta RR read-only para snapshot, soma exata signed ampla, diferença decimal string e sem reparo. |
| P7 — Índices, mapping, UoW | Matriz query-índice, mapper independente, EntityManager transaction-scoped e lock de escrita ARC-004; MikroORM candidato, TypeORM fallback, sem versão fixada. |
| P8 — Migrations e privilégios | Plano versionado up/down inverso fora do runtime, owners/roles separados e testes reais futuros explicitados. |
| P9 — Rastreabilidade/Q-09 | Mapa requisitos/invariantes/provas futuras; decisão Q-09 no nível de desenho aprovada e integrada, sem afirmar implementação. |

## Diagrama de relações

```mermaid
erDiagram
  WALLETS o|--o{ WAGER_TRANSACTIONS : "resolved wallet; zero for audit-only rows"
  WALLETS ||--o{ WALLET_LEDGER_ENTRIES : "owns entries"
  WAGER_TRANSACTIONS ||--o| WALLET_LEDGER_ENTRIES : "at most one financial effect"
  WAGER_TRANSACTIONS o|--o{ WAGER_TRANSACTIONS : "optional reference"
  INBOX_MESSAGES {
    string consumer_name PK
    string message_id PK
  }
  OUTBOX_MESSAGES {
    string id PK
  }
```

`resolved_wallet_id` é opcional para preservar rejeição auditável de identidade ausente/incompatível; `requested_wallet_id` e `requested_player_id` registram o pedido sem afirmar que a wallet existe. Um ledger sempre referencia wallet e transação reais. Inbox/outbox compartilham atomicidade via UoW quando aplicável, sem FK que invente relação de domínio. A cardinalidade lógica não implica cascade; constraints físicas estão descritas a seguir.

## Convenções físicas

- IDs internos/externos são `TEXT` opaco, comparados exatamente; IDs internos são gerados pela aplicação. Não se exige UUID nem normalização case-insensitive. Forma, tamanho máximo prático e limites de índice precisam de Q-11/ARC-006 antes do DDL final; identidade usa collation determinística e sensível a maiúsculas.
- Instantes são `TIMESTAMPTZ` explícitos. Timestamp é dado de auditoria, não ordem financeira. Valores monetários guardam centavos em `NUMERIC` sem typmod; faixa e integralidade são checks locais.
- `version` e `wallet_version` são contadores não monetários `BIGINT NOT NULL` entre 1 e 9007199254740991 (SAFE_INTEGER máximo), para roundtrip seguro com o `number` do modelo futuro. Ao limite, falhar/anomalia: nunca wrap, truncar ou inventar código de negócio. `attempts` é contador >= 0, também sem wrap silencioso.
- Constraints e índices têm nomes explícitos. FKs usam `ON UPDATE NO ACTION ON DELETE NO ACTION`, sem cascades. FKs compostas opcionais declaram `MATCH SIMPLE`; se qualquer coluna de origem for NULL, a FK não verifica a linha. Checks de coerência de opcionalidade são separados.
- PostgreSQL considera um `CHECK` satisfeito tanto com `TRUE` como com `NULL`/UNKNOWN. Colunas obrigatórias precisam de `NOT NULL` próprio; checks opcionais usam predicados explícitos. `CHECK` não garante condições que consultam outras linhas.

## Dicionário físico e constraints

### `wallets`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` | `TEXT` | Não | PK; ID opaco gerado pela aplicação. |
| `player_id` | `TEXT` | Não | `ck_wallet_player_id_nonempty`: não vazio; comparação exata; parte de unicidade por currency. |
| `currency` | `TEXT` | Não | CHECK sob collation `C` para 3 letras ASCII maiúsculas; estrutura não prova ISO. Domínio valida código e BRL-only na entrada. |
| `balance_minor` | `NUMERIC` | Não | Centavos >= 0, <= Money.MAX_MINOR e integral; CHECK local. Escrita financeira pela UoW. |
| `version` | `BIGINT` | Não | `ck_wallet_version_safe`: entre 1 e SAFE_INTEGER_MAX; abertura começa em 1, movimento altera junto ao saldo. |
| `created_at` | `TIMESTAMPTZ` | Não | Instante explícito de criação. |
| `updated_at` | `TIMESTAMPTZ` | Não | Instante explícito da última mutação materializada. |

Chaves: PK `(id)`, `UNIQUE(player_id,currency)`, `UNIQUE(id,player_id,currency)` e `UNIQUE(id,currency)`. As duas últimas repetem prefixo da PK intencionalmente para serem alvos legais das FKs compostas e garantir player/currency da mesma wallet. Não duplicar índices equivalentes.

### `wager_transactions`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` | `TEXT` | Não | PK; ID interno opaco. |
| `requested_wallet_id` | `TEXT` | Não | Identidade solicitada, não FK; preserva rejeição sem wallet inventada. Não vazio. |
| `requested_player_id` | `TEXT` | Não | Escopo solicitado, também componente da FK composta opcional. |
| `resolved_wallet_id` | `TEXT` | Sim | FK `MATCH SIMPLE` composta `(resolved_wallet_id,requested_player_id,currency)` -> wallet `(id,player_id,currency)`; CHECK nulo ou igual a `requested_wallet_id`. Pode ser nulo em ausência/incompatibilidade auditável ou FAILED; PROCESSED sempre resolvida. |
| `currency` | `TEXT` | Não | 3 letras ASCII maiúsculas; currency estrutural. |
| `amount_minor` | `NUMERIC` | Não | `ck_wager_amount_minor`: centavos inteiros, 0..M para LOSS e 1..M para OPENING/BET/WIN/REFUND/ROLLBACK. |
| `origin` | `TEXT` | Não | CHECK fechado `EXTERNAL` ou `INTERNAL_OPENING`. |
| `kind` | `TEXT` | Não | CHECK fechado segundo BR: OPENING/BET/WIN/LOSS/REFUND/ROLLBACK. |
| `status` | `TEXT` | Não | CHECK fechado conforme BR-06; desenho de transições definido em ARC-004, com enforcement futuro por UoW e trigger compatível. |
| `provider_id` | `TEXT` | Sim | EXTERNAL obrigatório, INTERNAL_OPENING nulo; igualdade exata. |
| `external_transaction_id` | `TEXT` | Sim | EXTERNAL obrigatório, INTERNAL_OPENING nulo; não vazio e preservado. |
| `round_id` | `TEXT` | Sim | Obrigatório para EXTERNAL e preservado; fisicamente nullable somente para INTERNAL_OPENING sem round fictício. |
| `game_id` | `TEXT` | Sim | Obrigatório para EXTERNAL e preservado; fisicamente nullable somente para INTERNAL_OPENING sem game fictício. |
| `reference_external_transaction_id` | `TEXT` | Sim | Nulo ou não vazio; lookup/auditoria. Não é FK. Obrigatório para PENDING_REFERENCE e quando kind/regra exige. |
| `idempotency_key` | `TEXT` | Sim | Obrigatória para EXTERNAL segundo IDE-01; INTERNAL_OPENING nulo. Escopo provider-scoped e reserva conforme desenho ARC-004. |
| `payload_hash` | `TEXT` | Sim | Obrigatório para EXTERNAL, INTERNAL_OPENING nulo; SHA-256 lowercase de 64 hex sobre JSON canônico v1 conforme ARC-004. |
| `hash_version` | `SMALLINT` | Sim | `1` para EXTERNAL; nulo em INTERNAL_OPENING; CHECK de coerência com `origin`; imutável. |
| `initial_result` | `JSONB` | Sim | Snapshot conceitual da primeira resposta EXTERNAL aceita, versionado por dentro; pode ser nulo apenas no INSERT PENDING ainda não commitado. Obrigatório e objeto para PENDING_REFERENCE e estados terminais; imutável após preenchido. INTERNAL_OPENING mantém NULL. |
| `terminal_result` | `JSONB` | Sim | Snapshot do resultado final; nulo em PENDING/PENDING_REFERENCE e objeto em estado terminal EXTERNAL; imutável após preenchido. INTERNAL_OPENING mantém NULL. |
| `reference_transaction_id` | `TEXT` | Sim | FK self para `id`; somente referência resolvida aplicável. Sem referência ausente inventada. |
| `failure_code` | `TEXT` | Sim | `ck_wager_status_failure_code`: REJECTED exige código de negócio BR-07; FAILED exige `PERMANENT_PROCESSING_FAILURE`; PROCESSED e pendentes nulo. |
| `created_at` | `TIMESTAMPTZ` | Não | Recebimento/criação explícitos. |
| `processed_at` | `TIMESTAMPTZ` | Sim | Presente em PROCESSED; nulo nos demais estados segundo BR-06. |

Constraints/FKs: `pk_wager_transactions(id)`; `uq_wager_resolved_wallet_currency(id,resolved_wallet_id,currency)` como alvo do FK do ledger; `fk_wager_resolved_wallet_player_currency` composta `MATCH SIMPLE (resolved_wallet_id,requested_player_id,currency) -> wallets(id,player_id,currency)`; `fk_wager_reference_transaction` self FK `reference_transaction_id -> wager_transactions(id)`, sem cascade; `ck_wager_resolved_wallet_is_requested` exige nulo ou igualdade com `requested_wallet_id`. `uq_internal_opening_wallet` é parcial por `resolved_wallet_id` onde `origin='INTERNAL_OPENING'`; `uq_external_provider_transaction` é parcial por `(provider_id,external_transaction_id)` onde `origin='EXTERNAL'`; novo índice proposto `uq_external_provider_idempotency_key` é parcial por `(provider_id,idempotency_key)` onde `origin='EXTERNAL'`. A unicidade externa e a key são independentes, não há aliases. O ingresso usa um único `INSERT ... ON CONFLICT DO NOTHING RETURNING id` para que ambos arbitrem; em conflito sem linha retornada, uma nova instrução `READ COMMITTED` consulta as duas identidades no mesmo snapshot. Sem `DO UPDATE` e sem SELECT-then-INSERT desprotegido. Cada CHECK/FK/UNIQUE e seu owner lógico estão identificados no dicionário; checks abaixo apenas ilustram suas expressões.

Índice único parcial `uq_processed_reversal_reference_kind` em `(reference_transaction_id,kind)` com predicado `WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')`: exige referência resolvida para reversões PROCESSED; pendências/rejeições não consomem limite. Não garante a regra cross-kind REFUND ativo versus ROLLBACK direto, que exige mesma proteção concorrente por walletId ARC-004. Um índice não único em `reference_transaction_id` é candidato para lookup de referências/filhos.

| Origem/estado | Requisitos de nullability e coerência |
|---|---|
| EXTERNAL, qualquer estado | provider, externalTransactionId, wallet/player/round/game IDs, idempotency key, payloadHash e hash_version NOT NULL; `hash_version=1`, payloadHash SHA-256 lowercase de 64 hex; kind público, nunca OPENING; referência por kind. |
| EXTERNAL, estado durável PENDING_REFERENCE | `processed_at` e `failure_code` SQL NULL; referência externa fornecida; `initial_result` objeto e `terminal_result` SQL NULL. |
| EXTERNAL, estado terminal | Mesmas identidades e hash obrigatórios; `initial_result` e `terminal_result` objetos JSONB, shapes e versões válidos e compatíveis com os estados gravados; em terminalização no ingresso os snapshots são semanticamente iguais, após pendência o snapshot inicial permanece intacto e o terminal descreve o desfecho atual. |
| EXTERNAL, PENDING intermediário | `processed_at`, `failure_code`, `initial_result` e `terminal_result` SQL NULL somente durante o INSERT/UoW ainda não commitado. Não é estado durável aceito: o fluxo deve terminalizar ou gravar PENDING_REFERENCE antes do commit. Um CHECK local não garante essa regra de commit. |
| INTERNAL_OPENING | `hash_version`, `payload_hash`, `initial_result` e `terminal_result` SQL NULL; kind OPENING, amount >0, wallet resolvida real, provider/external IDs, round/game IDs, key e referências externas/internas nulos; status PROCESSED no commit de criação. Uma abertura por wallet. Abertura zero cria apenas wallet v1, sem construir/transicionar OPENING, linha de transação ou ledger. Para saldo positivo, no domínio OPENING nasce PENDING e transiciona em memória a PROCESSED antes do primeiro INSERT/flush da transação; a UoW persiste somente o estado final junto com wallet v1, ledger e outbox. Não inserir PENDING intermediário nem postergar CHECK até commit: PostgreSQL CHECK não é deferrable ([documentação](https://www.postgresql.org/docs/18/sql-set-constraints.html)). Validar ordem de flush/FKs no gate Q-11. |
| PROCESSED (inclui LOSS) | wallet resolvida, processed_at presente, failure_code nulo; OPENING/BET/WIN/REFUND/ROLLBACK produzem exatamente um ledger e LOSS nenhum movimento. Correspondência do efeito é UoW/cross-row, não check isolado. |
| REJECTED | `failure_code` obrigatório e pertencente à classe negócio do catálogo BR-07; `processed_at` nulo; `resolved_wallet_id` pode ser nula. Carteira ausente/incompatível não fabrica vínculo. |
| FAILED | `failure_code='PERMANENT_PROCESSING_FAILURE'` e `processed_at` nulo; `resolved_wallet_id` pode ser nula. |

Predicados locais futuros devem ser null-safe e rejeitar JSON `null`: por exemplo, aceitar um snapshot somente com `col IS NOT NULL AND jsonb_typeof(col) = 'object'`; ausência deve ser testada com `IS NULL`, sem depender de CHECK `UNKNOWN`. Exigir `hash_version IS NOT NULL AND hash_version = 1` e hash lowercase com exatamente 64 hex em EXTERNAL, e ambos SQL NULL em INTERNAL_OPENING. Para EXTERNAL, o estado durável PENDING_REFERENCE exige objeto `initial_result` e SQL NULL `terminal_result`; estados terminais exigem ambos objetos. O shape versionado contém `snapshotVersion`, `transactionId`, status, failure code quando aplicável, resultado/classificação e saldo histórico em `MoneyProps` somente quando permitido; snapshot inicial descreve a resposta de aceite e o terminal descreve o estado terminal atual. Quando a primeira aceitação já é terminal, os dois JSONB são semanticamente iguais; após PENDING_REFERENCE, o snapshot inicial é imutável e pode diferir do terminal. INTERNAL_OPENING mantém ambos SQL NULL. `PENDING` é somente o INSERT intermediário não commitado: CHECK local não consegue distinguir duração/commit da linha; impedir seu commit é contrato da UoW, a demonstrar em teste futuro. O conteúdo HTTP/envelope final fica ARC-006.

Proteção futura de imutabilidade para `wager_transactions`: após persistir, proibir alteração de `id`, `provider_id`, `external_transaction_id`, `requested_wallet_id`, `requested_player_id`, `currency`, `round_id`, `game_id`, `reference_external_transaction_id`, `kind`, `amount_minor`, `origin`, `idempotency_key`, `payload_hash`, `hash_version`, `created_at` e de cada snapshot após seu primeiro preenchimento; também proteger quaisquer campos terminais. Permitir somente primeira atribuição dos vínculos resolvidos válidos e transições BR-06 permitidas. Estado terminal e dados terminais não mudam. O trigger de transição futuro não substitui a UoW nem aplica efeitos financeiros. A role runtime permanece não-owner, sem `DELETE`/`TRUNCATE`; DDL e trigger executáveis não fazem parte desta issue.

Combinações locais acima são checks sobre as colunas da mesma linha. Origem/kind/status closed-set, regras de referências e nullability usam predicados explícitos, sem depender de UNKNOWN. IDs internos e externos obrigatórios são não vazios: `id`, `requested_wallet_id`, `requested_player_id` e, quando EXTERNAL, `provider_id`, `external_transaction_id`, `round_id`, `game_id`, `idempotency_key` e `payload_hash`; chaves opcionais presentes também são não vazias. Não gravar vínculo de referência ou wallet falso só para satisfazer FK. CHECKs não consultam a transação referenciada para provar escopo, status, kind, valor ou elegibilidade; aplicação verifica sob proteção ARC-004. Self-reference é proibida pela regra local quando interna; rejeição auditável de payload self-reference permanece representável sem FK resolvida. O trigger futuro protege UPDATEs sem impedir o INSERT do snapshot OPENING final autorizado nem exigir que rehydrate dispare transição; integração e enforcement operacional seguem ARC-007/Q-11.

Para `wager_transactions`, a role runtime não é owner e não recebe `DELETE` nem `TRUNCATE`; isso protege também registros sem ledger, como LOSS, REJECTED e FAILED. `INSERT` e `UPDATE` ficam limitados ao necessário para criação e transições autorizadas. Trigger futuro protege campos de identidade e estados terminais conforme BR-06, sem impedir o INSERT do snapshot OPENING final nem operações legítimas futuras. Testes futuros devem tentar `DELETE` e `TRUNCATE` SQL diretos com a role runtime, além de validar a proteção por trigger para mutações indevidas; nenhum grant ou trigger é criado nesta entrega.

### `wallet_ledger_entries`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` | `TEXT` | Não | PK. |
| `wallet_id` | `TEXT` | Não | Parte da FK de wallet e unique de versão. |
| `transaction_id` | `TEXT` | Não | FK composta à transação com mesma wallet/currency; UNIQUE(transaction_id), pois uma transação produz no máximo um lançamento. |
| `currency` | `TEXT` | Não | CHECK estrutural e igualdade via FK. |
| `direction` | `TEXT` | Não | CHECK `DEBIT` ou `CREDIT`. |
| `amount_minor` | `NUMERIC` | Não | `ck_entry_amount_minor`: centavos inteiros >0 e <= Money.MAX_MINOR. |
| `balance_before_minor` | `NUMERIC` | Não | Centavos inteiros >=0 e <= máximo. |
| `balance_after_minor` | `NUMERIC` | Não | Centavos inteiros >=0 e <= máximo. |
| `wallet_version` | `BIGINT` | Não | 1..SAFE_INTEGER_MAX; versão local do efeito. |
| `created_at` | `TIMESTAMPTZ` | Não | Timestamp auditável; não ordena o ledger. |

PK `(id)`; `UNIQUE(transaction_id)`; `UNIQUE(wallet_id,wallet_version)`; FK `(wallet_id,currency) -> wallets(id,currency)`; FK `(transaction_id,wallet_id,currency) -> wager_transactions(id,resolved_wallet_id,currency)` com alvo UNIQUE correspondente. Todas as colunas de FK do ledger são NOT NULL, então a checagem nunca é omitida. CHECK local exige amount >0 e equação `before - amount = after` em DEBIT ou `before + amount = after` em CREDIT, além de faixas. Isso não prova que o saldo corrente da wallet seja o último after nem que status/kind da transação combine com a entrada.

`ck_ledger_wallet_version_safe` limita `wallet_version` a 1..9007199254740991; `ck_entry_amount_minor` impõe magnitude integral positiva até M. `ck_ledger_balance_equation` usa `NUMERIC` exato e limita before/after a 0..M:

```sql
CONSTRAINT ck_ledger_balance_equation CHECK (
  balance_before_minor BETWEEN 0 AND 99999999999999999999
  AND balance_after_minor BETWEEN 0 AND 99999999999999999999
  AND balance_before_minor = trunc(balance_before_minor)
  AND balance_after_minor = trunc(balance_after_minor)
  AND ((direction = 'DEBIT' AND balance_before_minor - amount_minor = balance_after_minor)
       OR (direction = 'CREDIT' AND balance_before_minor + amount_minor = balance_after_minor))
)
```

### `inbox_messages`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `consumer_name` | `TEXT` | Não | Nome estável do consumidor. |
| `message_id` | `TEXT` | Não | Identidade de transporte opaca. |
| `payload_hash` | `TEXT` | Não | SHA-256 lowercase de 64 hex dos bytes UTF-8 originais; retry não altera. |
| `hash_version` | `SMALLINT` | Não | Default conceitual `1`; CHECK `=1` nesta proposta. |
| `received_at` | `TIMESTAMPTZ` | Não | Relógio DB na primeira reserva; imutável. |
| `disposition` | `TEXT` | Sim | `DEFAULT NULL`; ao concluir `ACK` ou `DLQ`; nulo somente na linha transitória não commitada. Imutável ao concluir. |
| `processed_at` | `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; instante DB da conclusão; pareado com disposition/outcome. |
| `outcome_code` | `TEXT` | Sim | `DEFAULT NULL`; código/classificação fechada de transporte ou negócio; sem criar failureCode BR; pareado com conclusão. |
| `transaction_id` | `TEXT` | Sim | `DEFAULT NULL`; referência lógica auditável opcional; sem FK obrigatória. |

PK composta `(consumer_name,message_id)` é dedup durável; não confundir com idempotência de comando. Sem FK fictícia a wager transaction. Checks locais exigem hash/version válidos e `disposition`, `processed_at`, `outcome_code` todos nulos ou todos completos; JSON/resultado ausente não é inferido. A linha incompleta existe apenas dentro da UoW de reserva/conclusão e não pode ser commitada como resultado final. Identidade, hash, versão, received_at e resultado final são imutáveis; duplicata consulta a vencedora em nova instrução READ COMMITTED. Sem TTL nem purge. Runtime tem INSERT/SELECT e UPDATE restrito à única conclusão de linha transitória dentro da UoW; não pode alterar linha concluída nem executar DELETE/TRUNCATE.

### `outbox_messages`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` (= eventId estável) | `TEXT` | Não | PK; não manter coluna event_id duplicada. |
| `aggregate_id` | `TEXT` | Não | ID opaco; sem FK polimórfica. |
| `event_type` | `TEXT` | Não | Tipo concreto/versionado conforme ARC-006. |
| `payload` | `JSONB` | Não | Objeto serializável; dinheiro usa MoneyProps decimal string, nunca JSON number/bigint cru. |
| `occurred_at` | `TIMESTAMPTZ` | Não | Instante explícito. |
| `destination` | `TEXT` | Não | Fixo `wager-events.fifo` nesta proposta. |
| `message_group_id` | `TEXT` | Não | Group FIFO calculado antes do enqueue; imutável. |
| `dedup_id` | `TEXT` | Não | SHA-256 do eventId; imutável. |
| `enqueued_at` | `TIMESTAMPTZ` | Não | Relógio DB; ordenação/auditoria da fila. |
| `attempts` | `BIGINT` | Não | Default conceitual 0; CHECK 0..8 por generation, sem overflow. Claim incrementa antes de rede. |
| `retry_generation` | `BIGINT` | Não | Default 0; CHECK >=0 e incremento protegido contra BIGINT_MAX. |
| `total_claims` | `BIGINT` | Não | Default 0; monotônico, CHECK >=0 e overflow rejeitado. |
| `next_attempt_at` | `TIMESTAMPTZ` | Não | Devido inicial no enqueue; sem NULL em READY/LEASED. Reagendamento usa relógio DB/backoff. |
| `lease_token` | `TEXT` | Sim | `DEFAULT NULL`; token único por claim; pareado null-safe com lease_until. |
| `lease_until` | `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; prazo de lease via clock DB fresco. |
| `published_at` | `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; definido após confirmação SendMessage e finalização fenced. |
| `exhausted_at` | `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; esgotamento após oito claims sem confirmação persistida de publicação; a entrega externa pode ter ocorrido. |
| `last_error_code` | `TEXT` | Sim | `DEFAULT NULL`; código sanitizado e controlado; sem payload/secreto. |

`id` (=eventId), `aggregate_id`, `event_type`, `payload`, `occurred_at`, `destination`, `message_group_id`, `dedup_id` e `enqueued_at` são imutáveis após enqueue. `payload` é objeto JSONB com `CHECK (jsonb_typeof(payload) = 'object')` e `NOT NULL`. Metadados mutáveis são attempts/generation/total_claims, due, lease, estados published/exhausted e erro sanitizado; updates são condicionais a token/generation atuais. Checks null-safe exigem lease token/prazo ambos NULL ou ambos presentes; published/exhausted mutuamente exclusivos; estados terminais sem lease; counters em faixa e attempts 0..8. READY exige due não nulo. Claim: não terminal, due `<= db_now`, attempts `<8`, lease ausente ou expirada. Sweep: não terminal, attempts `=8`, lease ausente/expirada, marca EXHAUSTED sem novo claim. Índice candidato de claim: `(next_attempt_at,enqueued_at,id)` com predicado estático `published_at IS NULL AND exhausted_at IS NULL`; índice de sweep parcial para o mesmo predicado e attempts pode ser avaliado. Predicados não usam `now()` volátil. `outbox_rearm_audit` conserva cada ator/timestamp/motivo/generation; rearm e atualização do evento são atômicos, sem apagar histórico ou rearmar PUBLISHED. Nenhum CHECK pretende assegurar coerência cross-row com wager/ledger.

### `pending_reference_jobs` e `outbox_rearm_audit`

| Tabela/coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `pending_reference_jobs.transaction_id` | `TEXT` | Não | PK e FK real a `wager_transactions(id)`, sem cascade; um por pendência. |
| `pending_since`, `created_at`, `expires_at` | `TIMESTAMPTZ` | Não | Registrados pelo relógio DB; `created_at` acompanha criação do job, `pending_since` marca primeira pendência e `expires_at=pending_since+TTL`; todos imutáveis. TTL inicial 15 min. |
| `attempts` | `BIGINT` | Não | Default 0, >=0; incremento protegido de overflow em cada claim. |
| `next_attempt_at` | `TIMESTAMPTZ` | Não | Due obrigatório; sempre filtra claim inclusive após TTL/backoff de infraestrutura. |
| `lease_token`, `lease_until` | `TEXT`, `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; ambos nulos ou ambos presentes; token único por claim. |
| `completed_at`, `blocked_at` | `TIMESTAMPTZ` | Sim | `DEFAULT NULL`; mutuamente exclusivos; estado terminal não mantém lease. |
| `last_error_code` | `TEXT` | Sim | `DEFAULT NULL`; código sanitizado, nunca erro/payload sensível. |
| `outbox_rearm_audit.event_id` | `TEXT` | Não | FK à outbox `id`, sem cascade; histórico append-only. |
| `actor_id`, `requested_at`, `reason` | `TEXT`, `TIMESTAMPTZ`, `TEXT` | Não | Ator e razão não vazios; timestamp DB; mudança e audit commitam juntos. |
| `previous_generation`, `new_generation` | `BIGINT`, `BIGINT` | Não | `new_generation=previous_generation+1`; overflow bloqueia; único por evento/generation. |

`outbox_rearm_audit` usa PK/UNIQUE `(event_id,new_generation)`; `previous_generation` registra a geração esgotada, `new_generation=previous_generation+1`, com `CHECK` de sequência segura e restrição única. `pending_reference_jobs` exige `completed_at`/`blocked_at` coerentes e sem lease em estados finais. `CHECK`s locais não asseguram que a wager esteja pendente/terminal correspondente; lock/UoW wallet → wager → job e verificação do estado fazem essa regra. Runtime não apaga histórico de rearm; `outbox_rearm_audit` é append-only sob privilégios mínimos. Campos de identidade/deadline não são atualizáveis. Claim parcial candidato: índice `(next_attempt_at, expires_at, transaction_id)` para jobs com `completed_at IS NULL AND blocked_at IS NULL`; o predicado da consulta também exige `next_attempt_at <= db_now` e lease ausente/expirada. Não incluir `expires_at <= now` como OR, pois isso contorna backoff.

## SQL ilustrativo de constraints críticas

Os exemplos abaixo não são um arquivo SQL nem compõem migration executável. `M=99999999999999999999` centavos. NOT NULL separado é intencional.

```sql
-- NUMERIC sem typmod: sem arredondamento por coluna antes do CHECK.
-- Exemplos de constraints locais das tabelas indicadas a seguir.

-- wallets
CONSTRAINT ck_wallet_balance_minor
  CHECK (balance_minor >= 0 AND balance_minor <= 99999999999999999999
         AND balance_minor = trunc(balance_minor)),
CONSTRAINT ck_wallet_version_safe
  CHECK (version BETWEEN 1 AND 9007199254740991)

-- wallet_ledger_entries
CONSTRAINT ck_entry_amount_minor
  CHECK (amount_minor > 0 AND amount_minor <= 99999999999999999999
         AND amount_minor = trunc(amount_minor)),
CONSTRAINT ck_ledger_wallet_version_safe
  CHECK (wallet_version BETWEEN 1 AND 9007199254740991)

-- wager_transactions: quantia da transação, separada da quantia do ledger.
CONSTRAINT ck_wager_amount_minor CHECK (
  amount_minor = trunc(amount_minor)
  AND amount_minor <= 99999999999999999999
  AND ((kind = 'LOSS' AND amount_minor >= 0)
       OR (kind IN ('OPENING','BET','WIN','REFUND','ROLLBACK') AND amount_minor > 0))
),
CONSTRAINT ck_wager_origin_kind_status CHECK (
  (origin = 'EXTERNAL' AND kind IN ('BET','WIN','LOSS','REFUND','ROLLBACK'))
  OR (origin = 'INTERNAL_OPENING' AND kind = 'OPENING')
),
CONSTRAINT ck_wager_status_closed_set CHECK (
  status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')
)

-- wallets
currency TEXT NOT NULL,
CONSTRAINT ck_currency_shape CHECK (currency COLLATE "C" ~ '^[A-Z]{3}$'),
player_id TEXT NOT NULL,
CONSTRAINT ck_player_id_nonempty CHECK (length(player_id) > 0),
-- wager_transactions
requested_wallet_id TEXT NOT NULL,
CONSTRAINT ck_requested_wallet_id_nonempty CHECK (length(requested_wallet_id) > 0),
provider_id TEXT,
CONSTRAINT ck_provider_id_nonempty CHECK (provider_id IS NULL OR length(provider_id) > 0),
external_transaction_id TEXT,
CONSTRAINT ck_external_transaction_id_nonempty
  CHECK (external_transaction_id IS NULL OR length(external_transaction_id) > 0)

FOREIGN KEY (resolved_wallet_id, requested_player_id, currency)
  REFERENCES wallets (id, player_id, currency) MATCH SIMPLE
  ON UPDATE NO ACTION ON DELETE NO ACTION,
CONSTRAINT ck_resolved_wallet_is_requested
  CHECK (resolved_wallet_id IS NULL OR resolved_wallet_id = requested_wallet_id)

-- Alvos compostos de FK, ainda que id isolado já seja PK.
UNIQUE (id, player_id, currency),
UNIQUE (id, currency),
UNIQUE (id, resolved_wallet_id, currency)

UNIQUE (transaction_id),
UNIQUE (wallet_id, wallet_version),
FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency),
FOREIGN KEY (transaction_id, wallet_id, currency)
  REFERENCES wager_transactions (id, resolved_wallet_id, currency)

CREATE UNIQUE INDEX uq_processed_reversal_reference_kind
  ON wager_transactions (reference_transaction_id, kind)
  WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK');

CREATE UNIQUE INDEX uq_internal_opening_wallet
  ON wager_transactions (resolved_wallet_id)
  WHERE origin = 'INTERNAL_OPENING';

CREATE UNIQUE INDEX uq_external_provider_transaction
  ON wager_transactions (provider_id, external_transaction_id)
  WHERE origin = 'EXTERNAL';

-- Lookup correspondente ao predicado parcial de identidade EXTERNAL.
SELECT id FROM wager_transactions
WHERE origin = 'EXTERNAL'
  AND provider_id = :provider_id
  AND external_transaction_id = :external_transaction_id;

-- Lookup de reversões cobertas pelo índice parcial em wager_transactions.
SELECT id FROM wager_transactions
WHERE status = 'PROCESSED'
  AND kind IN ('REFUND','ROLLBACK')
  AND reference_transaction_id = :reference_transaction_id;

-- Matriz local por origem/estado; todos campos obrigatórios têm NOT NULL
-- apropriado. Listas de status/kind são closed-set conforme BR-02/06.
CHECK (
  (origin = 'EXTERNAL' AND kind IN ('BET','WIN','LOSS','REFUND','ROLLBACK')
   AND provider_id IS NOT NULL AND external_transaction_id IS NOT NULL
   AND round_id IS NOT NULL AND game_id IS NOT NULL
   AND idempotency_key IS NOT NULL AND payload_hash IS NOT NULL)
  OR
  (origin = 'INTERNAL_OPENING' AND kind = 'OPENING'
   AND status = 'PROCESSED' AND resolved_wallet_id IS NOT NULL
   AND amount_minor > 0 AND provider_id IS NULL
   AND external_transaction_id IS NULL AND idempotency_key IS NULL
   AND payload_hash IS NULL AND round_id IS NULL AND game_id IS NULL
   AND reference_external_transaction_id IS NULL
   AND reference_transaction_id IS NULL)
),
CONSTRAINT ck_wager_status_failure_code CHECK (
  (status = 'REJECTED' AND failure_code IS NOT NULL AND failure_code IN (
    'WALLET_NOT_FOUND','WALLET_PLAYER_MISMATCH','WALLET_CURRENCY_MISMATCH',
    'INSUFFICIENT_FUNDS','REVERSAL_INSUFFICIENT_FUNDS','BALANCE_LIMIT_EXCEEDED',
    'SELF_REFERENCE','REFERENCE_KIND_MISMATCH','REFERENCE_SCOPE_MISMATCH',
    'REFERENCE_NOT_FOUND','REFERENCE_NOT_PROCESSED_TIMEOUT','REFERENCE_TERMINAL_INVALID',
    'REVERSAL_AMOUNT_MISMATCH','REVERSAL_ALREADY_APPLIED','BET_ALREADY_COMPENSATED'))
  OR (status = 'FAILED' AND failure_code IS NOT NULL
      AND failure_code = 'PERMANENT_PROCESSING_FAILURE')
  OR (status IN ('PROCESSED','PENDING','PENDING_REFERENCE') AND failure_code IS NULL)
),
CONSTRAINT ck_wager_status_timestamps CHECK (
  (status = 'PROCESSED' AND resolved_wallet_id IS NOT NULL
   AND processed_at IS NOT NULL AND failure_code IS NULL)
  OR (status IN ('REJECTED','FAILED') AND processed_at IS NULL
      AND failure_code IS NOT NULL)
  OR (status IN ('PENDING','PENDING_REFERENCE') AND processed_at IS NULL
      AND failure_code IS NULL)
),
CHECK (status <> 'PENDING_REFERENCE'
       OR reference_external_transaction_id IS NOT NULL),
CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
CHECK (kind NOT IN ('OPENING','BET') OR
       (reference_external_transaction_id IS NULL AND reference_transaction_id IS NULL)),
CHECK (status <> 'PROCESSED' OR reference_external_transaction_id IS NULL
       OR reference_transaction_id IS NOT NULL),
CHECK (reference_transaction_id IS NULL OR reference_external_transaction_id IS NOT NULL),
CHECK (reference_transaction_id IS NULL OR reference_transaction_id <> id)

-- IDs/metadata opcionais: presentes, não vazios; EXTERNAL exige seus campos.
CONSTRAINT ck_wager_nonempty_optional_ids CHECK (
  length(id) > 0 AND length(requested_wallet_id) > 0
  AND length(requested_player_id) > 0
  AND (resolved_wallet_id IS NULL OR length(resolved_wallet_id) > 0)
  AND (provider_id IS NULL OR length(provider_id) > 0)
  AND (external_transaction_id IS NULL OR length(external_transaction_id) > 0)
  AND (round_id IS NULL OR length(round_id) > 0)
  AND (game_id IS NULL OR length(game_id) > 0)
  AND (reference_external_transaction_id IS NULL OR length(reference_external_transaction_id) > 0)
  AND (idempotency_key IS NULL OR length(idempotency_key) > 0)
  AND (payload_hash IS NULL OR length(payload_hash) > 0)
)

-- outbox_messages
payload JSONB NOT NULL,
CONSTRAINT ck_outbox_payload_object CHECK (jsonb_typeof(payload) = 'object')
```

`NUMERIC(p,s)` arredondaria para escala declarada antes do CHECK; por exemplo, `NUMERIC(20,0)` não rejeita de forma confiável fração de centavo. Sem typmod, `1.5` falha `= trunc(value)`, enquanto `1.000` é matematicamente integral e pode ser aceita; mapper normaliza somente representação SQL exata. Entrada pública continua estrita BR-01. Faixa finita rejeita NaN (PostgreSQL o ordena acima de valores não-NaN) e ±Infinity; `NULL` exige NOT NULL. `BIGINT` SQL max 9223372036854775807 é menor que o limite Money. Não usar float/money/JS Number para moeda. Cada expressão ilustrativa pertence à tabela/constraint nomeada no dicionário; não representa migration executável. O CHECK de `amount_minor` da transação é `ck_wager_amount_minor`; o CHECK `ck_entry_amount_minor` acima é exclusivamente da entrada do ledger.

| Valor ilustrativo em centavos | Resultado do CHECK de valor não negativo |
|---:|---|
| `0` | Aceito para saldo e LOSS. |
| `1` | Aceito (um centavo). |
| `99999999999999999999` | Aceito (máximo Money). |
| `-1` | Rejeitado por limite inferior. |
| `100000000000000000000` | Rejeitado por limite superior. |
| `1.5` | Rejeitado por não ser integral, antes de qualquer arredondamento. |
| `NaN`, `Infinity`, `-Infinity` | Rejeitados pelo limite finito. |
| `NULL` | Rejeitado por `NOT NULL`; CHECK isolado aceitaria UNKNOWN. |

Para `amount_minor` de movimento, zero também falha `> 0`; a exceção LOSS usa valor não negativo. As regras por kind constam na tabela BR-02.

Na FK composta de transação, `resolved_wallet_id=NULL` com MATCH SIMPLE suspende checagem; requested_player_id/currency permanecem NOT NULL. Check de coerência não admite NULL inválido. Em ledger, todas as partes FK são NOT NULL. FK self só prova existência; elegibilidade, scope, status, kind, valor e ausência de self-reference são verificações sob proteção concorrente. O índice parcial de reversões garante limite por referência/kind em PROCESSED, não regra econômica entre tipos.

## Matriz de invariantes e garantias

| Invariante | Mecanismo | Limite explícito |
|---|---|---|
| Money em faixa, integral; saldo não negativo | `NOT NULL` + CHECK locais | Não arredonda nem consulta outras linhas. |
| Uma wallet por player+currency | `UNIQUE(player_id,currency)` | Classificação/retry do conflito SQL ARC-004. |
| Pedido separado de wallet resolvida | requested IDs sem FK; FK composta nullable e CHECK | Ausente/incompatível fica auditável sem wallet inventada. |
| Origem/kind/status/nullability coerentes | CHECK closed-set/local e trigger compatível com BR-06 | Desenho ARC-004 integrado; enforcement/erro SQL verificáveis em integração ARC-007/Q-11. |
| Identidade externa e OPENING sem colisão | Índices únicos parciais EXTERNAL e INTERNAL_OPENING; novo índice parcial por provider+key | Duas identidades externas classificadas pelo protocolo ARC-004; sem aliases. |
| Ledger aponta wallet/transaction/currency reais; magnitude/equação válidas; versão sem duplicata | NOT NULL, CHECK, FKs compostas, UNIQUE transaction_id e wallet/version | Não prova status PROCESSED, um lançamento por cada efeito, nem saldo atual = último after. |
| Uma reversão PROCESSED por referência/kind | Unique parcial | Regra REFUND ativo x ROLLBACK direto requer UoW e lock wallet ARC-004; unique segue como defesa local. |
| Inbox deduplicada; outbox com eventId estável | PK composta/PK id; atomicidade via UoW | Hash divergente, ack, claim, entrega e retry especificados em ARC-005. |
| Saldo materializado = soma do ledger | UoW protegida + reconciliação consistente + testes | Nenhum CHECK cross-row oferece essa garantia. |

Garantias de linha/índice/FK são físicas. Saldo contra ledger, exatamente um lançamento por efeito, estado vs movimento, elegibilidade completa, outbox/inbox atômicos e ordem legal abrangem linhas/casos: UoW transacional, lock wallet ARC-004, proteção de entrega ARC-005, testes e reconciliação. Não usar CHECK com subquery/função volátil para simular cross-row, nem duplicar regra financeira em trigger.

## ARC-004 — Lock, reserva e snapshots

Para qualquer escrita financeira de wallet existente, a UoW é `READ COMMITTED` e bloqueia a linha por id com `SELECT ... FOR NO KEY UPDATE` antes de consultar saldo, referência ou fatos de reversão. Após espera, usar e reidratar a versão efetivamente bloqueada, não um identity map stale. O lock dura até commit/rollback. Não se locka wallet de referência; abertura usa `UNIQUE(player_id,currency)`. O modo SQL real/refresh do ORM permanece gate Q-11. Q-09 `REPEATABLE READ READ ONLY` de reconciliação é preservado e não define isolamento de escrita.

A ordem de ingresso é reserva de inbox se aplicável (ARC-005), insert/reserva de identidade externa, lock da wallet, leitura/validação de fatos após lock, persistência atômica de transação/wallet/ledger/snapshots/outbox e commit. O worker seleciona/claim candidato fora da UoW financeira, bloqueia wallet e depois relê/bloqueia a transação; worker terminal vira no-op. Retry não retém locks. Detalhes e recuperação de commit incerto estão em [CONCURRENCY-IDEMPOTENCY.md](CONCURRENCY-IDEMPOTENCY.md).

Reserva externa é um único `INSERT ... ON CONFLICT DO NOTHING RETURNING id`, sem target explícito nem `DO UPDATE`, cobrindo key e external id únicas. `DO NOTHING` pode aguardar uma transação ainda invisível ao snapshot; após retorno sem linha, a mesma UoW mantém a reserva inbox aplicável e faz uma nova instrução `READ COMMITTED` consultando ambas as identidades no mesmo snapshot. A tabela de conflitos C2 decide replay/409; replay exige K e E na mesma linha e hash igual. Sem linha visível/anomalia, rollback e retry limitado numa UoW nova. Commit da UoW aplicável vem antes da resposta; política de ack/reserva inbox segue ARC-005. `INSERT PENDING` é só intermediário não commitado; o protocolo/UoW, e não CHECK local, impede commit sem snapshot inicial e estado durável permitido.

Campos adicionados ao desenho de `wager_transactions`: `hash_version SMALLINT`, `initial_result JSONB` e `terminal_result JSONB`. O índice `uq_external_provider_idempotency_key` complementa, sem substituir, `uq_external_provider_transaction`. Para EXTERNAL, hash version 1 é SHA-256 lowercase 64 hex sobre JSON canônico v1; OPENING mantém NULL. `PENDING_REFERENCE` é durável com `initial_result` objeto e `terminal_result` SQL NULL; estado terminal EXTERNAL tem ambos como objetos; `PENDING` é somente intermediário não commitado. Snapshots iniciais e terminais são imutáveis após primeiro preenchimento; primeiro resultado terminal em ingresso preenche snapshots semanticamente iguais; transação inicialmente pendente preserva o snapshot inicial e grava o terminal separadamente. A estrutura JSON é versionada e armazena saldo histórico somente se permitido; wire response final é ARC-006. Checks shapes/estado e trigger futuros não estão implementados nesta issue.

Sem impor novos nomes de migrations/DDL, as constraints/índices futuros precisam representar: key provider-scoped, hash e versão coerentes por origem, snapshots compatíveis com estado, transições e identidade imutáveis. FKs/checks locais não substituem lock e UoW para saldo/ledger/reversões. Q-02/Q-03/Q-07 são decisões ARC-004 integradas; Q-08/Q-12 são propostas de desenho ARC-005 condicionadas à revisão; Q-11/Q-13 permanecem abertas.

## Append-only, privilégios e triggers

Ledger recebe duas barreiras: (1) role runtime não é owner e não tem `UPDATE`, `DELETE`, `TRUNCATE`, DDL ou privilégio de owner/superuser; concede-se `SELECT`/`INSERT` necessário; (2) trigger rejeita UPDATE/DELETE row-level e TRUNCATE statement-level mesmo se grants forem alterados por engano. Sem cascade. Role de migration separada e nunca usada por API/workers. Para `wager_transactions`, a role runtime não tem `DELETE`/`TRUNCATE`; `INSERT`/`UPDATE` são só os necessários ao fluxo e ficam sob trigger futuro que protege identidade e transições terminais BR-06. Testes futuros usam SQL direto para tentar DELETE/TRUNCATE e verificam o trigger contra mutação indevida, incluindo registros sem ledger (LOSS/REJECTED/FAILED). O trigger deve permitir INSERT do snapshot OPENING final e atualizações legítimas futuras, sem fazer rehydrate disparar transição. Outbox só altera metadados de entrega especificados.

Para `inbox_messages`, runtime tem `SELECT`/`INSERT` para reserva e `UPDATE` controlado estritamente para concluir uma linha transitória uma única vez dentro da mesma UoW que persiste os efeitos aplicáveis. Essa conclusão fixa disposition/outcome/processed_at; não autoriza alterar campos já finais nem reescrever identidade/hash/resultado. Não há `DELETE`/`TRUNCATE`. Trigger futuro distingue a única transição transitória→concluída da imutabilidade posterior; não se exige lease/token inexistente para essa conclusão legítima.

Para `outbox_messages`, runtime não é owner, não apaga/trunca linhas e só altera metadados de entrega pelos caminhos autorizados e guardados: (a) claim pode substituir token/prazo ausentes ou expirados, incrementando counters sem tocar em terminal; (b) exhaustion sweep atua somente sem lease ativa, com attempts=8 e estado não terminal; (c) finalize/retry exige token e geração atuais, além de lease válida quando a operação exigir ownership; (d) rearm administrativo exige estado EXHAUSTED e ausência de lease ativa, atualiza evento e insere auditoria atomicamente, sem exigir token ativo. Trigger futuro deve validar cada caminho por seus próprios predicados e não impor genericamente token ativo a claim, sweep ou rearm. Campos de identidade/enqueue continuam imutáveis; `published`/`exhausted` são terminais. `outbox_rearm_audit` é append-only (INSERT controlado, SELECT; sem UPDATE/DELETE/TRUNCATE), com privilégios mínimos limitados ao rearm autorizado. `pending_reference_jobs` permite claim que substitui lease ausente/expirada, finalização fenced pelo token ativo, reagendamento guardado e bloqueio operacional diagnosticado; conclusão/bloqueio não concede alteração de identidade/deadline nem privilégio de owner. Os privilégios para job e audit ficam limitados a esses caminhos; rearm exige a autorização administrativa já prevista e não confere owner/superuser. Papel de migration separado, nunca usado por API/workers. Checks/trigger são barreiras locais, não substituem atomicidade rearm+auditoria nem protegem contra owner/superuser.

Owner/superuser/migration privilegiada ainda pode alterar schema ou desabilitar triggers: não é defesa contra administrador malicioso. Sem reparo automático do ledger. Testes futuros exercitam privilégios com runtime e triggers com role controlada DML sem ownership. Down em banco descartável/teste pode remover estruturas em ordem inversa; em ambiente com dados, remoção exige backup e autorização, pois destruição não é reversível por mágica.

## Índices e consultas

PK e UNIQUE criam B-tree; evitar duplicatas. Índices candidatos não garantem performance: validar `EXPLAIN` com dados/uso futuros.

| Consulta | Índice já garantido ou candidato | Nota |
|---|---|---|
| Wallet por ID; lookup player+currency | PK; UNIQUE da composição | Índices compostos redundantes só servem a FKs compostas. |
| Wager por id e provider+external ou provider+key | PK; `uq_external_provider_transaction`; `uq_external_provider_idempotency_key` | Lookup inclui `WHERE origin = 'EXTERNAL'`, igual ao predicado parcial; key e identidade classificadas na mesma consulta após reserva concorrente. |
| Referência e reversões | índice não único `reference_transaction_id`; único parcial em `wager_transactions` para reversões processadas | Lookup usa `status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')`; parcial não cobre todas as linhas referenciadas. Planner precisa reconhecer predicado compatível; não se presume EXPLAIN/desempenho. |
| Ledger keyset por wallet/versão | UNIQUE `(wallet_id,wallet_version)` | B-tree suporta reverse scan. |
| Reconciliação | `UNIQUE(wallet_id,wallet_version)` | `currency` é filtro, não coluna do índice; plano depende de cardinalidade. |
| Inbox por transporte | PK `(consumer_name,message_id)` | Consulta exata após conflito em nova instrução READ COMMITTED. |
| Reference worker | índice parcial `(next_attempt_at,expires_at,transaction_id)` com `completed_at IS NULL AND blocked_at IS NULL` | Query exige due `next_attempt_at <= db_now` e lease ausente/expirada; expiry não ignora backoff. |
| Outbox claim | índice parcial `(next_attempt_at,enqueued_at,id)` com `published_at IS NULL AND exhausted_at IS NULL` | Predicado claim também exige attempts < 8 e lease ausente/expirada; `FOR UPDATE SKIP LOCKED`. |
| Outbox exhaustion sweep | índice parcial `(attempts,next_attempt_at,id)` para não terminais (avaliar) | Query attempts=8 e lease ausente/expirada; não re-claim. Não usar predicado com `now()`. |
| Rearm audit | unique `(event_id,new_generation)` e FK a `outbox_messages(id)` | Registro append-only na mesma UoW do rearm; total_claims preservado. |

## Q-09 — Cursor do ledger

`wallet_version` é sequência monotônica local ao efeito: OPENING positivo tem entrada v1; OPENING zero mantém wallet v1 sem entrada; primeiro movimento seguinte v2; cada outro movimento avança uma vez. LOSS sem movimento, rejeição, pendência e replay não consomem versão. Não há contador global. `UNIQUE(wallet_id,wallet_version)` torna a chave local exclusiva; timestamps/UUID não ordenam efeitos.

Primeira página lê versão atual da wallet como high-water `H` e entradas `<=H` no mesmo snapshot (uma query ou transação read-only consistente). Busca `limit+1`; item extra detecta continuação. Cursor opaco versionado carrega wallet identity, `H`, `lastVersion`; chamadas subsequentes validam formato/faixa/wallet scope e consultam:

```sql
SELECT ...
FROM wallet_ledger_entries
WHERE wallet_id = :wallet_id
  AND wallet_version <= :high_water
  AND wallet_version < :last_version
ORDER BY wallet_version DESC
LIMIT :limit_plus_one;
```

Unique `(wallet_id,wallet_version)` atende busca keyset reverse. Movimento posterior à primeira página tem versão maior que H e fica fora da navegação; histórico não muda, writes serializados por wallet seguem lock definido na ARC-004. Não se mantém snapshot entre chamadas. Cursor não é credencial; autorização/escopo da wallet continuam exigidos. Default 50, mínimo 1, máximo 100, inválidos rejeitados sem clamp silencioso; envelope/encoding/erro HTTP ARC-006. Casos futuros: abertura positiva v1; zero sem entrada v1 e efeito v2; cursor final/vazio/inválido/de outra wallet; `limit+1`; movimento concorrente excluído por H; alteração de ledger negada. Não prometer estabilidade contra corrupção ou alteração privilegiada.

## Q-09 — Reconciliação consistente

Escolha: transação curta `REPEATABLE READ READ ONLY`, mesma conexão/contexto, lendo wallet e agregação do ledger no mesmo snapshot MVCC. Evita que commits concorrentes apareçam em apenas uma das duas leituras. Isso é isolamento de leitura; escrita usa `READ COMMITTED` conforme ARC-004. Sem locks de escrita, sem criar wallet inexistente; ausência segue not-found BR-08.

```sql
SELECT COALESCE(SUM(CASE direction
  WHEN 'CREDIT' THEN amount_minor ELSE -amount_minor END), 0) AS calculated_minor,
  COUNT(*) AS checked_entries
FROM wallet_ledger_entries
WHERE wallet_id = :wallet_id AND currency = :currency;
```

`SUM(NUMERIC)` e `COALESCE` são exatos; o acumulador é signed e não limitado ao Money individual. COUNT é contador SQL, lido sem perda. Driver deve retornar numeric como texto exato; resultado `number` reprova gate Q-11 e precisão perdida não é recuperável. Mapper de Money individual valida limite de magnitude do campo e integralidade antes de `Money.rehydrate`. Em separado, parser de agregado/diferença valida texto SQL como inteiro finito exato assinado, remove somente zeros fracionários matematicamente equivalentes e monta dígitos em bigint amplo; não aplica limite individual nem chama `Money.rehydrate`. Sem `Number`/`parseFloat`. `difference = stored - calculated` pode ser negativa e exceder máximo individual em ambos os sentidos; projeção separada de Money público serializa decimal string de escala 2 com currency. Exemplo: saldo armazenado `0.00`, calculado `1000000000000000000.00` dá diferença `-1000000000000000000.00`, inconsistent, sem truncar nem falhar apenas por exceder MAX. COUNT sem perda fica limitado ao contrato final ARC-006. Ledger vazio soma zero.

Resultado conceitual: `walletId`, `storedBalance`, `calculatedBalance`, `difference`, `consistent` (difference zero), `checkedEntries`. Soma igual não prova todo histórico semanticamente íntegro; diagnóstico adicional não pode ser ocultado. Log/métrica, sem reparo. Testes cobrem divergência +/-; total amplo; vazio; commit concorrente durante snapshot; contagem. Envelope e teto representacional de checkedEntries ARC-006.

## Mapping e UoW

Mapper explícito separa domain de persistence records/ORM decorators. Mapeia origem discriminada, requested/resolved separados, snapshots, timestamps, NULL vs undefined e counters. Rehydrate restaura estado sem efeitos nem “consertar” dado corrompido. Money: bigint minor -> string decimal de centavos -> parâmetro NUMERIC; volta numeric string exata -> validar integralidade/faixa -> dígitos bigint -> `Money.rehydrate` decimal string canônica. API mantém MoneyProps decimal scale 2; bigint não vai ao JSON. Zero fracionário SQL pode normalizar só após leitura exata; validação pública BR-01 não normaliza. Driver que retorna number falha gate Q-11.

MikroORM é candidato preferido por UoW/identity map/transactions e mapping explícito; TypeORM fallback se spike autorizado provar inviabilidade. Nenhuma versão/driver/ORM está aprovada ou testada. EntityManager/repos transaction-scoped, sem global. Um commit cobre wallet, wager transaction, ledger, inbox, outbox e pending-reference job aplicáveis. Após rollback ou commit de resultado incerto, descartar contexto/identity map e seguir recuperação ARC-004/005, sem finalizar a mesma UoW novamente. Erros SQL mapeados sem leak; locks/retry/conflito em ARC-004.

## Migrations e testes futuros

Migrations versionadas são tarefa de setup ARC-001; runtime sem schema auto-sync/auto-update e sem concorrência de migrations nas réplicas. Ordem planejada (não DDL): (1) schema/roles/grants; (2) wallets; (3) wager_transactions/self FK/índices/triggers; (4) ledger/FKs/proteção; (5) inbox; (6) outbox base e colunas de entrega/índices; (7) pending_reference_jobs após tabela de transações, com FK sem cascade e índice; (8) outbox_rearm_audit após outbox, com FK/índice append-only; (9) índices de leitura/claim validados. Restrições de UoW/locks ARC-004/005 não são provadas por CHECK. Down em banco descartável remove triggers e índices, depois audit, jobs, outbox/inbox, ledger, transações e wallets na ordem inversa respeitando FKs. Com dados, backup/autorização e estratégia de preservação são necessários. Q-11 é gate antes de DDL executável.

Não executado: fresh up/down/up; roundtrip 0, 1 centavo e max; rejeição negativo, max+1, 1.5, NaN/±Infinity e NULL; FKs/unique/checks/partial index; triggers/grants; rollback atômico; leitura de numeric como string; EXPLAIN/keyset; snapshot de reconciliação; multiprocesso e falhas UoW. Nenhum banco, migration, dependência, ORM ou CI foi usado nesta entrega.

## Rastreabilidade

| IDs | Cobertura | Evidência futura |
|---|---|---|
| FIN-01–04, BR-01/03, ELIM-01 | Numeric exato, faixa/integralidade, nullability, currency, mapping sem float e ledger | Roundtrip/constraints/testes de mapper. |
| TX-01–07, BR-02/04/05/06/07/09 | Origin/resolução/referência/status, OPENING, ledger/reversões | UoW, regras, constraints e concorrência. |
| CON-01/02, IDE-01/02, BR-10 | Únicas locais e reserva/lock/snapshots da decisão ARC-004 integrada | Multiprocesso, replay e falhas. |
| API-01/API-04/TST-05 | Keyset/high-water e snapshot RR read-only | Paginação concorrente e reconciliação real. |
| MSG-02/04/05, EVT-01/02 | Inbox/outbox/job, eventId, UoW | Desenho ARC-005/R2; integração/testes reais ARC-007. |
| TST-02–05, STK-02/DOC-01/Q-11 | Constraints, atomicidade, multiprocesso, reconciliação, candidato ORM e migrations sem auto-sync | Spike e evidência de integração/concorrência; ciclo up/down/up em DB descartável. |
| Q-02/03/07 | Decisões de desenho ARC-004 integradas | Compatibilidade Q-11 e validação de integração continuam futuras; não reabrir o status de decisão. |
| Q-08/12 | Respostas de desenho propostas em ARC-005, condicionadas à revisão | Integração ARC-005 e testes reais ARC-007. |
| Q-11/13 | Permanecem abertas | Compatibilidade ARC-007 e confirmação do proprietário quando aplicável. |

Complementa [ARCHITECTURE.md](../ARCHITECTURE.md), [DOMAIN-MODEL.md](DOMAIN-MODEL.md), [DOMAIN-RULES.md](DOMAIN-RULES.md), [REQUIREMENTS.md](REQUIREMENTS.md) e [ACCEPTANCE-MATRIX.md](ACCEPTANCE-MATRIX.md); status de Q-09 em [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) e [ADR 0003](adr/0003-postgresql-integrity-and-ledger-order.md).

## ARC-005 — Inbox, outbox e job de referência (proposta)

Os detalhes complementares da Issue [#18](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/18) estão em [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md) e [ADR 0005](adr/0005-durable-messaging-and-recovery.md). A extensão lógica propõe:

- `inbox_messages`: PK `(consumer_name,message_id)`, hash de transporte versionado sobre bytes originais, disposition/outcome e instante de conclusão pareados; linha incompleta nunca é conclusão commitada. Hash/identidade/resultado são imutáveis; sem TTL. Inserção e efeito financeiro na mesma UoW.
- `outbox_messages`: `id` (= eventId) como PK, sem coluna `event_id` duplicada; payload/destination/group/dedup/enqueue imutáveis; token/lease pareados; `next_attempt_at` inicial NOT NULL; attempts 0..8 por geração, total_claims monotônico; published/exhausted exclusivos e terminais sem lease. Claim due `SKIP LOCKED`, exhaustion sweep sem re-claim, ambos com tokens/clock DB e índice estático; finalização condicionada ao token vigente. Rearm exige audit append-only e atualização atômica mantendo ID/body/histórico.
- `pending_reference_jobs`: PK e FK real `transaction_id` sem cascade; um por transação pendente; deadline e identidade imutáveis, attempts/due/lease e conclusão/bloqueio coerentes. `next_attempt_at` obrigatório sempre controla o claim, inclusive após TTL. Claim separado e UoW financeira na ordem wallet → wager transaction → job.

Ordem de entrada é reserva inbox → reserva C4 → lock wallet → revalidação/efeitos/outbox/job → conclusão inbox/commit. Publisher não mantém lock durante rede. Worker de referência não mantém lock do job esperando wallet. Estas são constraints/índices e ordem conceituais, não SQL executável ou migration. Preservam P1–P9 e C1–C10; Q-08/Q-12 são decisões propostas no desenho ARC-005, ainda sujeitas à revisão/integração, não estados finais de aprovação. Q-02/03/07 pertencem à decisão ARC-004 integrada e Q-11 permanece gate de compatibilidade. Nenhum banco, SQS, ORM, migration ou teste foi executado nesta entrega.
