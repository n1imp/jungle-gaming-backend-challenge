# Desenho de persistência PostgreSQL — ARC-003

> Estado: proposta sujeita à revisão do Tech Lead e do proprietário. Este documento contém desenho lógico/físico e exemplos SQL ilustrativos; não é migration, DDL executável, nem evidência de compatibilidade com versão de PostgreSQL, driver ou ORM. Consulte a [ADR 0003](adr/0003-postgresql-integrity-and-ledger-order.md). Não altera requisitos, regras BR ou arquitetura macro.

## Escopo

PostgreSQL é fonte de verdade do saldo materializado, transações financeiras, ledger e integração durável. Cinco tabelas formam o schema nuclear: `wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages` e `outbox_messages`. Reserva/snapshot de idempotência também precisam de persistência, mas a extensão fica para ARC-004 depois de Q-02/Q-03; metadados da transação não decidem unicidade nem replay. Claim, entrega, ack, retry, DLQ e extensões inbox/outbox ficam para ARC-005. Não criar tabelas fictícias de provider/player/game/round.

## Decisões P1–P9

| Decisão | Registro |
|---|---|
| P1 — Money físico e mapping exato | `NUMERIC` sem typmod, cents inteiros, checks de faixa/integralidade, `TEXT` currency e roundtrip string/bigint sem float; Q-11 gate real. |
| P2 — Schema e chaves | Cinco tabelas, dicionário com nullability/PK/FKs/checks/uniqueness, requested vs resolved, campos por origem/estado; identidade e snapshot de idempotência não fechados. |
| P3 — Integridade local e cross-row | UNIQUE/FKs/checks locais; invariantes entre linhas atribuídas a UoW, proteção concorrente e reconciliação. |
| P4 — Ledger append-only | Runtime não-owner sem mutações, trigger contra UPDATE/DELETE/TRUNCATE, migrations separadas; limites de owner documentados. |
| P5 — Cursor ledger | `wallet_version` local monotônica, keyset DESC e high-water; default 50, min 1, max 100, invalidez rejeitada. |
| P6 — Reconciliação | Transação curta RR read-only para snapshot, soma exata signed ampla, diferença decimal string e sem reparo. |
| P7 — Índices, mapping, UoW | Matriz query-índice, mapper independente, EntityManager transaction-scoped; MikroORM candidato, TypeORM fallback, sem versão fixada. |
| P8 — Migrations e privilégios | Plano versionado up/down inverso fora do runtime, owners/roles separados e testes reais futuros explicitados. |
| P9 — Rastreabilidade/Q-09 | Mapa requisitos/invariantes/provas futuras; Q-09 decidida apenas no nível de desenho e condicionada à integração. |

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
| `player_id` | `TEXT` | Não | Não vazio; comparação exata; parte de unicidade por currency. |
| `currency` | `TEXT` | Não | CHECK sob collation `C` para 3 letras ASCII maiúsculas; estrutura não prova ISO. Domínio valida código e BRL-only na entrada. |
| `balance_minor` | `NUMERIC` | Não | Centavos >= 0, <= Money.MAX_MINOR e integral; CHECK local. Escrita financeira pela UoW. |
| `version` | `BIGINT` | Não | Entre 1 e SAFE_INTEGER_MAX; abertura começa em 1, movimento altera junto ao saldo. |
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
| `amount_minor` | `NUMERIC` | Não | Centavos inteiros no limite Money; >=0 para LOSS e >0 para OPENING/BET/WIN/REFUND/ROLLBACK. |
| `origin` | `TEXT` | Não | CHECK fechado `EXTERNAL` ou `INTERNAL_OPENING`. |
| `kind` | `TEXT` | Não | CHECK fechado segundo BR: OPENING/BET/WIN/LOSS/REFUND/ROLLBACK. |
| `status` | `TEXT` | Não | CHECK fechado conforme BR-06; transições protegidas por regra/trigger compatível com BR-06 a validar em ARC-004. |
| `provider_id` | `TEXT` | Sim | EXTERNAL obrigatório, INTERNAL_OPENING nulo; igualdade exata. |
| `external_transaction_id` | `TEXT` | Sim | EXTERNAL obrigatório, INTERNAL_OPENING nulo; não vazio e preservado. |
| `round_id` | `TEXT` | Sim | Obrigatório para EXTERNAL e preservado; fisicamente nullable somente para INTERNAL_OPENING sem round fictício. |
| `game_id` | `TEXT` | Sim | Obrigatório para EXTERNAL e preservado; fisicamente nullable somente para INTERNAL_OPENING sem game fictício. |
| `reference_external_transaction_id` | `TEXT` | Sim | Nulo ou não vazio; lookup/auditoria. Não é FK. Obrigatório para PENDING_REFERENCE e quando kind/regra exige. |
| `idempotency_key` | `TEXT` | Sim | Obrigatória para EXTERNAL segundo IDE-01; INTERNAL_OPENING nulo. Escopo/reserva final Q-02/ARC-004. |
| `payload_hash` | `TEXT` | Sim | Obrigatório para EXTERNAL, INTERNAL_OPENING nulo; formato/conflitos ARC-004. |
| `reference_transaction_id` | `TEXT` | Sim | FK self para `id`; somente referência resolvida aplicável. Sem referência ausente inventada. |
| `failure_code` | `TEXT` | Sim | REJECTED/FAILED exigem código BR-07; PROCESSED e pendentes nulo. |
| `created_at` | `TIMESTAMPTZ` | Não | Recebimento/criação explícitos. |
| `processed_at` | `TIMESTAMPTZ` | Sim | Presente em PROCESSED; nulo nos demais estados segundo BR-06. |

Constraints/FKs: PK `(id)`; `UNIQUE(id,resolved_wallet_id,currency)` como alvo do FK do ledger; FK composta `MATCH SIMPLE (resolved_wallet_id,requested_player_id,currency) -> wallets(id,player_id,currency)`; self FK `reference_transaction_id -> wager_transactions(id)`, sem cascade. `CHECK(resolved_wallet_id IS NULL OR resolved_wallet_id=requested_wallet_id)`. Criar índice único parcial para OPENING por `resolved_wallet_id` em `origin='INTERNAL_OPENING'`; índice único parcial EXTERNAL `(provider_id,external_transaction_id)` onde `origin='EXTERNAL'`. Identidade externa é independente da key e não resolve aliases/conflitos Q-02.

| Origem/estado | Requisitos de nullability e coerência |
|---|---|
| EXTERNAL, qualquer estado | provider, externalTransactionId, wallet/player/round/game IDs, idempotency key e payloadHash NOT NULL; kind público, nunca OPENING; referência por kind. |
| INTERNAL_OPENING | kind OPENING, amount >0, wallet resolvida real, provider/external IDs, round/game IDs, key, hash e referências externas/internas nulos; status PROCESSED no commit de criação. Uma abertura por wallet. Abertura zero cria apenas wallet v1, sem linha de transação ou ledger. |
| PROCESSED (inclui LOSS) | wallet resolvida, processed_at presente, failure_code nulo; OPENING/BET/WIN/REFUND/ROLLBACK produzem exatamente um ledger e LOSS nenhum movimento. Correspondência do efeito é UoW/cross-row, não check isolado. |
| REJECTED / FAILED | failure_code obrigatório e processed_at nulo; resolved_wallet pode ser nula, preservando IDs solicitados. REJECTED de carteira ausente/incompatível não fabrica vínculo. |
| PENDING / PENDING_REFERENCE | processed_at e failure_code nulos; PENDING_REFERENCE exige referência externa fornecida. Referência resolvida permitida apenas onde regra permitir. |

Combinações locais acima são checks sobre as colunas da mesma linha. Origem/kind/status closed-set, regras de referências e nullability devem ser escritas como predicados explícitos, sem depender de UNKNOWN. Não gravar vínculo de referência ou wallet falso só para satisfazer FK. CHECKs não consultam a transação referenciada para provar escopo, status, kind, valor ou elegibilidade; aplicação verifica sob proteção ARC-004. Self-reference é proibida pela regra local quando interna; rejeição auditável de payload self-reference permanece representável sem FK resolvida. Um trigger protege identidade e transições terminais permitidas por BR-06 sem invalidar rehydrate; transições completas são gate ARC-004.

### `wallet_ledger_entries`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` | `TEXT` | Não | PK. |
| `wallet_id` | `TEXT` | Não | Parte da FK de wallet e unique de versão. |
| `transaction_id` | `TEXT` | Não | FK composta à transação com mesma wallet/currency; UNIQUE(transaction_id), pois uma transação produz no máximo um lançamento. |
| `currency` | `TEXT` | Não | CHECK estrutural e igualdade via FK. |
| `direction` | `TEXT` | Não | CHECK `DEBIT` ou `CREDIT`. |
| `amount_minor` | `NUMERIC` | Não | Centavos inteiros >0 e <= Money.MAX_MINOR. |
| `balance_before_minor` | `NUMERIC` | Não | Centavos inteiros >=0 e <= máximo. |
| `balance_after_minor` | `NUMERIC` | Não | Centavos inteiros >=0 e <= máximo. |
| `wallet_version` | `BIGINT` | Não | 1..SAFE_INTEGER_MAX; versão local do efeito. |
| `created_at` | `TIMESTAMPTZ` | Não | Timestamp auditável; não ordena o ledger. |

PK `(id)`; `UNIQUE(transaction_id)`; `UNIQUE(wallet_id,wallet_version)`; FK `(wallet_id,currency) -> wallets(id,currency)`; FK `(transaction_id,wallet_id,currency) -> wager_transactions(id,resolved_wallet_id,currency)` com alvo UNIQUE correspondente. Todas as colunas de FK do ledger são NOT NULL, então a checagem nunca é omitida. CHECK local exige amount >0 e equação `before - amount = after` em DEBIT ou `before + amount = after` em CREDIT, além de faixas. Isso não prova que o saldo corrente da wallet seja o último after nem que status/kind da transação combine com a entrada.

Índice único parcial `UNIQUE(reference_transaction_id,kind) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')`: exige referência resolvida para reversões PROCESSED; pendências/rejeições não consomem limite. Não garante a regra cross-kind REFUND ativo versus ROLLBACK direto, que exige mesma proteção concorrente por walletId. Um índice não único em `reference_transaction_id` é candidato para lookup de referências/filhos.

### `inbox_messages`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `consumer_name` | `TEXT` | Não | Nome estável do consumidor. |
| `message_id` | `TEXT` | Não | Identidade de transporte opaca. |
| `payload_hash` | `TEXT` | Não | Hash recebido; retry não altera. Política para hash divergente/ack ARC-005. |
| `received_at` | `TIMESTAMPTZ` | Não | Recepção durável. |
| `processed_at` | `TIMESTAMPTZ` | Sim | Estado de processamento detalhado ARC-005. |

PK composta `(consumer_name,message_id)` é dedup durável; não confundir com idempotência de comando. Sem FK fictícia a wager transaction.

### `outbox_messages`

| Coluna | Tipo | Null | Chave, validação e owner lógico |
|---|---|---:|---|
| `id` (= eventId estável) | `TEXT` | Não | PK; não manter coluna event_id duplicada. |
| `aggregate_id` | `TEXT` | Não | ID opaco; sem FK polimórfica. |
| `event_type` | `TEXT` | Não | Tipo concreto/versionado conforme ARC-006. |
| `payload` | `JSONB` | Não | Objeto serializável; dinheiro usa MoneyProps decimal string, nunca JSON number/bigint cru. |
| `occurred_at` | `TIMESTAMPTZ` | Não | Instante explícito. |
| `attempts` | `BIGINT` | Não | Default conceitual 0; CHECK >=0, sem overflow silencioso. |
| `next_attempt_at` | `TIMESTAMPTZ` | Sim | Metadado de entrega; retry/backoff ARC-005. |
| `published_at` | `TIMESTAMPTZ` | Sim | Nulo enquanto não confirmado publicado. |

`id`, `aggregate_id`, `event_type`, `payload`, `occurred_at` são imutáveis após enqueue. Só `attempts`, `next_attempt_at`, `published_at` são metadados de entrega mutáveis. Claim/lease, destino, ordering, exaustão e índices finais dependem ARC-005. Índice parcial para poll de `published_at IS NULL` e due time é candidato sem fixar claim semantics.

## SQL ilustrativo de constraints críticas

Os exemplos abaixo não são um arquivo SQL nem compõem migration executável. `M=99999999999999999999` centavos. NOT NULL separado é intencional.

```sql
-- NUMERIC sem typmod: sem arredondamento por coluna antes do CHECK.
balance_minor NUMERIC NOT NULL,
CONSTRAINT ck_wallet_balance_minor
  CHECK (balance_minor >= 0 AND balance_minor <= 99999999999999999999
         AND balance_minor = trunc(balance_minor))

amount_minor NUMERIC NOT NULL,
CONSTRAINT ck_entry_amount_minor
  CHECK (amount_minor > 0 AND amount_minor <= 99999999999999999999
         AND amount_minor = trunc(amount_minor))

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
CHECK (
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
```

`NUMERIC(p,s)` arredondaria para escala declarada antes do CHECK; por exemplo, `NUMERIC(20,0)` não rejeita de forma confiável fração de centavo. Sem typmod, `1.5` falha `= trunc(value)`, enquanto `1.000` é matematicamente integral e pode ser aceita; mapper normaliza somente representação SQL exata. Entrada pública continua estrita BR-01. Faixa finita rejeita NaN (PostgreSQL o ordena acima de valores não-NaN) e ±Infinity; `NULL` exige NOT NULL. `BIGINT` SQL max 9223372036854775807 é menor que o limite Money. Não usar float/money/JS Number para moeda.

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
| Origem/kind/status/nullability coerentes | CHECK closed-set/local e trigger compatível com BR-06 | Revisão final de transições e erro SQL ARC-004. |
| Identidade externa e OPENING sem colisão | Índices únicos parciais EXTERNAL e INTERNAL_OPENING | Não fecha idempotency aliases/replay Q-02/Q-03. |
| Ledger aponta wallet/transaction/currency reais; magnitude/equação válidas; versão sem duplicata | NOT NULL, CHECK, FKs compostas, UNIQUE transaction_id e wallet/version | Não prova status PROCESSED, um lançamento por cada efeito, nem saldo atual = último after. |
| Uma reversão PROCESSED por referência/kind | Unique parcial | Regra REFUND ativo x ROLLBACK direto requer proteção walletId ARC-004. |
| Inbox deduplicada; outbox com eventId estável | PK composta/PK id; atomicidade via UoW | Hash divergente, ack, claim, entrega e retry ARC-005. |
| Saldo materializado = soma do ledger | UoW protegida + reconciliação consistente + testes | Nenhum CHECK cross-row oferece essa garantia. |

Garantias de linha/índice/FK são físicas. Saldo contra ledger, exatamente um lançamento por efeito, estado vs movimento, elegibilidade completa, outbox/inbox atômicos e ordem legal abrangem linhas/casos: UoW transacional, proteção concorrente ARC-004/005, testes e reconciliação. Não usar CHECK com subquery/função volátil para simular cross-row, nem duplicar regra financeira em trigger.

## Append-only, privilégios e triggers

Ledger recebe duas barreiras: (1) role runtime não é owner e não tem `UPDATE`, `DELETE`, `TRUNCATE`, DDL ou privilégio de owner/superuser; concede-se `SELECT`/`INSERT` necessário; (2) trigger rejeita UPDATE/DELETE row-level e TRUNCATE statement-level mesmo se grants forem alterados por engano. Sem cascade. Role de migration separada e nunca usada por API/workers. Triggers também protegem identidade histórica e bloqueiam mutação de estados terminais de transactions respeitando transições BR-06; validar comportamento com rehydrate e operações legítimas em ARC-004. Outbox só altera metadados de entrega especificados.

Owner/superuser/migration privilegiada ainda pode alterar schema ou desabilitar triggers: não é defesa contra administrador malicioso. Sem reparo automático do ledger. Testes futuros exercitam privilégios com runtime e triggers com role controlada DML sem ownership. Down em banco descartável/teste pode remover estruturas em ordem inversa; em ambiente com dados, remoção exige backup e autorização, pois destruição não é reversível por mágica.

## Índices e consultas

PK e UNIQUE criam B-tree; evitar duplicatas. Índices candidatos não garantem performance: validar `EXPLAIN` com dados/uso futuros.

| Consulta | Índice já garantido ou candidato | Nota |
|---|---|---|
| Wallet por ID; lookup player+currency | PK; UNIQUE da composição | Índices compostos redundantes só servem a FKs compostas. |
| Wager por id e provider+external | PK; unique parcial EXTERNAL | Busca exata suportada; idempotency continua independente. |
| Referência e reversões | índice não único `reference_transaction_id`; único parcial para reversões processadas | Parcial não cobre todas as linhas referenciadas. |
| Ledger keyset por wallet/versão | UNIQUE `(wallet_id,wallet_version)` | B-tree suporta reverse scan. |
| Reconciliação | índice por wallet/currency/versão já existe via unique | Plano depende de cardinalidade. |
| Pendente/reference worker | índice parcial candidato por status/referência | Due-time/TTL e predicado ARC-005. |
| Outbox não publicada | índice parcial candidato por não publicada e due time | Não define claim/locking/destino. |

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

Unique `(wallet_id,wallet_version)` atende busca keyset reverse. Movimento posterior à primeira página tem versão maior que H e fica fora da navegação; histórico não muda, writes serializados por wallet ficam para ARC-004. Não se mantém snapshot entre chamadas. Cursor não é credencial; autorização/escopo da wallet continuam exigidos. Default 50, mínimo 1, máximo 100, inválidos rejeitados sem clamp silencioso; envelope/encoding/erro HTTP ARC-006. Casos futuros: abertura positiva v1; zero sem entrada v1 e efeito v2; cursor final/vazio/inválido/de outra wallet; `limit+1`; movimento concorrente excluído por H; alteração de ledger negada. Não prometer estabilidade contra corrupção ou alteração privilegiada.

## Q-09 — Reconciliação consistente

Escolha: transação curta `REPEATABLE READ READ ONLY`, mesma conexão/contexto, lendo wallet e agregação do ledger no mesmo snapshot MVCC. Evita que commits concorrentes apareçam em apenas uma das duas leituras. Isso é isolamento de leitura e não decide isolamento de escrita Q-07. Sem locks de escrita, sem criar wallet inexistente; ausência segue not-found BR-08.

```sql
SELECT COALESCE(SUM(CASE direction
  WHEN 'CREDIT' THEN amount_minor ELSE -amount_minor END), 0) AS calculated_minor,
  COUNT(*) AS checked_entries
FROM wallet_ledger_entries
WHERE wallet_id = :wallet_id AND currency = :currency;
```

`SUM(NUMERIC)` e `COALESCE` são exatos; o acumulador é signed e não limitado ao Money individual. COUNT é contador SQL, lido sem perda. Driver deve retornar numeric como texto exato; resultado `number` reprova gate Q-11 e precisão perdida não é recuperável. Mapper valida string/range/integralidade, remove somente zeros fracionários matematicamente equivalentes e monta dígitos em bigint; sem `Number`/`parseFloat`. `difference = stored - calculated` pode ser negativa e exceder máximo individual em ambos os sentidos; projeção separada de Money público serializa decimal string de escala 2 com currency. Não truncar/saturar/rehidratar como Money. Ledger vazio soma zero.

Resultado conceitual: `walletId`, `storedBalance`, `calculatedBalance`, `difference`, `consistent` (difference zero), `checkedEntries`. Soma igual não prova todo histórico semanticamente íntegro; diagnóstico adicional não pode ser ocultado. Log/métrica, sem reparo. Testes cobrem divergência +/-; total amplo; vazio; commit concorrente durante snapshot; contagem. Envelope e teto representacional de checkedEntries ARC-006.

## Mapping e UoW

Mapper explícito separa domain de persistence records/ORM decorators. Mapeia origem discriminada, requested/resolved separados, snapshots, timestamps, NULL vs undefined e counters. Rehydrate restaura estado sem efeitos nem “consertar” dado corrompido. Money: bigint minor -> string decimal de centavos -> parâmetro NUMERIC; volta numeric string exata -> validar integralidade/faixa -> dígitos bigint -> `Money.rehydrate` decimal string canônica. API mantém MoneyProps decimal scale 2; bigint não vai ao JSON. Zero fracionário SQL pode normalizar só após leitura exata; validação pública BR-01 não normaliza. Driver que retorna number falha gate Q-11.

MikroORM é candidato preferido por UoW/identity map/transactions e mapping explícito; TypeORM fallback se spike autorizado provar inviabilidade. Nenhuma versão/driver/ORM está aprovada ou testada. EntityManager/repos transaction-scoped, sem global. Um commit cobre wallet, wager transaction, ledger e inbox/outbox aplicáveis. Após rollback ou commit de resultado incerto, descartar contexto/identity map e seguir recuperação ARC-004. Erros SQL mapeados sem leak; locks/retry/conflito em ARC-004.

## Migrations e testes futuros

Migrations versionadas são tarefa de setup ARC-001; runtime sem schema auto-sync/auto-update e sem concorrência de migrations nas réplicas. Ordem planejada (não DDL): (1) schema/roles/grants; (2) wallets; (3) wager_transactions/self FK/índices/triggers; (4) ledger/FKs/proteção; (5) inbox/outbox base; (6) índices de leitura validados; (7) idempotência/reservas e worker após ARC-004/005. Down em banco descartável remove triggers, FKs/índices e tabelas na ordem inversa, ledger antes de transações/wallet. Com dados, backup/autorização e estratégia de preservação são necessários. Q-11 é gate antes de DDL executável.

Não executado: fresh up/down/up; roundtrip 0, 1 centavo e max; rejeição negativo, max+1, 1.5, NaN/±Infinity e NULL; FKs/unique/checks/partial index; triggers/grants; rollback atômico; leitura de numeric como string; EXPLAIN/keyset; snapshot de reconciliação; multiprocesso e falhas UoW. Nenhum banco, migration, dependência, ORM ou CI foi usado nesta entrega.

## Rastreabilidade

| IDs | Cobertura | Evidência futura |
|---|---|---|
| FIN-01–04, BR-01/03, ELIM-01 | Numeric exato, faixa/integralidade, nullability, currency, mapping sem float e ledger | Roundtrip/constraints/testes de mapper. |
| TX-01–07, BR-02/04/05/06/07/09 | Origin/resolução/referência/status, OPENING, ledger/reversões | UoW, regras, constraints e concorrência. |
| CON-01/02, IDE-01/02, BR-10 | Únicas locais; pendências de proteção/reserva em ARC-004 | Multiprocesso, replay e falhas. |
| API-01/API-04/TST-05 | Keyset/high-water e snapshot RR read-only | Paginação concorrente e reconciliação real. |
| MSG-02/04/05, EVT-01/02 | Inbox/outbox, eventId, UoW | ARC-005/007. |
| TST-02–05, STK-02/DOC-01/Q-11 | Constraints, atomicidade, multiprocesso, reconciliação, candidato ORM e migrations sem auto-sync | Spike e evidência de integração/concorrência; ciclo up/down/up em DB descartável. |
| Q-02/03/07/08/11/12/13 | Continuam em aberto | ARC-004–007 e confirmação do proprietário quando aplicável. |

Complementa [ARCHITECTURE.md](../ARCHITECTURE.md), [DOMAIN-MODEL.md](DOMAIN-MODEL.md), [DOMAIN-RULES.md](DOMAIN-RULES.md), [REQUIREMENTS.md](REQUIREMENTS.md) e [ACCEPTANCE-MATRIX.md](ACCEPTANCE-MATRIX.md); status de Q-09 em [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) e [ADR 0003](adr/0003-postgresql-integrity-and-ledger-order.md).
