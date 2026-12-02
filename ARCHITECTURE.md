# Arquitetura

## Implementação atual

O processador é um monólito modular executado em quatro processos Bun.
NestJS 11.1.6 compõe as dependências e serve HTTP na role `api`.
TypeScript 5.9.3 usa configuração strict. As outras roles são
`sqs-consumer`, `reference-worker` e `outbox-publisher`.
O entrypoint `src/main.ts` seleciona a role, e `src/bootstrap` compõe suas
dependências. `src/financial`
contém domínio puro, casos de uso e adaptadores HTTP/SQL. `src/messaging`
coordena transporte SQS e trabalho durável. `src/shared` reúne a infraestrutura
compartilhada, incluindo configuração de banco, persistência, wire e observabilidade.

```mermaid
flowchart LR
  HTTP["Cliente HTTP"] --> API["api"]
  SQ["SQS · wager-transactions.fifo"] --> C["sqs-consumer"]
  C -->|"ack após commit"| SQ
  SQ -->|"redrive"| DLQ["SQS · wager-transactions-dlq.fifo"]
  API --> USE["financial / application"]
  C --> USE
  R["reference-worker"] --> USE
  USE --> DOM["financial / domain"]
  USE -->|"commit atômico dos registros aplicáveis"| DB[("PostgreSQL · fonte de verdade<br/>wallet, ledger, transações<br/>inbox, outbox, jobs de referência")]
  DB -->|"jobs pendentes"| R
  DB -->|"outbox após commit"| P["outbox-publisher"]
  P -->|"publica evento"| EV["SQS · wager-events.fifo"]
  P -->|"registra entrega"| DB
```

O consumidor lê comandos da fila de origem e só confirma a entrega depois
do commit. A fila de eventos recebe publicações da outbox. PostgreSQL
coordena os jobs de referência, sem uma fila SQS adicional.

PostgreSQL 16.14 concentra o estado financeiro e a coordenação durável. MikroORM
6.6.2 e o driver pg 8.16.3 usam Knex 3.1.0 nas consultas de lock
parametrizadas. Money guarda centavos em `bigint` e cruza o wire em decimal
de escala dois. O banco armazena centavos em `NUMERIC` com restrições de
integralidade e faixa. Migrations versionadas e reversíveis são aplicadas com
um papel separado do papel de runtime.

Uma escrita financeira usa `READ COMMITTED`, lock `FOR NO KEY UPDATE` por
wallet e releitura com `refresh: true`. A mesma transação grava o efeito,
o ledger imutável, as identidades e os registros duráveis aplicáveis. A
unicidade de chave idempotente e de identidade externa por provider mantém
replays vinculados ao snapshot inicial. As consultas podem mostrar o estado
atual. A reconciliação lê wallet e ledger em `REPEATABLE READ READ ONLY` e
sinaliza divergência sem corrigir os dados. Contenção na mesma wallet aumenta
a espera. Wallets independentes podem progredir em paralelo.

O AWS SDK SQS 3.922.0 conecta as roles ao broker. O ambiente local usa
LocalStack 4.8.1 com filas FIFO. O consumidor confirma o recebimento após
commit durável. Redelivery e falhas na confirmação são tratadas pela inbox.
A fila DLQ recebe mensagens classificadas pela política de redrive. O publisher
envia eventos registrados na outbox após commit e usa `SKIP LOCKED`, leases e
fencing ao atualizar o estado da entrega. Falha entre o envio e a marcação pode
produzir nova entrega. Consumidores downstream podem deduplicar por `eventId`.
Jobs de referência mantêm o deadline original no relógio PostgreSQL e
retomam pendências com claims protegidos por lease e fencing. Backoff e
exhaustion preservam estado para recuperação e auditoria.

A API oferece liveness de processo e readiness que depende do PostgreSQL e da
topologia SQS. As roles drenam trabalho ativo no SIGTERM dentro da janela de
grace. Logs JSON e métricas por processo registram falhas e recuperação.
As rotas abertas e a topologia loopback são destinadas a desenvolvimento e
testes locais. As observações temporais se limitam à configuração executada
e à janela medida. [Setup](README.md) · [Contratos](docs/COMMUNICATION-CONTRACTS.md) · [Matriz de aceitação](docs/ACCEPTANCE-MATRIX.md)

## Histórico das decisões de arquitetura

Os blocos a seguir registram as decisões de desenho e a arquitetura-alvo da Issue
[#9 (ARC-001)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/9)
na época da proposta. A seção Implementação atual descreve as roles, módulos e filas em uso. As regras de domínio estão em
[DOMAIN-RULES.md](docs/DOMAIN-RULES.md), a baseline em
[REQUIREMENTS.md](docs/REQUIREMENTS.md) e o histórico das questões em
[OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md). A decisão correspondente está na
[ADR 0001](docs/adr/0001-modular-monolith-hexagonal-architecture.md).

## Decisão em resumo

Um repositório e uma unidade de código versionada formam um monólito modular, organizado com Ports and Adapters e DDD tático. O processo pode ser executado em roles independentes e replicáveis. `financial` concentra o único bounded context financeiro; `messaging` coordena transporte e entrega; `platform` fornece adaptadores técnicos; `bootstrap` compõe as dependências. PostgreSQL é a fonte de verdade de efeitos financeiros, identidade persistente e trabalho de integração pendente. Limites lógicos entre módulos não criam transações distribuídas: uma operação financeira e seus registros aplicáveis compartilham uma UoW SQL.

## Componentes e fronteiras

```mermaid
flowchart LR
  HTTP[Cliente HTTP] --> H[Adapter HTTP financeiro]
  CQ[Command queue / SQS] --> MI[Adapter SQS inbound]
  REF[Agendador de referência] --> RW[Entrypoint reference-worker]
  OP[Entrypoint outbox-publisher] --> MA[messaging / application]
  H --> FA[financial / application]
  MI --> MA[messaging / application]
  RW --> FA
  MA -->|ProcessWagerTransaction| FA
  FA --> FD[financial / domain]
  FA -. usa ports .-> P[Ports junto aos consumidores]
  MA -. usa ports .-> P
  PA -. implementa ports .-> P
  PA --> DB[(PostgreSQL único)]
  MA -->|PublishPendingOutboxEvents| O[Orquestração de entrega outbox]
  O -->|ler/coordenar registro durável| DB
  O -->|IntegrationEventPublisher| MP["Adapter de publicação outbound"]
  MP --> ED["wager-events.fifo (proposta ARC-005)"]
  B[bootstrap / composition roots] -. compõe .-> H
  B -. compõe .-> MI
  B -. compõe .-> RW
  B -. compõe .-> OP
  B -. injeta adapters .-> PA
  B -. injeta adapters .-> MP
```

Linhas contínuas representam chamadas/fluxos de execução; setas pontilhadas representam dependências de código e composição. A implementação/adaptador depende da port declarada pelo consumidor; bootstrap compõe as implementações com os consumidores. O destino de eventos proposto é logicamente distinto da fila de comandos e está descrito em Q-08/ARC-005, condicionado à revisão. Não há HTTP/RPC entre módulos, nem serviços Nest mutuamente dependentes.

| Módulo | Responsabilidade e propriedade | Limite |
|---|---|---|
| `financial` | Bounded context financeiro. `domain` possui Money, Wallet, wagering, ledger e eventos/tipos financeiros puros. `application` coordena casos de uso, portas de persistência/transação e contratos de integração. | Wallet é aggregate root para consistência do saldo. WagerTransaction e ledger têm ciclos de vida próprios; não são coleções ilimitadas dentro da Wallet. Domínio não consulta ORM/broker. Não depende de `messaging` concreto. |
| `messaging` | Suporte de entrega: consumidor, inbox, adapters SQS, publicação de outbox, polling/workers e lifecycle. Sua aplicação define portas de transporte/entrega que consome. | Não é um segundo contexto financeiro e não implementa regras ou mutações de wallet. O worker de referência chama a entrada de aplicação financeira. Inbox SQS e efeitos aplicáveis participam da mesma UoW. ARC-005 detalha ack, fencing e recuperação sem novo serviço. |
| `platform` | Composição de adapters concretos de persistência por feature, mecanismo/conexão transacional, configuração validada, telemetry, health, lifecycle e clock/IDs quando necessários. | Não contém regras financeiras nem é dependência universal. Implementações dependem dos contratos; consumidores não importam implementações `platform`. Não fixa ORM, emulador, versões ou bibliotecas. |
| `bootstrap` | Composition roots e entrypoints HTTP/SQS/reference/outbox. DI Nest fica na borda e seleciona uma role explícita. | Sem service locator global. Inicializa apenas os loops da role selecionada; subir API não inicia consumidores ou publishers implicitamente. |

## Estratégia de concorrência e idempotência — ARC-004

As UoWs de escrita financeira usam PostgreSQL `READ COMMITTED` e lock da linha wallet com `SELECT ... FOR NO KEY UPDATE` antes de ler saldo, versão ou fatos financeiros autoritativos. O lock dura até commit/rollback; depois de espera, a aplicação relê a linha atual no mesmo contexto transacional. A linha wallet representa a unidade de concorrência do desafio: operações na mesma wallet serializam, wallets distintas podem progredir em paralelo. A escolha é simples e permite validar saldo, referência, reversões, estado e ledger sob uma única UoW; não promete throughput, FIFO ou ausência de deadlocks. Reconciliação de leitura `REPEATABLE READ READ ONLY` da ARC-003 permanece independente.

Ingresso externo reserva identidade com índice único por `(provider_id,idempotency_key)` e preserva a unicidade existente por `(provider_id,external_transaction_id)`. Um único INSERT concorrente arbitra ambas as identidades; hash canônico v1, resposta inicial imutável e resultado terminal separado sustentam replay sem reexecutar efeitos. Detalhes C1–C10, trade-offs, fluxos e limites estão em [CONCURRENCY-IDEMPOTENCY.md](docs/CONCURRENCY-IDEMPOTENCY.md) e [ADR 0004](docs/adr/0004-wallet-row-locking-and-durable-idempotency.md). São decisões de desenho ARC-004 integradas, não evidência de ORM/driver/DB executado. ARC-005 propõe política de transporte e recuperação; ARC-006 define contratos finais.

Eventos de integração são contratos serializáveis pertencentes à aplicação financeira e lidos pelo publisher. Não expõem entidades ORM ou instâncias Money. O domínio não conhece DTO HTTP, decorators Nest, SDK SQS ou I/O.

## Mensageria durável e recuperação — ARC-005

As decisões M1–M10 de inbox/ack/DLQ, publishers concorrentes de outbox, fencing de leases, worker persistente de referência/TTL, backoff e shutdown foram integradas pelo PR #20 e estão em [MESSAGING-RECOVERY.md](docs/MESSAGING-RECOVERY.md) e [ADR 0005](docs/adr/0005-durable-messaging-and-recovery.md). Elas usam somente os módulos e roles já descritos acima: não criam serviço, boundary ou contexto financeiro. PostgreSQL segue autoridade; SQS é at-least-once e não oferece promessa de exactly-once. Q-08/Q-12 estão decididas no nível de desenho; Q-11 e Q-13 permanecem abertas. Contratos wire finais são documentados na ARC-006; validação operacional permanece ARC-007.

## Camadas e direção das dependências

```mermaid
flowchart TD
  IN[Adapters inbound: HTTP / SQS / workers] --> APP[Application: casos de uso e ports]
  APP --> DOM[Domain: regras e invariantes]
  APP --> PORTS[Ports declaradas pela application]
  OUT[Adapters outbound] -. implementa .-> PORTS
  BOOT[Bootstrap] -. compõe .-> IN
  BOOT -. injeta .-> OUT
  OUT --> DB[(PostgreSQL)]
  OUT --> DEST["wager-events.fifo (proposta ARC-005)"]
```

Adapters inbound chamam application; application usa domain e ports; adapters outbound implementam ports declaradas junto aos consumidores. A seta de implementação aponta do adapter à port; ela não indica que application importa o adapter. Bootstrap conhece ambos e compõe a aplicação. Domain não depende de application. Application usa contratos TypeScript sem Nest, ORM ou SDK; Nest provider factories/tokens ficam na composição. Não exigir interface para cada classe, generic repository, base entity genérica nem framework próprio: introduzir abstrações apenas em fronteiras úteis.

Uma operação coordenada passa por uma UoW conceitual via port no nível do use case. Repositories e adapters de escrita participam do mesmo contexto transacional, sem commits próprios nem EntityManager/conexão global. A assinatura da UoW e o ORM permanecem em aberto; lock, isolamento e retry de escrita seguem a decisão de desenho ARC-004 sujeita a revisão, enquanto Q-09 define reconciliação e cursor. Consultas podem usar read ports/projeções sem carregar aggregates desnecessários.

## Casos de uso e ports conceituais

| Entrada | Caso de uso conceitual | Observação |
|---|---|---|
| HTTP financeiro | `OpenWallet`, `GetWallet`, `ListWalletLedger`, `ProcessWagerTransaction`, `GetWagerTransaction`, `GetProviderWagerTransaction`, `ReconcileWallet` | `ProcessWagerTransaction` é o ingresso comum de HTTP e SQS após validação de transporte. `OPENING` só ocorre em `OpenWallet`; não existe comando público de wagering para ele. |
| SQS inbound | `ConsumeWagerTransactionRequested` → `ProcessWagerTransaction` | Consumidor valida envelope e invoca a entrada financeira com contexto de transporte; a aplicação coordena inbox e efeitos aplicáveis na única UoW. |
| `reference-worker` interno | `ReprocessPendingReference` | Sem endpoint HTTP público extra. Continua a transação existente, revalida as regras e compartilha o núcleo protegido do comando, sem reiniciar o ingresso idempotente. |
| Outbox publisher | `PublishPendingOutboxEvents` | Orquestra leitura/coordenação de registros duráveis e usa `IntegrationEventPublisher` para `wager-events.fifo`, destino proposto em ARC-005. |
| Plataforma | Health live/ready | Abertos e sem autenticação; readiness considera PostgreSQL e SQS alcançáveis conforme baseline. |

Ports outbound conceituais, a dividir/nomear em ARC-002–006 conforme necessidade: `UnitOfWork`/`TransactionContext`, `WalletRepository`, `WagerTransactionRepository` (identidade, referências, reversões e resultados duráveis sem fixar storage), `LedgerRepository`, `InboxStore`, `OutboxWriter`, `OutboxDeliveryStore`, `MessageReceiver`/`Acknowledger`, `IntegrationEventPublisher`, `Clock`/`IdGenerator`, read ports e futura `ProviderIdentityPort`. Não são assinaturas finais nem prescrição de classes concretas.

## Fluxos, atomicidade e entrega

### HTTP: transação financeira

```mermaid
sequenceDiagram
  participant C as Cliente HTTP
  participant H as Adapter HTTP
  participant A as ProcessWagerTransaction
  participant U as UoW / PostgreSQL
  C->>H: comando + Idempotency-Key
  H->>H: validar transporte e mapear DTO
  H->>A: comando validado
  A->>U: iniciar UoW
  A->>U: carregar estado persistido necessário
  U-->>A: estado persistido
  A->>A: domain/application avaliam identidade, escopo, referência, elegibilidade e invariantes
  A->>U: persistir snapshot/resultado, efeitos, ledger e outbox aplicáveis
  A->>U: commit
  U-->>A: commit confirmado
  A-->>H: resultado durável
  H-->>C: resposta
```

Replay de identidade e conflito não criam novo efeito. Uma falha ou commit de resultado incerto não autoriza inventar resposta final. A estratégia e ordem de locks/reservas estão descritas em [CONCURRENCY-IDEMPOTENCY.md](docs/CONCURRENCY-IDEMPOTENCY.md) e aguardam revisão/integração ARC-004. Um comando válido para wallet ausente/incompatível registra rejeição auditável, não cria wallet nem revela saldo (BR-07).

### SQS, abertura e referência pendente

```mermaid
sequenceDiagram
  participant Q as SQS
  participant M as Consumer
  participant A as Aplicação financeira
  participant U as UoW / PostgreSQL
  Q->>M: mensagem e envelope
  M->>M: validar transporte
  M->>A: ProcessWagerTransaction + contexto de transporte
  A->>U: iniciar única UoW SQL
  A->>U: registrar inbox e carregar estado persistido
  U-->>A: estado persistido
  A->>A: domain/application avaliam regras e classificam resultado
  A->>U: persistir inbox, resultado e registros financeiros/outbox aplicáveis
  A->>U: commit
  U-->>A: commit confirmado
  A-->>M: resultado durável / classificação
  M->>Q: ack conforme classificação
```

Inbox e efeitos aplicáveis compartilham a única UoW coordenada pela aplicação; o consumidor não inicia transação nem faz commit próprio. Identidade de transporte não substitui idempotência de negócio. Rejeição terminal não move saldo; falha transitória não recebe ack prematuro. Pela proposta ARC-005, `PENDING_REFERENCE` só recebe ack depois de job/snapshot/evento duráveis no mesmo commit; classificação completa de ack/retry/DLQ consta em [MESSAGING-RECOVERY.md](docs/MESSAGING-RECOVERY.md). Isso é desenho, sem execução de broker.

### Abertura de wallet

```mermaid
sequenceDiagram
  participant C as Cliente HTTP
  participant H as Adapter HTTP
  participant A as OpenWallet
  participant D as Domain
  participant U as UoW / PostgreSQL
  C->>H: comando de abertura
  H->>A: comando validado
  A->>U: iniciar UoW e carregar estado necessário
  U-->>A: estado persistido
  A->>D: avaliar abertura e saldo inicial
  D-->>A: wallet e resultado de abertura
  alt saldo inicial positivo
    A->>U: persistir wallet v1, OPENING, ledger e eventos aplicáveis
  else saldo inicial zero
    A->>U: persistir wallet v1 sem OPENING, ledger ou evento correspondente
  end
  A->>U: commit
  U-->>A: commit confirmado
  A-->>H: resultado durável
  H-->>C: resposta
```

Wallet e todos os registros aplicáveis são atômicos. Saldo inicial zero não cria `OPENING`, ledger ou evento correspondente; a versão inicial é 1 (BR-09).

### Reprocessamento de referência

```mermaid
sequenceDiagram
  participant W as reference-worker
  participant A as Aplicação financeira
  participant U as UoW / PostgreSQL
  W->>U: selecionar referências pendentes duráveis elegíveis
  U-->>W: transações existentes elegíveis
  loop para cada transação selecionada
    W->>A: ReprocessPendingReference (identidade existente)
    A->>U: iniciar única UoW SQL e carregar transação/estado necessário
    U-->>A: estado persistido
    A->>A: revalidar regra e concorrência
    A->>U: persistir resultado e registros aplicáveis da mesma transação
    A->>U: commit
    U-->>A: commit confirmado
    A-->>W: resultado durável / classificação
  end
```

O worker continua a transação existente; não cria uma nova transação financeira por retry. Job persistente, TTL, claim e backoff estão propostos na ARC-005 em [MESSAGING-RECOVERY.md](docs/MESSAGING-RECOVERY.md), sem execução operacional.

### Outbox e reconciliação

```mermaid
sequenceDiagram
  participant F as Aplicação financeira
  participant DB as PostgreSQL / outbox
  participant P as Outbox publisher
  participant E as IntegrationEventPublisher / adapter outbound
  participant D as wager-events.fifo (proposta ARC-005)
  F->>DB: gravar estado financeiro + evento pendente na mesma UoW
  F->>DB: commit
  P->>DB: ler/coordenar registro durável
  DB-->>P: registro de evento e metadados de entrega
  P->>E: publicar contrato serializável
  E->>D: entregar após commit
  D-->>E: confirmação
  E-->>P: confirmação de publicação
  P->>DB: marcar entrega
  Note over P,DB: Crash após publicar e antes de marcar pode redeliver
```

Publisher invoca a orquestração de entrega, que coordena a leitura do registro durável e usa `IntegrationEventPublisher`; não publica por atalho antes da leitura/coordenação. Não chama mutações de wallet. O destino `wager-events.fifo` é logicamente distinto da fila de comandos e está proposto em Q-08/ARC-005. Crash após publish e antes da marcação pode redeliver; `eventId` estável permite deduplicação do consumidor, sem promessa de exactly-once. Claim, destino, ordering e retry estão especificados como desenho ARC-005, sem execução de broker. Não publicar externamente dentro da transação financeira.

### Reconciliação de wallet

```mermaid
sequenceDiagram
  participant C as Cliente HTTP
  participant H as Adapter HTTP
  participant A as ReconcileWallet
  participant R as Read ports / PostgreSQL
  participant O as Observabilidade
  C->>H: solicitação de reconciliação
  H->>A: consulta validada
  A->>R: ler saldo e ledger de modo consistente
  R-->>A: saldo e ledger
  A->>A: calcular e representar diferença explicitamente
  opt diferença divergente
    A->>O: registrar log e métrica
  end
  A-->>H: reconciliação e diferença
  H-->>C: resposta
  Note over A,R: fluxo somente de leitura; não muta dados
```

Reconciliação lê saldo e ledger de modo consistente, retorna a diferença explicitamente, registra log/métrica quando divergente e não muta dados. Isolamento de leitura e cursor seguem Q-09/ARC-003; o isolamento das escritas está em ARC-004.

## Topologia e execução

Um codebase e preferencialmente uma imagem da aplicação podem executar quatro roles explícitas e replicáveis:

```mermaid
flowchart LR
  subgraph Codebase[Mesmo codebase / imagem]
    API[api: HTTP + health]
    CON[sqs-consumer]
    REF[reference-worker]
    PUB[outbox-publisher]
  end
  API --> PG[(PostgreSQL único)]
  CON --> PG
  REF --> PG
  PUB --> PG
  CON --> CQ[Fila de comandos / SQS]
  PUB --> ED["wager-events.fifo (proposta ARC-005)"]
```

| Role | Trabalho |
|---|---|
| `api` | HTTP financeiro e health. |
| `sqs-consumer` | Entrada de mensagens SQS e inbox. |
| `reference-worker` | Continuação de transações pendentes via caso de uso financeiro. |
| `outbox-publisher` | Entrega de outbox persistida. |

API usa aplicação Nest HTTP; workers usam Nest application context. Entry point/argumento de role validado inicia somente seus loops. Cada role pode ter várias instâncias e não requer singleton. Uma instância PostgreSQL e um emulador SQS local no Compose são alvos futuros; escolha do emulador e versões ficam em Q-11. Migrations são tarefa exclusiva de setup, não executada automaticamente por cada réplica. Graceful shutdown para entrada/trabalho novo, concluir ou devolver trabalho em andamento e fechar recursos; SIGTERM do consumidor deve seguir MSG-03.

Não fixar timeouts, réplicas padrão, pool/concurrency ou portas. Evidência futura de concorrência exige pelo menos três processos/instâncias reais concorrendo pelo mesmo tipo de operação e pela mesma wallet; quatro roles diferentes não contam como tal. Topologia escalável localmente precisa considerar limites WSL2/Docker. Compatibilidade, throughput e recursos não foram medidos nesta missão.

## Estrutura proposta

Estrutura conceitual; nenhum diretório ou código será criado nesta entrega.

```text
src/
  bootstrap/                 # composition roots / roles
  financial/
    domain/                  # money, wallet, wagering, ledger
    application/             # use-cases, ports, integration events
    adapters/in/http/        # financial HTTP adapter
  messaging/
    application/             # delivery orchestration and ports
    adapters/                # command transport adapters; event destination remains open
  platform/
    persistence/             # ORM mapping, UoW and persistence adapters
    config/
    observability/
    health/
tests/
  unit/
  integration/
  concurrency/
  contract/
migrations/
docs/
  adr/
ARCHITECTURE.md
```

O entrypoint de referência em bootstrap invoca application financeira. Ports inbox/outbox pertencem aos consumidores; adapters persistentes compartilham o contexto transacional. Roles não duplicam tabelas nem repositories. Nomes internos, entrypoints exatos e tooling de teste ficam para missões futuras.

## Segurança, operação e observabilidade

SCP-02 permanece: autenticação não será implementada neste timebox. Para o futuro, documenta-se IdP externo via OIDC/JWT e binding confiável entre identidade autenticada e `providerId`, com `ProviderIdentityPort` como ponto explícito de extensão. `providerId` informado na requisição não prova identidade. Nesta entrega-alvo sem auth, validar estrutura e consistência do provider, usar lookup escopado e não expor saldo incompatível conforme BR-04/07; canal SQS é confiável apenas sob a premissa do desafio. Health permanece aberto. O serviço sem auth é para ambiente local/teste e não está pronto para exposição pública. Não se adicionam registro de providers, credenciais, tabela de usuários ou IdP.

Logs estruturados e métricas seguem OBS-01/02: incluir IDs de correlação aplicáveis, não payload financeiro integral nem segredos; métricas não usam labels de cardinalidade ilimitada como walletId/transactionId. Diagnóstico e health devem refletir estado real. Bibliotecas, formato de métricas/health e detalhes operacionais ficam em ARC-006/007. Não declarar disponibilidade não demonstrada.

## Verificação e observabilidade — ARC-007

A estratégia documental futura de camadas, integração, cenários operacionais, oráculos financeiros, contratos, health, evidência e sinais conceituais está em [VERIFICATION-OBSERVABILITY.md](docs/VERIFICATION-OBSERVABILITY.md) e [ADR 0007](docs/adr/0007-verification-and-observability.md). Ela preserva as fronteiras acima; não comprova implementação ou execução, não fixa tooling/ORM/emulador/exportador e mantém Q-11/Q-13 abertas.

## Trade-offs, limitações e riscos

- PostgreSQL comum simplifica a atomicidade entre wallet, transação, ledger, inbox/outbox aplicáveis; cria acoplamento operacional ao banco e schema compartilhado. Fronteiras SQL podem cruzar módulos lógicos quando uma invariante exigir.
- O monólito permite modularidade e uma UoW sem coordenação distribuída; exige disciplina de dependências e versões de schema compartilhadas.
- Hot wallet pode gerar contenção inerente. Replicar processos não garante throughput nem ausência de gargalos.
- Outbox/inbox com entrega at-least-once pode redeliver; idempotência/dedup precisam de evidência. Não há garantia exactly-once.
- Falha/timeout em torno do commit pode deixar resultado incerto. A aplicação não inventa resultado nesse caso.
- Stack e execução dependem de compatibilidade ainda não verificada no ambiente local/WSL2; MikroORM é preferência, não decisão final. Emulador SQS e versões também não foram escolhidos.
- Sem autenticação implementada neste timebox, a aplicação não é segura para exposição pública.

## Rastreabilidade e decisões futuras

| Decisão/bloco | Rastreabilidade | Próximo trabalho |
|---|---|---|
| A1 estilo, bounded context e atomicidade | DOM-01, FIN-02/03/04, CON-01, MSG-04, DOC-01 | ADR 0001; ARC-002 detalha modelagem. |
| A2 módulos e propriedade | DOM-01, FIN, MSG, EVT | ARC-002–006 detalham contratos, sem módulos Nest mutuamente dependentes. |
| A3 camadas e dependências | DOM-01, STK-01/02 | ARC-002–004 detalham ports, persistência e coordenação. |
| A4 casos de uso e ports | API-01–05, IDE-01/02, TX-01–07, MSG-01–05 | ARC-002–006; nomes/assinaturas finais ainda abertos. |
| A5 fluxos e atomicidade | BR-01–10, MSG-04/05, EVT-01/02 | ARC-003/004 integradas; proposta ARC-005 resolve Q-08/Q-12 em desenho, condicionada à revisão. |
| A6 roles e composição | STK-01/02, MSG-03, TST-02–04 | Q-11 e missão técnica específica futura. |
| A7 estrutura proposta | DOM-01, TST-01–04, DOC-01 | Macro apenas; sem diretórios/código nesta issue. |
| A8 segurança/observabilidade | SCP-02, API-05, OBS-01/02 | ARC-006/007; sem auth implementada. |
| A9 questões/gates | TST-02–05, DOC-01, Q-01–13 | Resolver as abertas nas missões indicadas abaixo. |

As decisões de domínio Q-01/04/05/06/10 foram resolvidas em REQ-002; nenhuma questão é fechada por ARC-001. ARC-004 integrada define Q-02/03/07 no desenho. ARC-005 propõe Q-08/Q-12 em desenho, condicionadas à revisão; Q-11 exige compatibilidade real, e Q-13 depende de confirmação do proprietário sobre regras externas/prazo. Q-09 está aprovada e integrada no nível de desenho ARC-003 conforme P9. ARC-002 trata modelagem; ARC-003 persistência/constraints e Q-09; ARC-004 coordenação Q-02/03/07 em conjunto com ARC-003 para unicidade/locks; ARC-005 Q-08/12; ARC-006 envelopes HTTP/SQS/eventos e extensão de auth; ARC-007 testes/observabilidade; PLN-001 backlog/dependências. Não declarar implementação ou verificação operacional nesta missão.

Q-11 requer evidência de compatibilidade real antes de cristalizar versões, ORM, emulador e estratégia de execução. Uma missão específica deve autorizar validação técnica mínima de Bun/Nest, ORM permitido, migrations/transações, emulador SQS e multiprocessos em WSL2 antes de implementação de produção. Não escolher versões nem executar spike aqui. MikroORM continua preferencial, não decisão final. Preservar riscos: hot wallet, at-least-once, commit incerto, duplicata de outbox, recursos locais, compatibilidade e ausência de auth.

**Gate:** revisar a arquitetura macro antes dos detalhes; aprovar planejamento macro antes de código de aplicação. Validação técnica de compatibilidade exige escopo específico. Esta proposta não altera baseline, BR ou matriz.

## Verificação documental

Os diagramas acima separam dependências de código dos fluxos de execução e descrevem uma UoW sem fixar mecanismo de lock ou assinatura. Links são relativos à raiz do repositório. A sintaxe e coerência foram revisadas textualmente; renderização Mermaid não foi verificada com ferramenta, conforme limite da Issue (sem instalar dependências/renderizadores).

## Contratos de comunicação — ARC-006

[COMMUNICATION-CONTRACTS.md](docs/COMMUNICATION-CONTRACTS.md) e [ADR 0006](docs/adr/0006-http-and-event-contracts.md) especificam as nove rotas HTTP, parsing estrito e limites wire, cursor do ledger, snapshots/replay, envelope SQS e quatro eventos de integração v1. Os contratos separam wire de domínio e persistência; não adicionam rotas nem alteram BR-01–10, C1–C10 ou M1–M10. A entrega é documental: não cria DTO/controller, schema executável, migration, autenticação ou evidência de compatibilidade. Q-11/Q-13 permanecem abertas; implementação e verificação operacional não são declaradas.

Rastreabilidade ARC-006 para os blocos A4/A8/A9: wire contracts em [COMMUNICATION-CONTRACTS.md](docs/COMMUNICATION-CONTRACTS.md); alternativa/trade-offs em [ADR 0006](docs/adr/0006-http-and-event-contracts.md). ARC-005 está integrada e define Q-08/Q-12 no nível de desenho; Q-11 exige compatibilidade real, Q-13 aguarda confirmação do proprietário. ARC-006 não declara implementação ou verificação operacional.

## Decisões de stack e escopo — TECH-001 e PLN-001 (Q-11/Q-13)

Os registros anteriores descrevem suas respectivas revisões históricas. A decisão vigente do proprietário consta na [Issue #30, aceite e autorização](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/30#issuecomment-7244148348), após [revisão técnica](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/30#issuecomment-7244087111) do [ensaio de compatibilidade](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/30#issuecomment-7244055494). Q-11 está resolvida para seleção da stack; Q-13 está resolvida por declaração do proprietário na [Issue #29](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7243783960). As decisões BR/P/C/M/H/V continuam aplicáveis. O [parecer pós-integração da DEL-001](https://github.com/n1imp/jungle-gaming-backend-challenge/pull/46#issuecomment-7352321262) registra o aceite funcional posterior.

- Q-11: Bun 1.4.5, NestJS 11.1.6, TypeScript 5.9.3, MikroORM 6.6.2, Knex 3.1.0, pg 8.16.3, PostgreSQL 16.14, LocalStack 4.8.1 e AWS SDK SQS 3.922.0. Fixar versões e lockfile nas entregas pertinentes; imagens pelos digests do [compose do ensaio](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/30#issuecomment-7244030951): `postgres@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777`, `localstack/localstack@sha256:8c9756bddc44625cd6e890f5e4bcc29b045eebe108b268482b848f4f832ec153`. TypeORM/MiniStack não executados. Money em centavos bigint, conversão exata string/NUMERIC sem typmod, checks de faixa e integralidade; lock parametrizado FOR NO KEY UPDATE pelo Knex no mesmo contexto transacional READ COMMITTED e releitura explícita findOneOrFail(..., { refresh: true }) após o lock. O caminho em.refresh falhou no ensaio e não deve ser usado como garantia. Preservar REPEATABLE READ READ ONLY para reconciliação e validar adapters/schema finais em integração real. Configuração trust do ensaio é descartável, não configuração de produção.
- TECH-D01: expiração natural da visibilidade após extensão na fila de origem não confirmada; liberação explícita na origem, redrive nativo e expiração natural na fila de eventos observados. Gate obrigatório IMP-006 e VAL-001: comprovar redelivery natural na origem após extensão, crash/timeout/SIGTERM e retry/DLQ; registrar falha e avaliar correção ou fallback autorizado se necessário. Sem garantia de latência, retenção ou paridade AWS, sem enfraquecer M1–M10/MSG/TST/ELIM/§13.
- Q-13: sem restrições externas de uso de IA segundo o proprietário; 48h restantes na declaração de 28/11/2026, sem horário exato de entrega informado. Alocação aprovada: 2h TECH-001, 18h IMP-001–004, 12h IMP-005–007, 10h VAL-001, 6h reserva. É orçamento de planejamento, não previsão nem reinício do prazo. GOV-002, TLOP, autorização por missão e integração expressa permanecem.

O registro TECH-D01 acima descreve o ensaio de seleção. Na validação posterior,
o agregado de mensageria confirmou redelivery natural após extensão na fila de
origem, e o runtime final confirmou redelivery após interrupção do consumidor e
reinício sobre o mesmo estado. O escopo observado é a topologia LocalStack
fixada para o desafio. [Agregado revisto](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7319999621) · [Runtime final revisto](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7347558700)

TECH-A01–A08 aceitos no escopo de compatibilidade; 13 fontes e lockfile verificados independentemente por checksum, execução local reportada pelo executor. Matriz do produto permanece inalterada (74 IDs, 82 linhas NOT_IMPLEMENTED incluindo oito rubricas); produção NOT_RUN. PLN-001 aprovado; IMP-001 depende de autorização específica. Nenhuma alteração de configuração ou AI_ENV.
