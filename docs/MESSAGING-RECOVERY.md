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

Vetor reproduzível baseado no envelope BRL da seção 10 do enunciado, sem newline final. Os bytes exatos abaixo têm `transport_hash_v1 = 473b88713ddb25d370dca55b16845d84228009bfa5a781ef3c579067a6bdef9d`. Uma redelivery com body idêntico, mesmo depois da janela de dedup SQS, tem o mesmo hash. Apenas reordenar `type` e `messageId`, mantendo os mesmos valores, produz `d1817fd13938f7bb09f4f34567f2b059b17a3e0b1875b9a1706037ea524199b9`: mesma identidade com body/hash divergente, portanto conflito de transporte. Isso não conflita com C3: o hash canônico do comando BET de BRL é `66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4` nos vetores já registrados em [CONCURRENCY-IDEMPOTENCY.md](CONCURRENCY-IDEMPOTENCY.md); ordem de propriedades e metadados do envelope não entram nele.

```json
{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"transaction-123","idempotencyKey":"provider-a:transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}}
```

Propor `hash_version=1`, `disposition` textual `ACK|DLQ`, `processed_at`, `outcome_code` de classificação de transporte/negócio sem criar failureCode BR, e `transaction_id` opcional como referência lógica auditável (sem FK obrigatória). Hash, versão, identidade e `received_at` são imutáveis. `disposition` e `processed_at` devem estar pareados por CHECK null-safe; linha incompleta é só transitória, jamais commit válido. Não propõe CHECK diferível.

Reserva conceitual: `INSERT ... ON CONFLICT DO NOTHING RETURNING` na mesma UoW financeira e antes da reserva idempotente C4. Se não inserir, uma nova instrução READ COMMITTED consulta a chave composta: aguarda concorrente quando necessário; rollback libera disputa. Mesma hash/versão e resultado completo respeita disposition persistida sem invocar domínio. Hash diferente preserva linha vencedora, reverte UoW atual e segue caminho DLQ sem ack. Linha ausente/incompleta após conflito é anomalia: rollback, retry limitado e alerta, nunca tratar como duplicata confirmada.

Para mensagem nova válida, inbox, resultado C2/C4/C5, efeito/ledger, outbox, job de referência e conclusão da inbox compartilham um commit. Replay ou conflito C2 iniciado por mensagem nova também conclui a nova inbox. Não há commit separado de inbox/efeitos nem dedup in-memory como autoridade. Mensagem estruturalmente inválida não reserva inbox ou identidade financeira; classificação é pelo broker/DLQ e logs redigidos. Retenção de inbox e identidade de comando não tem TTL/purge automático nesta missão.

### Classificação de falha e política de ack

| Classe/resultado confirmado | Persistência/ação | Ack da entrega atual |
|---|---|---|
| `PROCESSED` (inclui LOSS), `REJECTED` de negócio, replay original confirmado, conflito C2 terminal sem efeito novo | Commit inbox completa e resultado aplicável | `DeleteMessage` somente após confirmação do commit, usando receipt handle atual. |
| `PENDING_REFERENCE` com job, snapshot e evento duráveis | Commit atômico; worker persistente passa a ser dono da continuação | Ack após commit; não prender grupo FIFO à espera da referência. |
| Duplicata inbox com hash/version e disposition `ACK` completas | Nenhum efeito financeiro novo | Ack após confirmar registro vencedor. |
| Malformada/tipo desconhecido, hash divergente, permanente ou disposition `DLQ` confirmada | Sem novo efeito; não alterar linha vencedora. Redrive nativo por maxReceiveCount; para permanente determinística, visibilidade 1s encurta tentativas sem cópia/delete manual. | Não deletar; deixar redrive nativo agir. |
| Transitória, lock/deadlock ou DB indisponível | Rollback quando conhecido; backoff M2; não persistir `FAILED` | Sem ack. |
| Commit incerto | Novo contexto no primário consulta inbox específica K e hash/disposition. Ausência isolada não prova rollback; arbitrar inbox e identidade C4 no orçamento. Snapshot financeiro sozinho não confirma inbox. | Sem ack até confirmação; após esgotar, deixar redeliver. |
| `FAILED` durável permitido e confirmado por BR-06/C8 | Somente quando ausência de efeito estiver comprovada e estado autorizado estiver gravado | Não ack; redrive a DLQ. Incerto nunca se terminaliza. |
| Erro/timeout de `DeleteMessage` | Transação confirmada não é revertida; nova entrega consulta inbox | Não repetir efeito; recibo obsoleto nunca substitui receipt atual. |

Receipt handle é específico da entrega, nunca identidade persistida/logada. Erro ao deletar pode causar redelivery. DLQ pode receber mensagem cuja UoW commitou mas ack falhou ou esgotou durante outage: verificar inbox/negócio antes de qualquer ação, nunca inferir `FAILED`. Redrive manual só depois de diagnóstico/autorização; mantém envelope, key e `messageId`, não reseta inbox/identidade e não ressuscita `FAILED`/`REJECTED`. Mensagem permanente re-enviada idêntica volta a DLQ. Reprocessamento com semântica nova exige autorização fora da rotina. Não há auto-redrive nem publicação manual na DLQ seguida de exclusão da origem.

## Outbox durável, publishers concorrentes e fencing (M5–M6; Q-08)

Cada transição aplicável de BR-06 e cada movimento real cria evento lógico na mesma UoW financeira: primeira pendência cria `PendingReference`; transição `Processed` (inclusive LOSS) e `Rejected` de regra de negócio criam evento correspondente; `BalanceChanged` somente quando há movimento, incluindo `OPENING` positivo, nunca saldo inicial zero. Retry de pendência não cria evento novo; `FAILED` não exige evento adicional. `eventType`/versão pertencem ao subtipo concreto e a aplicação financeira é dona do contrato; messaging publica envelope serializável opaco, payload JSONB e campos `MoneyProps` imutáveis. ARC-006 define wire schema/serialização sem recalcular timestamps. Contrato downstream exige persistência de eventId junto do side effect em uma transação, por unique `(consumer,eventId)`; payload divergente para o mesmo ID alerta/quarentena. É exemplo de harness futuro, não serviço a construir nesta issue.

Extensão física proposta à outbox: `destination` fixo `wager-events.fifo`, `message_group_id`, `dedup_id`, `enqueued_at` via relógio DB, `lease_token`, `lease_until`, `attempts`, `next_attempt_at`, `published_at`, `exhausted_at`, `last_error_code` sanitizado, `retry_generation` e `total_claims` monotônico. Campos de enqueue são imutáveis; apenas metadados de entrega mudam. Estados por predicados coerentes e CHECKs null-safe: READY (não publicado/exhausted e lease ausente/expirada), LEASED (não terminal e lease/token ativos), PUBLISHED (`published_at` presente), EXHAUSTED (`exhausted_at` presente sem published). Payload/eventId permanecem após esgotamento. Índice parcial de polling cobre linhas não terminais por due/lease e não usa `now()` volátil no predicado. Counters/timestamps têm guardas locais. Nenhum lock/transação DB permanece aberto durante rede SQS.

Claim inicial poll 1s, quatro slots por publisher; claim somente até capacidade livre. UoW curta READ COMMITTED: selecionar eventos devidos, não publicados/esgotados e sem lease ativa, `FOR UPDATE SKIP LOCKED`, ordem `(next_attempt_at,enqueued_at,id)`, limite slots; atualizar token único por claim, lease de 60s baseada em clock DB fresco e `attempts`/`total_claims` antes de tentativa externa; commitar claim. Usar `clock_timestamp()` ou instante DB fresco explícito, não relógio do host nem `now()` congelado após espera. `SKIP LOCKED` é para filas, nunca para leituras financeiras. Se commit do claim for incerto, confirmar token ativo antes de enviar.

Rede fora da UoW. Timeout inicial de envio 10s e SDK sem retries escondidos (`maxAttempts=1`); retries pertencem à outbox. Antes do send, revalidar lease/token. Após confirmação de `SendMessage`, nova UoW marca publicação apenas por `(id,token atual,lease ainda ativa,não terminal)`. `affectedRows=0` significa claim stale: não altera estado. Timeout/falha ou commit da marcação incerto exige reconsultar `published_at`/token; se não marcado e ainda dono, revalidar e reagendar ou deixar expirar. Nunca presumir que timeout prova ausência de publicação. Duplicate send é possível, especialmente após janela FIFO, e downstream deduplica por eventId. Lease de 60s excede orçamento normal de send/finalização, mas não garante exclusividade externa. Publishers com claims expirados recuperam trabalho.

Backoff outbox com jitter positivo e clamp antes de exponenciar:

```text
base = min(300, 2 * 2^min(max(attempts - 1, 0), 7))
delay = base + uniform_integer(1, min(base, 300 - base)), when base < 300
delay = 300, when base = 300
```

Exemplos sem jitter: tentativa 1→2s, 2→4s, 3→8s, 7→128s, 8→256s (com jitter positivo fica até 300s); cap 300s é atingido antes de jitter adicional. Máximo oito claims por `retry_generation`; claim expirado também conta, evitando crash loop. Falha/lease expirada no último claim marca EXHAUSTED em UoW protegida; a varredura deve resolver última lease expirada sem depender de novo claim. Pode ter havido entrega externa antes do crash: não declarar perda, `FAILED` financeiro ou efeito reversível. Alertar exhaustion e lag, preservar payload/eventId.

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

Tabela futura `pending_reference_jobs`: PK `transaction_id`, FK real para `wager_transactions` sem cascade; um job por transação PENDING_REFERENCE. Metadados: identidade/deadline imutáveis (`created_at`/`pending_since`, `expires_at`), `attempts`, `next_attempt_at`, `lease_token`/`lease_until`, `completed_at`, `blocked_at` e `last_error_code` sanitizado conforme necessidade. Jobs são criados na primeira transição para pendência, na mesma UoW que snapshot inicial e outbox PendingReference, inclusive via HTTP. Replay não cria outro job. Worker termina atomicamente com terminalização, snapshot terminal, evento e efeito aplicável.

Poll 1s e quatro slots iniciais. Claim de item devido/vencido via `FOR UPDATE SKIP LOCKED` e token/lease DB de 60s em UoW curta antes de tentar wallet; não segurar lock de job enquanto espera wallet. Ordem C5 permanece wallet → própria wager transaction → próprio job. Depois dos locks, reler token/lease/estado/deadline; token stale causa rollback/no-op. Terminaliza idempotentemente sem novo efeito; terminal/job inconsistente não ressuscita e vira integridade/alerta. Lease sozinha não protege efeito financeiro: conditional completion e regras de lock/UoW DB o fazem. Sem lock da wallet de referência e sem rede dentro da UoW.

TTL inicial configurável de 15 min começa quando primeira pendência é registrada pelo relógio DB, é imutável e não reinicia em replay/restart. Rechecks antes do TTL não têm teto próprio; backoff em segundos: `base=min(60, 1 * 2^min(max(attempts-1,0),6))`; se `base<60`, `delay=base+uniform_integer(1,min(base,60-base))`, senão `delay=60`. Exemplos sem jitter: tentativas 1→1s, 2→2s, 3→4s, 6→32s, 7+→60s. `next_attempt_at=min(expires_at, now+delay)` enquanto aguarda. Por exemplo, job criado às 12:00 tem deadline 12:15 mesmo após restart; às 12:15 é elegível para avaliação final. Se DB indisponível às 12:15, retry infra agenda até 60s depois e alerta overdue, sem loop apertado ou declarar expiração sem fatos protegidos. Não usar `occurredAt` externo como relógio.

Sob locks e regras BR-04/05, usar instante lógico de avaliação e `processed_at` da referência em clock DB (não alegar horário de commit). Referência PROCESSED elegível com `processed_at < expires_at` pode continuar mesmo se o worker só executa depois do TTL, se ainda não terminal e regras forem revalidadas. Na avaliação `now >= expires_at`, referência ausente termina `REFERENCE_NOT_FOUND`; existente elegível estruturalmente mas não PROCESSED antes do deadline, inclusive PROCESSED com `processed_at >= expires_at`, termina `REFERENCE_NOT_PROCESSED_TIMEOUT`. Tipo/escopo incompatível ou REJECTED/FAILED conhecido rejeita imediatamente pela precedência C7, inclusive após TTL, sem revelar dados de outro provider. Antes do TTL, referência elegível segue BR-04/05. Lock impede usar referência não confirmada; terminal nunca ressuscita por chegada posterior.

Boundary é estrito: instante igual ao deadline não é “antes”. Casos futuros cobrem chegada em t<, t= e t>deadline; worker atrasado/outage; restart; clock DB; dois workers; reversões/saldo concorrente e referência incompatível. Não republicar comando, mudar idempotency key ou reinvocar ingresso C4. Redelivery consulta inbox/replay; job é fonte de continuação. C8 limita três tentativas/10s por claim. Falha transitória deixa job recuperável. `FAILED` só se BR-06/C8 e ausência de efeito forem comprovados; falha/integridade irresolvida bloqueia job operacionalmente com alerta e recuperação autorizada, sem rejeição inventada. Cada UoW finaliza no máximo uma vez; terminal/no-op retorna, anomalia faz rollback.

## Encerramento, recuperação e observabilidade (M8)

No SIGTERM: readiness fica false; parar HTTP novo/trabalho novo conforme role, long polls, receive e claims. Resolver mensagem que chegou na corrida. Grace inicial configurável 45s; futuro `Compose stop_grace_period` deve ser maior ou igual à grace mais margem a validar. Heartbeat só para operação ativa. Trabalho confirmado tenta DeleteMessage antes de sair. Não iniciado/rollback conhecido pode devolver visibility=0 após impedir trabalho local. Outcome incerto: não ack; descartar contexto e devolver visibilidade só depois de impedir execução local concorrente; se inseguro, deixar expirar. Lock/identidade DB protegem redelivery, sem promessa de cancelar COMMIT.

Publisher/reference worker param claims e finalizam se possível. Liberar lease por token apenas sem send/efeito em andamento e quando seguro; caso contrário esperar expiração. Shutdown não inventa `published` nem terminalização financeira. Encerrar pools/SDK dentro de deadlines; liveness não depende de serviço externo; readiness exige PG/SQS acessíveis e `draining=false` conforme contrato ARC-006/007.

Logs JSON registram correlation ID e IDs aplicáveis (`messageId`, `transactionId`, `walletId`, `providerId`, `eventId`) e classificação/tentativa/resultado de lease, sem receipt handle, body completo, credenciais ou dado sensível. Métricas sem labels de alta cardinalidade: duplicata inbox/replay; conflito hash/identidade; tentativas SQL, delivery, outbox e referência separadas; DLQ observada (métrica broker separada de contagem local; não inferir envio por erro); lag outbox por `enqueued_at` incluindo exhausted; oldest pending/overdue job; stale lease; latência/status/conflito lock/reconciliação. Alertar exhaustion, poison message, commit desconhecido, referência overdue/integridade e DLQ próxima da retenção. Instrumentação específica e testes são ARC-007.

## Modelo físico conceitual complementar

Sem SQL executável. Tabelas seguem nullability/índices/ordem e atomicidade descritos aqui e em [PERSISTENCE.md](PERSISTENCE.md):

| Tabela | Chaves/constraints/índices propostos | Acesso/ordem |
|---|---|---|
| `inbox_messages` | PK `(consumer_name,message_id)`; hash+versão; disposition/processed_at pareados null-safe; imutabilidade de identidade/hash/resultado | Inserção inbox antes de C4; em conflito nova instrução READ COMMITTED. Sem TTL. |
| `outbox_messages` | PK `event_id`; shape object e payload imutável; predicados READY/LEASED/PUBLISHED/EXHAUSTED; counters e timestamps coerentes; índice parcial due/lease sem `now()` | `next_attempt_at,enqueued_at,id`; claim SKIP LOCKED, commit claim, rede, depois finalização fenced por token. |
| `pending_reference_jobs` | PK/FK `transaction_id` sem cascade; deadline/identidade imutáveis; metadata/estado terminal coerentes; índice parcial de due/lease, sem predicado volátil | Claim separado; depois wallet → wager transaction → job. UoW final compartilha snapshot/ledger/outbox. |

P1–P9, C1–C10 e constraints existentes de wallet/transação/ledger permanecem como aprovadas. Inbox/outbox/job não substituem identidade C4 nem criam FK para entidades de negócio inexistentes. Índices cobrem polling ativo e filtros compatíveis; EXPLAIN/performance não foram alegados. Nenhuma migration/DLL real ou operação de banco/SQS está no escopo.

## Fluxos e cenários de verificação futura (M9)

```mermaid
flowchart TD
  R[Receive + validar envelope] --> V{Válido?}
  V -- não --> D[Sem inbox/efeito; não delete; redrive nativo]
  V -- sim --> I[Reservar inbox na UoW financeira]
  I --> C{Inbox existente?}
  C -- hash igual ACK completo --> A[Ack entrega atual]
  C -- hash divergente/DLQ --> X[Rollback; visibilidade curta; DLQ nativa]
  C -- nova --> F[Mesmo use case HTTP; reserva C4 e regras]
  F --> U[Persistir resultado + ledger + outbox + job + inbox]
  U --> K{Commit confirmado?}
  K -- sim, terminal ou pendente durável --> A
  K -- conhecido rollback/transitório --> B[Backoff; sem ack]
  K -- incerto --> Q[Consultar inbox específica; sem prova, não ack]
  B --> R
  Q --> R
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
