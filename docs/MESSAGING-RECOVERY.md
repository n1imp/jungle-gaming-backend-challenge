# Mensageria durável e recuperação — ARC-005

> Estado: proposta de desenho da [Issue #18 (ARC-005)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/18), condicionada à revisão do Tech Lead e do proprietário. Este documento não afirma implementação, DDL executável, migrations, compatibilidade de SDK/emulador, nem execução de PostgreSQL ou SQS. Decisões M1–M10 resolvem Q-08 e Q-12 somente no nível de desenho; Q-11 e Q-13 permanecem abertas. Valores operacionais são defaults iniciais configuráveis, não SLA ou valores medidos.

Esta especificação complementa [PERSISTENCE.md](PERSISTENCE.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [CONCURRENCY-IDEMPOTENCY.md](CONCURRENCY-IDEMPOTENCY.md), [DOMAIN-RULES.md](DOMAIN-RULES.md) e [ADR 0005](adr/0005-durable-messaging-and-recovery.md). Preserva as regras BR-01–10, P1–P9, C1–C10 e a arquitetura de monólito modular/roles existente. A fila e o banco nunca substituem as regras financeiras nem a identidade idempotente da ARC-004.

## Decisões de transporte e topologia (M1–M2)

| Papel | Fila/role | Política proposta |
|---|---|---|
| Ingresso | `wager-transactions.fifo` | FIFO e redrive nativo para `wager-transactions-dlq.fifo`; o banco continua autoridade. |
| DLQ de ingresso | `wager-transactions-dlq.fifo` | FIFO compatível com a origem; retenção inicial 14 dias; inspeção e redrive manuais autorizados após diagnóstico. |
| Saída | `wager-events.fifo` | Destino observável separado dos comandos, sem retorno à fila de ingresso, SNS ou serviço adicional. Consumidor downstream completo e harness real são futuros. |
| Roles existentes | API, `sqs-consumer`, `reference-worker`, `outbox-publisher` | Mesma imagem/código e boundaries arquiteturais; sem role/serviço novo nesta decisão. Réplicas são independentes. |

O produtor recomendado usa `MessageGroupId = "wallet:" + SHA256(UTF-8(walletId opaco exato))` em hexadecimal, sem normalizar o ID. O limite e formato final precisam respeitar a validação real do broker. `MessageDeduplicationId` é SHA-256 dos bytes UTF-8 do envelope imutável recebido; content-based deduplication permanece desabilitada. Retry de transporte preserva `messageId` da aplicação e bytes do body. Divergência de group recomendado gera diagnóstico redigido, não rejeição isolada nem autoridade de ordenação. Rejeições de wallet inexistente não inventam uma associação wallet.

Para eventos, o group deriva da wallet solicitada/real pertinente ao evento e é armazenado imutavelmente na outbox. `dedup_id` de publicação é SHA-256 UTF-8 do `eventId` original, com `eventId` preservado no body. EventId nasce uma vez na outbox e não muda em retry/rearm. FIFO mantém ordem de entrada aceita pelo broker dentro do grupo; publishers concorrentes, retries e redrive impedem prometer ordem causal, ordem de commit ou ordem global. Consumidores downstream deduplicam por `(consumer,eventId)` de forma durável e usam `walletVersion` quando aplicável. Dedup do broker tem janela limitada (5 min); redelivery e publicação duplicada seguem possíveis, especialmente após essa janela. Não há promessa de exactly-once.

Manter distintos o `MessageId` atribuído pela AWS à mensagem, o `messageId` opaco da aplicação dentro do envelope (chave da inbox) e o `receiptHandle` específico da entrega (usado somente para `DeleteMessage`/`ChangeMessageVisibility`). O receipt handle pode mudar a cada receive. Nenhum identificador do broker substitui a identidade de aplicação. Consumidores downstream não reconstroem nem atualizam saldo autoritativo pela ordem de chegada dos eventos; `walletVersion` é apenas cursor/ordem local e dedup durável continua por `eventId`.

Envelope `WagerTransactionRequested` segue [§10 do enunciado](https://github.com/junglegaming/backend-challenge/blob/main/README.md#10-processamento-por-sqs): validar shape/tipo/`messageId`/`occurredAt`/dados e regras de comando antes de reservar inbox ou identidade. ARC-006 fecha wire schema e limites; não inventar campos obrigatórios. Mensagens válidas compartilham o caso de uso financeiro HTTP, canonical hash C3 e key `data.idempotencyKey`, sem defaults de servidor. `consumer_name` fixo `wager-transaction-requested-v1`, igual em todas as réplicas e compatível em deploys. Iniciais: long poll 20s, timeout de receive 30s, um item por receive e quatro slots por réplica configuráveis, sem prefetch além da capacidade. Se batch vier a ser autorizado, serializar no grupo e não avançar mensagens posteriores do mesmo grupo após falha.

Visibilidade inicial 60s; heartbeat a cada 20s durante trabalho ativo, estendendo para 60s a partir da chamada. Se heartbeat falhar, exclusividade não é presumida: não iniciar trabalho, terminar ou reverter com segurança a UoW em curso e resolver seu resultado. Limite financeiro ARC-004: três tentativas totais por tentativa de entrega e orçamento de 10s; timeouts/retries do SDK limitados e contabilizados, sem retry oculto. Prazo operacional inicial de receive/processamento 30s, sem iniciar retry novo após o deadline; isso não promete cancelar COMMIT. Redelivery usa `ChangeMessageVisibility` em segundos inteiros com jitter positivo e cap:

```text
base = min(120, 2 * 2^min(max(receiveCount - 1, 0), 6))
delay = base + uniform_integer(1, min(base, 120 - base)), when base < 120
delay = 120, when base = 120
```

Clamp do expoente é aplicado antes do cálculo e o cap base antes do jitter. Exemplos sem jitter: contagem 1→2s, 2→4s, 3→8s, 6→64s; ao atingir 120s não há espaço para jitter positivo sem ultrapassar cap, então fica em 120s. `receiveCount` é aproximado e serve apenas para backoff. Não usar `DelaySeconds` por mensagem FIFO. Se mudar visibilidade falhar, deixar broker expirar sem loop tight; shutdown só devolve a visibilidade quando seguro.

Configuração inicial sujeita a Q-11/ARC-007: `maxReceiveCount=5`; retenção source 4 dias, DLQ 14 dias, eventos 14 dias. São limites de retenção, não persistência infinita/SLA. Métricas e alarmes devem detectar backlog/retention antes de perder a janela de recuperação.

## Inbox, identidade de transporte e atomicidade (M3)

A inbox tem chave primária `(consumer_name,message_id)`, usando ID de aplicação somente após envelope estruturalmente válido. Hash de transporte v1 é SHA-256 lowercase hexadecimal sobre os bytes UTF-8 do corpo textual original, antes de parse, normalização ou canonicalização. Inclui metadados e `idempotencyKey` presentes no envelope; exclui atributos SQS, receipt handle e metadados do broker. Contrato de retry exige body byte-a-byte idêntico. Reordenação/formatação ou qualquer mudança do mesmo ID é conflito de transporte. Isso é intencionalmente independente do hash canônico de negócio C3: mesmo negócio com novo `messageId` continua sujeito à idempotência de ARC-004; outro consumer tem inbox própria, mas não ganha identidade financeira distinta.

Vetor reproduzível baseado no envelope BRL da seção 10 do enunciado, sem newline final. Os bytes exatos abaixo têm `transport_hash_v1 = 473b88713ddb25d370dca55b16845d84228009bfa5a781ef3c579067a6bdef9d`. Uma redelivery com body idêntico, mesmo depois da janela de dedup SQS, tem o mesmo hash. Apenas reordenar `type` e `messageId`, mantendo os mesmos valores, produz `d1817fd13938f7bb09f4f34567f2b059b17a3e0b1875b9a1706037ea524199b9`: mesma identidade com body/hash divergente, portanto conflito de transporte. Para C3, canonicalizar somente os campos de negócio permitidos e ordenados, sem `idempotencyKey` nem metadados do envelope. Para este comando BET, o JSON canônico exato é:

```json
{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}
```

SHA-256 dos bytes UTF-8 desse JSON, sem newline, é `629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344`. No envelope original e na variante que troca a ordem superior de `type` e `messageId`, `data` contém os mesmos valores; portanto ambas as projeções C3 são exatamente o JSON acima e ambas têm SHA-256 `629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344`, enquanto o hash de transporte muda. O `66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4` documentado em [CONCURRENCY-IDEMPOTENCY.md](CONCURRENCY-IDEMPOTENCY.md) pertence a outro BET (`provider-7`/`tx-bet-001`), e não a este envelope.

```json
{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"transaction-123","idempotencyKey":"provider-a:transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}}
```

Propor `hash_version=1`, `disposition` textual `ACK|DLQ`, `processed_at`, `outcome_code` de classificação de transporte/negócio sem criar failureCode BR, e `transaction_id` opcional como referência lógica auditável (sem FK obrigatória). Hash, versão, identidade e `received_at` são imutáveis. `disposition` e `processed_at` devem estar pareados por CHECK null-safe; linha incompleta é só transitória, jamais commit válido. Não propõe CHECK diferível.

Reserva conceitual: `INSERT ... ON CONFLICT DO NOTHING RETURNING` na mesma UoW financeira e antes da reserva idempotente C4. Se não inserir, uma nova instrução READ COMMITTED consulta a chave composta: aguarda concorrente quando necessário; rollback libera disputa. Mesma hash/versão e resultado completo respeita disposition persistida sem invocar domínio. Hash diferente preserva linha vencedora, reverte UoW atual e segue caminho DLQ sem ack. Linha ausente/incompleta após conflito é anomalia: rollback, retry limitado e alerta, nunca tratar como duplicata confirmada.

Para mensagem nova válida, inbox, resultado C2/C4/C5, efeito/ledger, outbox, job de referência e conclusão da inbox compartilham um commit. Replay ou conflito C2 iniciado por mensagem nova também conclui a nova inbox. Não há commit separado de inbox/efeitos nem dedup in-memory como autoridade. Mensagem estruturalmente inválida não reserva inbox ou identidade financeira; classificação é pelo broker/DLQ e logs redigidos. Retenção de inbox e identidade de comando não tem TTL/purge automático nesta missão.

### Classificação persistida, falhas e política de ack

A disposição é decidida pelo resultado inicial durável de C6 e gravada uma vez na inbox. `PROCESSED`, `REJECTED` e `PENDING_REFERENCE` iniciais recebem `ACK`; `FAILED` inicial só recebe `DLQ` quando permitido e confirmado conforme BR-06/C8; conflito C2 terminal sem efeito novo recebe `ACK`. Se o ingresso começou como `PENDING_REFERENCE`, um processamento posterior pelo worker não reclassifica a resposta inicial nem a inbox: replay continua reproduzindo a aceitação inicial com `ACK`, sem ressuscitar nem repetir a operação. Uma nova `messageId` que encontra replay C2 de `FAILED` inicial finaliza sua própria inbox `DLQ`, sem criar outra falha financeira ou efeito. A mesma inbox em duplicata sempre respeita hash/version e `disposition` já persistidos, inclusive `DLQ`.

Falha permanente antes de qualquer conclusão financeira persistível não autoriza gravar `FAILED`: rollback e redrive sem ACK. `FAILED` só é resultado financeiro durável quando BR-06/C8 autorizam, a ausência de efeito está comprovada e o estado foi commitado. Esgotar retries de transporte, visibilidade ou tentativas SQS não cria `FAILED`.

| Classe/resultado confirmado | Persistência/ação | Ack da entrega atual |
|---|---|---|
| Resultado inicial C6 `PROCESSED` (inclui LOSS), `REJECTED` ou `PENDING_REFERENCE`; conflito C2 terminal sem efeito novo | Concluir inbox com `disposition=ACK` e resultado persistido correspondente. `PENDING_REFERENCE` inclui job/snapshot/evento atômicos. | `DeleteMessage` somente após commit confirmado e confirmação da inbox específica; receipt atual. |
| Replay C2 encontra `FAILED` inicial durável | Para novo `messageId`, concluir nova inbox com `DLQ`; preservar o resultado financeiro original, sem novo efeito ou nova falha. | Não deletar; redrive nativo. |
| Duplicata da mesma inbox, hash/version completos e `disposition=ACK` | Encerrar UoW de leitura/claim sem efeito novo; preservar linha vencedora. | Ack após confirmar a linha completa e a disposition persistida. |
| Duplicata da mesma inbox com `disposition=DLQ`, hash divergente ou incompletude/anomalia | Não alterar vencedor. Hash divergente ou DLQ: rollback; linha ausente/incompleta após conflito: rollback, retry limitado e alerta. | DLQ/hash divergente não deleta; anomalia transiente sem ack. Permanentes determinísticas podem usar visibilidade 1s para redrive nativo. |
| Malformada/tipo desconhecido ou falha permanente sem conclusão persistível | Sem inbox/efeito para envelope inválido; falha sem conclusão faz rollback e não grava `FAILED`. | Não deletar; redrive nativo por `maxReceiveCount`. |
| Transitória, lock/deadlock ou DB indisponível | Rollback quando conhecido; backoff M2; não persistir `FAILED` | Sem ack. |
| Commit incerto | Novo contexto no primário consulta inbox específica K e hash/disposition. Ausência isolada não prova rollback; arbitrar inbox e identidade C4 no orçamento. Snapshot financeiro sozinho não confirma inbox. | Sem ack até confirmação; após esgotar, deixar redeliver. |
| `FAILED` inicial durável permitido/confirmado por BR-06/C8 | Inbox original `DLQ`, somente com ausência de efeito comprovada e estado financeiro autorizado gravado | Não ack; redrive a DLQ. Incerteza/exaustão de transporte nunca terminaliza como FAILED. |
| Erro/timeout de `DeleteMessage` | Transação confirmada não é revertida; nova entrega consulta inbox | Não repetir efeito; recibo obsoleto nunca substitui receipt atual. |

Receipt handle é específico da entrega, nunca identidade persistida/logada. Erro ao deletar pode causar redelivery. DLQ pode receber mensagem cuja UoW commitou mas ack falhou ou esgotou durante outage: verificar inbox/negócio antes de qualquer ação, nunca inferir `FAILED`. Redrive manual só depois de diagnóstico/autorização; mantém envelope, key e `messageId`, não reseta inbox/identidade e não ressuscita `FAILED`/`REJECTED`. Mensagem permanente re-enviada idêntica volta a DLQ. Reprocessamento com semântica nova exige autorização fora da rotina. Não há auto-redrive nem publicação manual na DLQ seguida de exclusão da origem.

Pseudocódigo de consumo e recuperação, com uma única finalização de UoW por caminho:

```text
consume(delivery):
  validate envelope before opening UoW; invalid -> short visibility / native redrive; return
  for attempt in C8 budget (at most 3 attempts, at most 10s total):
    current_outcome = none
    begin READ COMMITTED UoW
    insert inbox(K, transport_hash, hash_version=1) ON CONFLICT DO NOTHING RETURNING
    if conflict:
      winner = SELECT inbox(K) in a new statement
      if missing or incomplete:
        rollback and confirm rollback; alert
        if rollback confirmed: continue within this C8 budget
        otherwise: discard context; goto uncertain-outcome resolution; do not inspect as a valid winner
      else if hash/version differ: rollback; short visibility; return (no delete)
      else if winner.disposition == DLQ: rollback; return (no delete)
      else if winner.disposition == ACK: rollback; confirm this exact winner; delete with current receipt; return
    else:
      result = reserve C4 and run financial use case once in this UoW
      if permanent failure has no persistible BR-06/C8 conclusion:
        rollback and confirm rollback
        if confirmed: do not write FAILED or ACK; use native redrive (visibility 1s if deterministic); return
        otherwise: discard context; goto uncertain-outcome resolution
      if result is transient/infrastructure failure:
        rollback and confirm rollback
        if rollback confirmed: bounded backoff; continue within this C8 budget
        otherwise: discard context; goto uncertain-outcome resolution
      if result is durable initial FAILED authorized by BR-06/C8:
        complete new inbox as DLQ; proceed to the shared commit-resolution step
      else if result is replay of C2 FAILED initial:
        complete new inbox as DLQ; proceed to the shared commit-resolution step
      else:
        persist effects/snapshot/outbox/job as applicable; complete inbox as ACK
        proceed to the shared commit-resolution step
    attempt the UoW commit exactly once
    if commit confirmed:
      current_outcome = resolve this exact inbox K/hash/version/disposition from this committed attempt
    else if rollback is positively known:
      discard context; do not reuse an outcome from this or any earlier attempt
      continue only within the same C8 (3 attempts/10s) budget and M2 deadline
    else:
      # Includes commit timeout and any generic error/anomaly that does not prove rollback.
      discard context; goto uncertain-outcome resolution
    if current_outcome is ACK: delete only with this delivery's current receipt; return
    if current_outcome is DLQ: return without delete
  continue
uncertain-outcome resolution (always in a new context on the primary):
  query exact inbox K/hash/version/disposition for this delivery
  if confirmed ACK: delete with this delivery's current receipt; return
  if confirmed DLQ: return without delete
  if absent/incomplete/unconfirmed: arbitrate inbox K and C4 within remaining C8 budget;
    never infer ACK from a wallet/transaction snapshot alone
    retry only after rollback and absence of effects are positively confirmed; otherwise leave unacked
  after retry budget/deadline, leave delivery unacked for broker redelivery
```

O pseudocódigo é regra de coordenação: conclusão de uma inbox, efeito financeiro e outbox/job aplicáveis são atômicos. Confirmação de snapshot de saldo ou transação sem a inbox específica não autoriza `DeleteMessage`.

## Outbox durável, publishers concorrentes e fencing (M5–M6; Q-08)

Cada transição aplicável de BR-06 e cada movimento real cria evento lógico na mesma UoW financeira: primeira pendência cria `PendingReference`; transição `Processed` (inclusive LOSS) e `Rejected` de regra de negócio criam evento correspondente; `BalanceChanged` somente quando há movimento, incluindo `OPENING` positivo, nunca saldo inicial zero. Retry de pendência não cria evento novo; `FAILED` não exige evento adicional. `eventType`/versão pertencem ao subtipo concreto e a aplicação financeira é dona do contrato; messaging publica envelope serializável opaco, payload JSONB e campos `MoneyProps` imutáveis. ARC-006 define wire schema/serialização sem recalcular timestamps. Contrato downstream exige persistência de eventId junto do side effect em uma transação, por unique `(consumer,eventId)`; payload divergente para o mesmo ID alerta/quarentena. É exemplo de harness futuro, não serviço a construir nesta issue.

Extensão física proposta à outbox: `id` (= eventId, PK; sem coluna `event_id` duplicada), `destination` fixo `wager-events.fifo`, `message_group_id`, `dedup_id`, `enqueued_at` via relógio DB, `lease_token`, `lease_until`, `attempts`, `next_attempt_at`, `published_at`, `exhausted_at`, `last_error_code` sanitizado, `retry_generation` e `total_claims` monotônico. Campos de enqueue são imutáveis; apenas metadados de entrega mudam. Estado inicial exige `attempts=0`, `retry_generation=0`, `total_claims=0`, `next_attempt_at` não nulo e lease nula. CHECKs null-safe exigem token/lease pareados; `published_at` e `exhausted_at` não podem coexistir; estado terminal não mantém lease. READY é não terminal com lease ausente/expirada e devido; LEASED é não terminal, token/lease ativos e devido anteriormente; PUBLISHED/EXHAUSTED são terminais. `attempts` por geração fica em 0..8; `total_claims` em 0..BIGINT_MAX. Antes de incrementar, checar limite, sem overflow silencioso. Payload/eventId permanecem após esgotamento. Índice parcial de polling cobre somente linhas não terminais, filtro compatível com predicado estático e colunas due/lease; não usar `now()` volátil no predicado. Nenhum lock/transação DB permanece aberto durante rede SQS.

Claim inicial poll 1s, quatro slots por publisher; claim somente até capacidade livre. Predicado de seleção: `published_at IS NULL AND exhausted_at IS NULL AND attempts < 8 AND next_attempt_at <= db_now AND (lease_token IS NULL AND lease_until IS NULL OR lease_until <= db_now)`. UoW curta READ COMMITTED seleciona `FOR UPDATE SKIP LOCKED`, ordem `(next_attempt_at,enqueued_at,id)`, limite slots; atualiza token único por claim, lease de 60s baseada em clock DB fresco, incrementa `attempts` da geração e `total_claims` antes da tentativa externa, então commita. Usar `clock_timestamp()` ou instante DB fresco explícito, não relógio do host nem `now()` congelado após espera. `SKIP LOCKED` é para filas, nunca para leituras financeiras. Se commit do claim for incerto, consultar a linha no primário e confirmar ID/token/lease vigentes antes de enviar; token ausente ou diferente significa não enviar.

Rede fora da UoW. Timeout inicial de envio 10s e SDK sem retries escondidos (`maxAttempts=1`); retries pertencem à outbox. Antes do send, revalidar lease/token. Após confirmação de `SendMessage`, nova UoW marca publicação apenas por `(id,token atual,lease ainda ativa,não terminal)` e limpa lease; `affectedRows=0` significa claim stale: não altera estado. Se commit desta marcação for incerto, primeiro reconsultar `published_at` e token no primário; se ainda não marcado e o token continua válido, tentar finalizar a marcação fenced, sem reenviar; se não for mais dono, não alterar metadata e deixar o dono atual resolver. Timeout/falha do send exige reconsulta; se não marcado e ainda dono, reagendar por token vigente ou deixar lease expirar. Nunca presumir que timeout prova ausência de publicação. Duplicate send é possível, especialmente após janela FIFO, e downstream deduplica por eventId. Lease de 60s excede orçamento normal de send/finalização, mas não garante exclusividade externa. Publishers com claims expirados recuperam trabalho.

Backoff outbox com jitter positivo e clamp antes de exponenciar:

```text
base = min(300, 2 * 2^min(max(attempts - 1, 0), 7))
delay = base + uniform_integer(1, min(base, 300 - base)), when base < 300
delay = 300, when base = 300
```

Exemplos sem jitter: tentativa 1→2s, 2→4s, 3→8s, 7→128s, 8→256s (com jitter positivo fica até 300s); cap 300s é atingido antes de jitter adicional. Máximo oito claims por `retry_generation`; claim expirado também conta, evitando crash loop. Varredura de exhaustion, em UoW protegida, seleciona `published_at IS NULL AND exhausted_at IS NULL AND attempts=8 AND (lease_token IS NULL AND lease_until IS NULL OR lease_until <= db_now)`, sem re-claim, e marca EXHAUSTED/limpa lease condicionalmente à geração e lease observadas. Essa varredura cobre a última lease expirada mesmo após crash; falha final pode esgotar imediatamente se ainda detém o token. Pode ter havido entrega externa antes do crash: não declarar perda, `FAILED` financeiro ou efeito reversível. Alertar exhaustion e lag, preservar payload/eventId.

Pseudocódigo de publisher/recovery:

```text
claim up to free slots in short READ COMMITTED UoW:
  select due, nonterminal rows with attempts < 8 and absent/expired lease
    order by next_attempt_at, enqueued_at, id FOR UPDATE SKIP LOCKED
  set unique lease_token, fresh DB lease_until, attempts += 1, total_claims += 1
  commit claim; if uncertain, confirm this exact token on primary or do not send
for each confirmed claim:
  revalidate token and unexpired lease; send once outside DB (SDK maxAttempts=1)
  if SendMessage confirmed:
    in new UoW update PUBLISHED only where id/token match, lease active, nonterminal
    clear lease; if commit uncertain, re-read first and retry fenced mark, never send first
  else:
    re-read; if still owner, set bounded next_attempt_at and clear lease, or let lease expire
    if attempts == 8 and lease absent/expired, conditionally set EXHAUSTED; preserve row
periodic exhaustion sweep:
  select nonterminal attempts=8 rows with absent/expired lease SKIP LOCKED
  set exhausted_at and clear lease, guarded by current generation and terminal state
```

Rearm é uma operação administrativa fora do fluxo automático: em uma UoW, exigir `EXHAUSTED`, anexar registro append-only `(event_id, actor_id, requested_at, reason, previous_generation, new_generation)`, incrementar `retry_generation`, zerar `attempts`, definir `next_attempt_at` com clock DB, limpar `exhausted_at`/erro recuperável e manter `total_claims`, `id`, destino, grupo, dedup e payload. Atualização e registro de auditoria confirmam juntos; ator/motivo não podem ser vazios, geração não pode transbordar e evento `PUBLISHED` nunca é rearmado. O histórico anterior permanece consultável.

Exemplo de claim/fencing: Publisher A seleciona id `evt-1` e grava token A com lease até DB 12:01:00, commita e envia fora da UoW. Se A pausa até depois da expiração, B pode reclamar e gravar token B. A confirmação tardia de A não passa a guarda `(id,token A,lease ativa)`, portanto não marca PUBLISHED nem reagenda em nome do token antigo. B publica com o mesmo eventId/body e só B pode finalizar sob token B. Se A já enviou antes da pausa, pode haver duplicata; dedup downstream absorve-a.

Rearm só operação manual explícita e auditável por evento: ator, timestamp, razão, geração incrementada; zera attempts apenas da geração nova, preserva `total_claims`, mesmo eventId/group/body e histórico; não apaga histórico nem rearma PUBLISHED. Sem endpoint público/script executável nesta missão. Entrega eventual depende de recuperação ou rearm autorizado; outage permanente não tem garantia de entrega infinita.

```mermaid
sequenceDiagram
  participant F as UoW financeira
  participant DB as PostgreSQL / outbox
  participant P1 as Publisher A
  participant P2 as Publisher B
  participant S as wager-events.fifo
  F->>DB: commit financeiro + evento imutável
  P1->>DB: claim devido com SKIP LOCKED e token A
  P2->>DB: claim outro item livre com token B
  P1->>S: SendMessage(eventId estável)
  S-->>P1: confirmação
  P1-xDB: crash antes de published_at
  Note over DB: lease expira; claim seguinte pode publicar de novo
  P2->>DB: claim expirado com token novo
  P2->>S: republica mesmo ID/body
  P2->>DB: marca published somente com token/lease atuais
```

Recuperação cobre: commit financeiro e crash pré-publish; crash pós-claim; sucesso SQS e crash pré-mark; commit de marca incerto; publisher stale após lease vencer; dois ou mais publishers; oito claims/exhaustion e rearm sem tocar no financeiro. Não há singleton, lock global ou lock DB durante I/O.

## Worker persistente de referência, TTL e coordenação (M7; Q-08/Q-12)

Tabela futura `pending_reference_jobs`: PK `transaction_id`, FK real para `wager_transactions` sem cascade; um job por transação PENDING_REFERENCE. Tipos/nullability propostos: `transaction_id TEXT NOT NULL`; `pending_since`, `expires_at`, `created_at TIMESTAMPTZ NOT NULL`; `attempts BIGINT NOT NULL DEFAULT 0 CHECK 0..BIGINT_MAX`; `next_attempt_at TIMESTAMPTZ NOT NULL`; `lease_token TEXT NULL` e `lease_until TIMESTAMPTZ NULL` pareados; `completed_at TIMESTAMPTZ NULL`; `blocked_at TIMESTAMPTZ NULL`; `last_error_code TEXT NULL`. Identidade, criação e `expires_at` são imutáveis; completion/block são mutuamente exclusivos, estado concluído/bloqueado não mantém lease e códigos/timestamps são coerentes. Checks locais null-safe não alegam que o estado da transação referenciada seja igual ao job. Jobs são criados na primeira transição para pendência, na mesma UoW que snapshot inicial e outbox PendingReference, inclusive via HTTP. Replay não cria outro job. Worker termina atomicamente com terminalização, snapshot terminal, evento e efeito aplicável.

Poll 1s e quatro slots iniciais. Claim somente `completed_at IS NULL AND blocked_at IS NULL AND next_attempt_at <= db_now AND (lease_token IS NULL AND lease_until IS NULL OR lease_until <= db_now)`, via `FOR UPDATE SKIP LOCKED`; incrementar `attempts` ao claim (saturar/rejeitar no BIGINT_MAX, nunca overflow), gravar token único e lease DB 60s em UoW curta. `expires_at` não torna job livre: TTL afeta avaliação financeira, enquanto `next_attempt_at` sempre controla execução, inclusive após expiry. Se claim commit incerto, confirmar token/lease na linha no primário; sem confirmação não processar. Não segurar lock de job enquanto espera wallet. Ordem C5 permanece wallet → própria wager transaction → próprio job. Depois dos locks, reler token/lease ainda ativa, estado e deadline; token stale causa rollback/no-op. Terminaliza idempotentemente sem novo efeito; terminal/job inconsistente não ressuscita e vira integridade/alerta. Lease sozinha não protege efeito financeiro: conditional completion e regras de lock/UoW DB o fazem. Sem lock da wallet de referência e sem rede dentro da UoW.

TTL inicial configurável de 15 min começa quando primeira pendência é registrada pelo relógio DB, é imutável e não reinicia em replay/restart. Rechecks antes do TTL não têm teto próprio; backoff em segundos: `base=min(60, 1 * 2^min(max(attempts-1,0),6))`; se `base<60`, `delay=base+uniform_integer(1,min(base,60-base))`, senão `delay=60`. Exemplos sem jitter: tentativas 1→1s, 2→2s, 3→4s, 6→32s, 7+→60s. Antes do prazo, `next_attempt_at=min(expires_at, now+delay)`; ao alcançar TTL, deixar due time no instante de avaliação final. Após TTL, falha de infraestrutura agenda `next_attempt_at=now+delay` (delay limitado a 60s) e alerta overdue. Claim sempre exige `next_attempt_at <= db_now`; não usar `expires_at <= db_now` como OR que bypassa backoff. Por exemplo, job criado às 12:00 tem deadline 12:15 mesmo após restart; às 12:15 torna-se elegível se due; se DB indisponível e tentativa de 12:15 falha, não tenta de novo até o próximo due time. Não usar `occurredAt` externo como relógio.

Sob locks e regras BR-04/05, usar instante lógico de avaliação e `processed_at` da referência em clock DB (não alegar horário de commit). Referência PROCESSED elegível com `processed_at < expires_at` pode continuar mesmo se o worker só executa depois do TTL, se ainda não terminal e regras forem revalidadas. Na avaliação `now >= expires_at`, referência ausente termina `REFERENCE_NOT_FOUND`; existente elegível estruturalmente mas não PROCESSED antes do deadline, inclusive PROCESSED com `processed_at >= expires_at`, termina `REFERENCE_NOT_PROCESSED_TIMEOUT`. Tipo/escopo incompatível ou REJECTED/FAILED conhecido rejeita imediatamente pela precedência C7, inclusive após TTL, sem revelar dados de outro provider. Antes do TTL, referência elegível segue BR-04/05. Lock impede usar referência não confirmada; terminal nunca ressuscita por chegada posterior.

Boundary é estrito: instante igual ao deadline não é “antes”. Casos futuros cobrem chegada em t<, t= e t>deadline; worker atrasado/outage; restart; clock DB; dois workers; reversões/saldo concorrente e referência incompatível. Não republicar comando, mudar idempotency key ou reinvocar ingresso C4. Redelivery consulta inbox/replay; job é fonte de continuação. C8 limita três tentativas/10s por claim. Falha transitória ou commit incerto deixa job recuperável e não marca `blocked_at`; reconsulta no primário e token vigente resolvem resultado quando possível. Só falha de integridade não recuperável diagnosticada pode bloquear operacionalmente, com alerta/recuperação autorizada. `FAILED` só se BR-06/C8 e ausência de efeito forem comprovados; não converter indisponibilidade ou incerteza em rejeição. Cada UoW finaliza no máximo uma vez; se terminal ou token/lease stale, rollback/encerrar como no-op imediato; se estado incompatível, rollback e alerta.

Pseudocódigo do worker; claim e execução financeira são UoWs distintas:

```text
claim one due noncompleted/nonblocked job with SKIP LOCKED
  increment attempts; set token and fresh DB lease; commit
if claim commit uncertain: confirm exact active token on primary or stop
for attempt in C8 budget (at most 3 attempts, at most 10s total):
  begin one financial UoW; acquire wallet, then wager transaction, then job
  if transaction/job inconsistent:
    rollback and confirm rollback; diagnose and alert
    if confirmed: return; do not mask as no-op
    otherwise: discard context; goto uncertain-outcome resolution
  if transaction/job terminal:
    rollback and confirm rollback
    if confirmed: return no-op immediately
    otherwise: discard context; goto uncertain-outcome resolution
  if token stale or lease expired:
    rollback and confirm rollback
    if confirmed: return no-op immediately
    otherwise: discard context; goto uncertain-outcome resolution
  re-read reference and state under locks using DB evaluation time
  if reference is known incompatible or terminal-invalid under BR-04/C7:
    apply authorized REJECTED transition, snapshot, outbox as applicable;
    prepare fenced job completion
  else if eligible reference processed strictly before expires_at:
    revalidate BR-05, balance and limits under locks
    apply PROCESSED or REJECTED according to existing policy, never unconditional effect;
    persist snapshot and ledger/outbox as applicable; prepare fenced job completion
  else if before deadline and reference still absent/pending:
    prepare fenced reschedule: set next_attempt_at with backoff and clear lease conditional on token
  else if at/after deadline:
    decide REFERENCE_NOT_FOUND or REFERENCE_NOT_PROCESSED_TIMEOUT
      according to persisted reference facts and C7 precedence;
    persist terminal state/result, snapshot, outbox/ledger as applicable; prepare fenced job completion
  if an error occurs before commit:
    classify the current UoW outcome; never infer rollback from a generic error
    if rollback is positively confirmed:
      discard context; continue only within original C8 budget
    otherwise:
      discard context; goto uncertain-outcome resolution; do not execute the prepared update
  execute the prepared fenced update (completion or reschedule) before commit
  if affectedRows != 1: rollback entire financial UoW; return stale/no-op
  attempt commit exactly once
  if commit confirmed: return using this attempt's confirmed outcome
  discard the transaction context
  if rollback is positively known:
    continue only within this original C8 budget; do not reuse this attempt's outcome
  else:
    # Includes commit timeout and any generic error/anomaly that does not prove rollback.
    goto uncertain-outcome resolution
uncertain-outcome resolution (always in a new context on the primary):
  inspect transaction/job/token for this claim
  if terminal transaction and completed job with this claim's token/outcome are confirmed: return
  if effects are absent and this token is still current:
    arbitrate; retry only within original C8 budget
  otherwise leave job recoverable; do not infer rollback, finalize twice, reschedule, or block
on diagnosed nonrecoverable integrity anomaly only: rollback financial effects;
  only after rollback is positively confirmed and absence of effects is verified, block through guarded operational path and alert;
  never block/reschedule on uncertain commit or hide inconsistency
after budget/deadline: keep job recoverable and let lease expire; guarded reschedule only after confirmed rollback/absence of effects
```

## Encerramento, recuperação e observabilidade (M8)

No SIGTERM: readiness fica false; parar HTTP novo/trabalho novo conforme role, long polls, receive e claims. Resolver mensagem que chegou na corrida. Grace inicial configurável 45s; futuro `Compose stop_grace_period` deve ser maior ou igual à grace mais margem a validar. Heartbeat só para operação ativa. Somente trabalho cuja inbox específica confirmou `disposition=ACK` após commit aplicável tenta `DeleteMessage` antes de sair; `DLQ` nunca deleta. Não iniciado/rollback conhecido pode devolver visibility=0 após impedir trabalho local. Outcome incerto: não ack; descartar contexto e devolver visibilidade só depois de impedir execução local concorrente; se inseguro, deixar expirar. Lock/identidade DB protegem redelivery, sem promessa de cancelar COMMIT.

Publisher/reference worker param claims e finalizam se possível. Liberar lease por token apenas sem send/efeito em andamento e quando seguro; caso contrário esperar expiração. Shutdown não inventa `published` nem terminalização financeira. Encerrar pools/SDK dentro de deadlines; liveness não depende de serviço externo; readiness exige PG/SQS acessíveis e `draining=false` conforme contrato ARC-006/007.

Logs JSON registram correlation ID e IDs aplicáveis (`messageId`, `transactionId`, `walletId`, `providerId`, `eventId`) e classificação/tentativa/resultado de lease, sem receipt handle, body completo, credenciais ou dado sensível. Métricas sem labels de alta cardinalidade: duplicata inbox/replay; conflito hash/identidade; tentativas SQL, delivery, outbox e referência separadas; DLQ observada (métrica broker separada de contagem local; não inferir envio por erro); lag outbox por `enqueued_at` incluindo exhausted; oldest pending/overdue job; stale lease; latência/status/conflito lock/reconciliação. Alertar exhaustion, poison message, commit desconhecido, referência overdue/integridade e DLQ próxima da retenção. Instrumentação específica e testes são ARC-007.

## Modelo físico conceitual complementar

Sem SQL executável. Tabelas seguem nullability/índices/ordem e atomicidade descritos aqui e em [PERSISTENCE.md](PERSISTENCE.md):

| Tabela | Chaves/constraints/índices propostos | Acesso/ordem |
|---|---|---|
| `inbox_messages` | PK `(consumer_name,message_id)`; `payload_hash TEXT NOT NULL`, `hash_version SMALLINT NOT NULL`; disposition/processed_at/outcome completos ou todos transitórios; checks null-safe e imutabilidade; sem TTL. | Inserção inbox antes de C4; em conflito nova instrução READ COMMITTED. |
| `outbox_messages` | PK `id` (= eventId); campos de enqueue imutáveis; token/lease pareados; `next_attempt_at` inicial obrigatório; `attempts` 0..8 por geração; published/exhausted mutuamente exclusivos, terminais sem lease; rearm append-only auditável. | Índice parcial estático em due/lease de não terminais; ordem `next_attempt_at,enqueued_at,id`; claim SKIP LOCKED, commit, rede, finalização fenced. |
| `pending_reference_jobs` | PK/FK `transaction_id` sem cascade; deadline/identidade imutáveis; attempts, due e lease; completed/blocked coerentes e sem lease; sem cross-row CHECK. | Índice parcial ativo due/lease; claim exige due inclusive pós-TTL; ordem wallet → wager transaction → job na UoW financeira. |

P1–P9, C1–C10 e constraints existentes de wallet/transação/ledger permanecem como aprovadas. Inbox/outbox/job não substituem identidade C4 nem criam FK para entidades de negócio inexistentes. Índices cobrem polling ativo e filtros compatíveis; EXPLAIN/performance não foram alegados. Nenhuma migration/DLL real ou operação de banco/SQS está no escopo.

## Fluxos e cenários de verificação futura (M9)

```mermaid
flowchart TD
  R[Receive + validar envelope] --> V{Válido?}
  V -- não --> D[Sem inbox/efeito; não delete; redrive nativo]
  V -- sim --> I[Reservar inbox na UoW financeira]
  I --> C{Inbox existente?}
  C -- existe --> Q{Linha completa?}
  Q -- não --> MI[Rollback; anomalia; sem delete]
  MI --> MR{Rollback confirmado?}
  MR -- sim --> B[Retry limitado no C8; sem ack]
  MR -- não --> CI[Descartar contexto; resolver no primário]
  Q -- sim --> HV{Hash/version correspondem?}
  HV -- não --> X[Rollback; sem delete; visibilidade curta ou DLQ nativa]
  HV -- sim --> DP{Disposition persistida?}
  DP -- ACK --> UA[Encerrar UoW; confirmar vencedor; Delete com receipt atual]
  DP -- DLQ --> UD[Encerrar UoW; sem Delete; redrive nativo]
  C -- nova --> F[Mesmo use case HTTP; reserva C4 e regras]
  F --> CL{Resultado inicial?}
  CL -- PROCESSED / REJECTED / PENDING_REFERENCE / conflito C2 --> ACK[Concluir inbox ACK + dados aplicáveis]
  CL -- FAILED inicial / replay C2 FAILED --> DLQ[Concluir inbox DLQ; sem novo efeito]
  F -- transitório --> TR{Rollback confirmado?}
  TR -- sim --> B
  TR -- não --> CI
  F -- permanente sem conclusão persistível --> FP[Rollback; sem FAILED/ACK; redrive nativo]
  ACK --> K{Commit confirmado?}
  DLQ --> K
  K -- ACK confirmado na inbox específica --> A[Delete somente ACK]
  K -- DLQ confirmado --> N[Sem Delete]
  K -- rollback confirmado --> B
  K -- incerto --> CI
  CI -- ACK confirmado --> A
  CI -- DLQ confirmado --> N
  CI -- ausência + rollback confirmado --> B
  CI -- sem prova / exhausted --> U[Sem ack; deixar redelivery]
  B --> I
  U --> R[Broker redelivery; nunca inferir por snapshot financeiro]
```

Diagramas separados para publisher, worker de referência e shutdown:

```mermaid
sequenceDiagram
  participant P as Publisher
  participant DB as PostgreSQL
  participant S as SQS
  P->>DB: claim due + token + attempts/lease
  DB-->>P: commit/token confirmado
  P->>S: SendMessage fora da UoW
  alt sucesso confirmado
    S-->>P: confirmação
    P->>DB: marcar PUBLISHED com id+token+lease vigente
    alt mark incerto
      P->>DB: consultar primeiro; finalizar fenced se ainda dono
    else token stale
      DB-->>P: affectedRows=0; não mutar
    end
  else falha/timeout
    P->>DB: consultar; reagendar se dono ou deixar lease expirar
  end
  Note over DB: Sweep attempts=8 + lease ausente/expirada => EXHAUSTED, sem re-claim
  Note over DB: Rearm manual auditável: generation nova; mesmo id/group/body
```

```mermaid
sequenceDiagram
  participant W as Reference worker
  participant DB as PostgreSQL
  W->>DB: claim job due + token/lease; commit
  W->>DB: nova UoW: lock wallet -> transaction -> job
  W->>DB: reler due, deadline, token/lease e estado
  alt estado transaction/job inconsistente
    W->>DB: rollback + diagnóstico/alerta; não mascarar como no-op
  else transaction/job terminal ou token stale/lease expirada
    W->>DB: rollback + return no-op imediato
  else referência conhecida incompatível/terminal inválida (BR-04/C7)
    W->>DB: REJECTED autorizado + resultado/snapshot/outbox; preparar completion fenced
  else referência elegível antes do deadline
    W->>DB: revalidar BR-05/saldo/limite; PROCESSED ou REJECTED + estado/ledger/outbox; preparar completion fenced
  else referência ausente/pendente antes do TTL
    W->>DB: preparar reschedule fenced com backoff e limpeza da lease
  else avaliação >= deadline
    W->>DB: timeout pelos fatos/C7 + estado/terminal_result/snapshot/outbox; preparar completion fenced
  end
  W->>DB: executar completion/reschedule fenced antes do commit
  alt affectedRows != 1
    W->>DB: rollback integral; stale/no-op
  else affectedRows = 1
    W->>DB: commit único
    alt commit confirmado
      W-->>W: return pelo outcome confirmado desta tentativa
    else rollback conhecido
      W->>W: descartar contexto; continuar somente no C8 original
    else commit incerto ou anomalia sem prova de rollback
      W->>W: descartar contexto
      W->>DB: nova consulta no primário: transaction/job/token
    end
  end
  Note over W,DB: affectedRows=0 em completion ou reschedule reverte toda a UoW financeira antes do commit
  Note over W,DB: Erro transitório/commit incerto preserva job; blocked/reschedule requer guardas e ausência de efeito confirmada
  Note over W,DB: Claim separado; sem lock do job durante espera por wallet
```

```mermaid
sequenceDiagram
  participant OS as SIGTERM
  participant W as Worker role
  participant S as SQS
  participant DB as PostgreSQL
  OS->>W: readiness false; stop receive/claims
  W->>W: impedir novo trabalho local; aguardar in-flight até grace
  alt inbox específica ACK commitada
    W->>S: DeleteMessage com receipt atual
  else DLQ, rollback ou outcome incerto
    W->>W: nunca Delete; descartar contexto incerto
    opt seguro após impedir execução local
      W->>S: ChangeMessageVisibility(0)
    end
  end
  W->>DB: liberar lease somente sem send/efeito ativo e token vigente
  W->>W: senão deixar expirar; fechar pools/SDK dentro do prazo
```

Integração futura real em PostgreSQL e emulador/broker autorizado deve cobrir: mesmo `messageId`/body duplicado inclusive após janela de 5 min; ID igual/hash diferente; novo ID mesmo negócio HTTP/SQS; conflitos C2; poison/maxReceiveCount; DB indisponível; crash pós-commit/pré-ack; commit incerto consultando inbox; heartbeat e falha de visibility; shutdown in-flight; 3+ instâncias/grupos; outbox antes/depois send/mark; lease stale; dois publishers; exhaustion/rearm; dedup downstream após janela broker; ordering best effort; REFUND/ROLLBACK precedendo referência com ACK liberando grupo; referência antes/depois TTL e restart/outage; dois workers; atomicidade job/ledger/snapshot/evento/inbox; reconciliação final. Assertar counters, ausência de perda de evento confirmado na outbox, nenhum ack prematuro e nenhum FAILED incerto. Nenhum desses testes foi executado nesta entrega; nenhuma compatibilidade de broker/ORM é inferida.

| Decisão | IDs/rastreabilidade | Prova futura |
|---|---|---|
| M1–M2: topologia, FIFO, envelope, slots, heartbeat, retry/redrive | TX-06, MSG-01–03, §13-C5/C7, OBS-01/02, BR-04/06/10 | Broker real/autorizado, retries, retenção, shutdown e compatibilidade Q-11. |
| M3–M4: inbox, hash de transporte, commit/ack/DLQ | MSG-02, MSG-04, TX-06, TST-02/04, TL-A5, BR-A6/A10 | Duplicação, conflito, crash, commit incerto e DLQ reais. |
| M5–M6: outbox atômica, claims concorrentes, fencing/exhaustion | MSG-05, EVT-01/02, §13-C6, TST-04, TL-A4/A5, BR-A6/A10 | Duas+ instâncias, crashes em cada boundary, downstream dedup/rearm e reconciliação. |
| M7: job persistente, TTL e coordenação | TX-05/06, §13-C7, BR-A4/A6/A10, C5–C7 | Referência nos boundaries, concorrência de workers, outage/restart e atomicidade. |
| M8: shutdown e observabilidade | MSG-03, OBS-01/02, TL-A5 | SIGTERM em cada fase, health e alarmes em integração. |

## Limites e gates (M10)

Q-08 (claim/outbox/destino/ordenação/retry/TTL) e Q-12 (mensagem inválida/hash/ack/coordenação de job) têm resposta proposta neste nível, condicionada à revisão e integração. Q-11 continua gate de compatibilidade real; Q-13 exige confirmação do proprietário sobre regras externas/prazo. ARC-006 ainda define wire contracts HTTP/SQS/eventos; ARC-007 define testes e observabilidade reais. Q-02/03/07 são decisões ARC-004 integradas; Q-09 está vigente após ARC-003 integrada; cinco questões de domínio históricas preservadas. Defaults de slots, timeout, TTL e tentativas não foram medidos. Não alterar requisito de negócio, assumir suporte do emulador, criar contrato downstream completo nem chamar implementação de aprovada.

## Referências técnicas

- [Amazon SQS FIFO queue delivery logic](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-understanding-logic.html)
- [Amazon SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)
- [Amazon SQS dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)
- [Amazon SQS `SendMessage` API](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SendMessage.html)
- [PostgreSQL `SELECT` and `SKIP LOCKED`](https://www.postgresql.org/docs/current/sql-select.html)

As referências descrevem semântica documentada do serviço/banco; não comprovam compatibilidade de LocalStack/MiniStack, SDK, ORM ou versão usada futuramente.
