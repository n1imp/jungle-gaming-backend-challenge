# Modelo de domínio financeiro — ARC-002

> Especificação conceitual proposta pela Issue [#11 (ARC-002)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/11). Descreve responsabilidades e contratos antes da implementação; não afirma que classes, persistência ou integrações existam. Os requisitos literais e interpretações estão separados na [baseline](REQUIREMENTS.md) e nas [regras de domínio BR-01–10](DOMAIN-RULES.md). A representação monetária proposta está na [ADR 0002](adr/0002-exact-money-with-bigint.md).

## Fronteiras e identidade

`financial` é o bounded context financeiro da [ADR 0001](adr/0001-modular-monolith-hexagonal-architecture.md). `Wallet` é aggregate root para saldo e versão. `WagerTransaction` é aggregate root independente para identidade e ciclo de vida. `WalletLedgerEntry` é uma entidade imutável de histórico, referenciada por IDs; não é uma coleção carregada para mutação dentro de `Wallet`. A aplicação coordena uma única UoW para todos os efeitos financeiros e registros inbox/outbox aplicáveis.

`Money` e `TransactionOrigin` são value objects imutáveis. Entidades têm identidade por ID; Money tem igualdade por valor inteiro com sinal e currency: `-25.00 BRL` é diferente de `+25.00 BRL`. Comparações binárias exigem currency igual e falham com erro de domínio em caso contrário; `negate` é unária. Não existem entidade `Round`, `Game`, `Player` ou `Provider` nesta entrega: IDs são referências, sem lifecycle adicional. `playerId` e `walletId` solicitados são preservados mesmo quando não existe wallet correspondente; isso não fabrica uma wallet nem divulga saldo.

O domínio não depende de Nest, ORM, SDK, repositórios concretos, I/O, HTTP, mensageria, relógio global ou publicação. Aplicação fornece IDs, instantes e fatos persistidos explicitamente. DTO de entrada, objetos de domínio e snapshots persistidos são tipos distintos. Nenhum getter entrega coleção ou estado mutável interno; datas mutáveis devem ser copiadas ao entrar/sair ou representadas por instante imutável. Não usar setters genéricos, base entity genérica ou wrappers genéricos para todo ID.

```mermaid
classDiagram
  class Money {
    -bigint minorUnits
    -string currency
    +from(MoneyProps) Money
    +zero(currency) Money
    +add(Money) Money
    +subtract(Money) Money
    +negate() Money
    +toJSON() MoneyProps
  }
  class Wallet {
    -Money balance
    -number version
    +open(WalletOpeningProps) WalletOpening
    +rehydrate(WalletSnapshot) Wallet
    +debit(Money, Instant) WalletEffect
    +credit(Money, Instant) WalletEffect
  }
  class WagerTransaction {
    -TransactionStatus status
    -string failureCode
    +create(ExternalTransactionProps) WagerTransaction
    +createOpening(OpeningTransactionProps) WagerTransaction
    +rehydrate(WagerTransactionSnapshot) WagerTransaction
  }
  class WalletLedgerEntry {
    -string id
    -string walletId
    -string transactionId
    -LedgerDirection direction
    -Money amount
    -Money balanceBefore
    -Money balanceAfter
    +create(LedgerEntryProps) WalletLedgerEntry
    +rehydrate(LedgerEntrySnapshot) WalletLedgerEntry
    +isBalanced() boolean
  }
  class TransactionOrigin {
    <<value object>>
    +ExternalOrigin
    +InternalOpeningOrigin
  }
  class ReferencePolicy {
    +evaluate(TransactionFacts) ReferenceDecision
  }
  class ReversalPolicy {
    +evaluate(ReversalFacts) ReversalDecision
  }
  Wallet : balance Money
  Wallet : id, playerId, currency, version
  WagerTransaction : walletId requested, kind, money, status
  WagerTransaction : origin TransactionOrigin
  Wallet "1" --> "0..*" WalletLedgerEntry : logical relation by walletId
  WagerTransaction "1" --> "0..1" WalletLedgerEntry : at most one movement by transactionId
  WagerTransaction "0..*" --> "0..1" WagerTransaction : optional reference by ID
  WagerTransaction "0..*" --> "0..1" Wallet : requested walletId; real wallet when valid
  ReferencePolicy ..> WagerTransaction : reads facts
  ReversalPolicy ..> WalletLedgerEntry : reads original movement
```

Relações no diagrama são lógicas por ID, não declarações de FK. Uma wallet pode corresponder logicamente a zero ou muitas transações; cada transação preserva `walletId` solicitado, e sua relação com wallet real é opcional (zero ou uma). Uma entrada tem exatamente uma wallet e uma transação referenciadas; uma transação pode ter zero ou uma entrada de movimento. Uma transação rejeitada ou pendente pode não corresponder a wallet real. Uma referência aponta para no máximo uma transação; não implica coleção carregada, cascade ou mutação da referenciada. `amount`, `balanceBefore` e `balanceAfter` são três valores Money da entrada, sem relação de identidade exclusiva. FKs, unicidades e garantias físicas são ARC-003.

## Invariantes por responsável

| Invariante | Responsável conceitual | Limite desta decisão |
|---|---|---|
| Gramática decimal, escala fixa, currency igual e aritmética exata | `Money` | ISO-4217 validado sem selecionar fonte/lista ou biblioteca; BRL-only fica na fronteira operacional; sem FX. |
| Saldo não negativo, moeda, versão e efeito único por mutação | `Wallet` | Um objeto isolado não garante concorrência global nem unicidade player+currency; UoW/constraints em ARC-003/004. |
| Identidade, origem, status e transições válidas | `WagerTransaction` | Idempotência persistente, resolução externa e replay em Q-02/Q-03/ARC-004. |
| Equação before/after, moeda e magnitude positiva do lançamento | `WalletLedgerEntry` | Imutabilidade física e unicidade em banco em ARC-003; leitura consistente e sequência em Q-09. |
| Elegibilidade de referência e reversão sobre fatos carregados | Políticas puras | Não garantem exclusão concorrente; aplicação verifica e grava sob proteção definida em ARC-004. |
| Atomicidade entre aggregates, ledger, inbox e outbox aplicáveis | Caso de uso / UoW | Contrato e mecanismo físico ainda não escolhidos. |
| Persistência imutável, escopo de identity, lock, retry e claim | Constraints/adapters da aplicação | Questões Q-02/03/07/08/09/11/12 continuam abertas. |

## Money e contratos monetários

Representação proposta: `bigint` nativo em centavos (escala 2), magnitude individual máxima `99999999999999999999n`, correspondente a `999999999999999999.99`. A classe não expõe nem serializa o `bigint`. `MoneyProps` usa `amount` decimal string e currency maiúscula ISO-4217. Parsing aceita somente a gramática integral de BR-01, sem normalização ou conversão por `Number`/`parseFloat`. A regra de escala 2 do desafio não é inferida da moeda. Entrada pública `Money.from` é não negativa; operações internas podem produzir valor assinado dentro da magnitude; zero sempre é canônico (`0.00`). Overflow individual falha explicitamente, sem rounding ou saturação. A ADR 0002 explica alternativas, limites e conversão.

Operações produzem instâncias novas. Operações binárias `add`, `subtract`, `isLessThan` e `equals` exigem currency igual; comparar currencies diferentes lança erro de domínio, não retorna `false`. `negate` é unária. Igualdade compara centavos inteiros com sinal e currency; assim `-25.00 BRL != +25.00 BRL`. `toString` produz decimal fixo com duas casas e sinal quando negativo; `toJSON` produz apenas `{ amount, currency }`. Nenhum DTO, JSON, evento ou ORM recebe `bigint` cru. Reconciliação acumula centavos em `bigint` assinado sem limite por Money individual, sem converter cada parcial em `Money` limitado.

```ts
type MoneyProps = Readonly<{ amount: string; currency: string }>;

class Money {
  private constructor(
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money;
  static zero(currency: string): Money;
  // Uso interno: representação persistida assinada, canônica e dentro do limite.
  static rehydrate(props: MoneyProps): Money;

  add(other: Money): Money;
  subtract(other: Money): Money;
  negate(): Money;
  isZero(): boolean;
  isPositive(): boolean;
  isNegative(): boolean;
  isLessThan(other: Money): boolean;
  equals(other: Money): boolean;
  toJSON(): MoneyProps;
  toString(): string;
}

// Exemplos conceituais; centavos são inteiros exatos.
Money.from({ amount: "0.01", currency: "BRL" })
  .add(Money.from({ amount: "0.02", currency: "BRL" })) // 0.03
Money.from({ amount: "0.99", currency: "BRL" })
  .add(Money.from({ amount: "0.01", currency: "BRL" })) // 1.00
```

`Money.from` rejeita `"1"`, `"1.0"`, `"01.00"`, `"+1.00"`, `"-0.00"`, `"-1.00"`, `"1.001"`, `"1e2"`, espaços, newline final, número JSON, NaN e Infinity. Aceita `"0.00"`, `"0.01"`, `"25.00"` e o máximo especificado. Para negativos internos, `rehydrate` reconhece apenas uma representação assinada canônica, rejeita `-0.00` e mantém o mesmo limite de magnitude.

| Vetor exato em centavos | Resultado |
|---|---|
| `0.01 + 0.02` | `0.03` (1 + 2 = 3) |
| `0.99 + 0.01` | `1.00` (99 + 1 = 100) |
| `0.00 - 0.01` em operação interna assinada | `-0.01` (-1 centavo) |
| `-0.01 + 0.01` | `0.00`, sem `-0.00` |
| `999999999999999999.99 + 0.01` como `Money` individual | Overflow; falha, não arredonda nem satura |
| Reconciliação `999999999999999999.99 + 0.01` no acumulador amplo | `1000000000000000000.00`, exato; não convertido em Money intermediário |

Moeda `BRL` contra `USD` falha antes da comparação/aritmética; não retorna igualdade falsa nem faz FX.

## Wallet: agregado de saldo

Propriedades conceituais: `id`, `playerId`, `currency`, `balance`, `version`, `createdAt`, `updatedAt`. Identidade, player e moeda não mudam. Estado de saldo e versão são privados; snapshots retornados são readonly e copiados. Factory `open` cria versão 1 e saldo inicial zero ou positivo. Abertura positiva retorna evidência de efeito `CREDIT`, before `0.00`, after igual ao inicial e versão 1; não chama `credit` incremental e não produz versão 2. Abertura zero não tem efeito monetário.

`debit` e `credit` recebem valor positivo, moeda compatível e instante explícito. Validam todas as condições antes de mutar. Débito insuficiente e crédito acima do limite falham sem mudar balance, version ou updatedAt. Sucesso retorna efeito imutável com walletId, direção, magnitude, before, after e walletVersion; saldo muda e versão incrementa uma vez. Sem movimento não existe mudança financeira, versão ou entrada de ledger. A aplicação usa um efeito confirmado para criar exatamente um lançamento e o evento de integração aplicável; o domínio não consulta ledger/repository nem publica. Se a persistência falhar, a entidade mutada não é reaproveitada em retry: descarte o estado não confirmado e reidrate o snapshot durável.

```ts
type WalletEffect = Readonly<{
  walletId: string;
  direction: "DEBIT" | "CREDIT";
  amount: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion: number;
  occurredAt: Instant;
}>;

type WalletOpening = Readonly<{
  wallet: Wallet;
  initialEffect?: WalletEffect;
}>;

class Wallet {
  private constructor(/* readonly identity, private balance/version/timestamps */);
  static open(props: WalletOpeningProps): WalletOpening;
  static rehydrate(snapshot: WalletSnapshot): Wallet;
  get balance(): Money;
  get version(): number;
  debit(amount: Money, occurredAt: Instant): WalletEffect;
  credit(amount: Money, occurredAt: Instant): WalletEffect;
  toSnapshot(): WalletSnapshot;
}
```

Factory e métodos de mutação são transacionais no objeto: primeiro validam valor positivo, moeda, saldo/limite, overflow e instante, depois atualizam estado encapsulado. Códigos de negócio para BET insuficiente, débito de reversão insuficiente e crédito que excede limite são distintos (BR-07). A atribuição de `kind` e `failureCode` ao resultado pertence ao caso de uso. Unicidade player+currency e proteção concorrente por `walletId` não são prometidas por esta classe isoladamente.

## WagerTransaction: identidade e ciclo de vida

Propriedades conceituais: `id` interno estável, `walletId` e `playerId` solicitados, `kind`, `money`, `createdAt`, `origin`, `status`, `referenceTransactionId` opcional, `failureCode` opcional e `processedAt` opcional. `id`, wallet/player solicitados, kind, money, origem e criação são imutáveis. Estado transita apenas por métodos nomeados. Payload inválido é barrado antes da factory; não se cria `REJECTED` para violação de contrato.

Origem é união discriminada sem campos fictícios:

```ts
type TransactionOrigin =
  | Readonly<{
      type: "EXTERNAL";
      providerId: string;
      externalTransactionId: string;
      roundId: string;
      gameId: string;
      referenceExternalTransactionId?: string;
      idempotencyKey: string;
      payloadHash: string;
    }>
  | Readonly<{
      type: "INTERNAL_OPENING";
      walletId: string;
    }>;
```

Campos idempotentes pertencem somente a comandos externos e devem ser preservados em snapshot auditável ou associação persistente. Escopo de key, formato/hash, reserva, armazenamento exato e replay ficam em Q-02/Q-03/ARC-004; key/hash não substituem identidade externa nem são calculados pelo domínio. A origem `INTERNAL_OPENING` usa namespace inequívoco e estável por wallet; não inventa provider, round ou game, nem usa prefixo simulável. `create` externo não permite `OPENING`; factory interna separada cria abertura positiva. Ambas nascem `PENDING`; abertura positiva termina `PROCESSED` na mesma UoW que cria Wallet v1 e lançamento.

Factories também garantem coerência: `EXTERNAL` exige kind público e campos externos requeridos; `INTERNAL_OPENING` só combina com kind `OPENING` e identidade interna da wallet. Transação externa não pode carregar origem interna, e `OPENING` não pode passar pela factory pública.

```ts
type TransactionStatus =
  | "PENDING"
  | "PENDING_REFERENCE"
  | "PROCESSED"
  | "REJECTED"
  | "FAILED";

class WagerTransaction {
  private constructor(/* campos e status privados */);
  static create(props: ExternalTransactionProps): WagerTransaction;
  static createOpening(props: OpeningTransactionProps): WagerTransaction;
  static rehydrate(snapshot: WagerTransactionSnapshot): WagerTransaction;

  get status(): TransactionStatus;
  get failureCode(): string | undefined;
  get processedAt(): Instant | undefined;
  isTerminal(): boolean;
  requiresReference(): boolean;
  canProduceWalletMovement(): boolean; // potencial pelo kind, não prova efeito
  markPendingReference(): TransitionFact;
  markProcessed(referenceId: string | undefined, at: Instant): TransitionFact;
  reject(code: BusinessFailureCode, at: Instant): TransitionFact;
  fail(code: PermanentFailureCode, at: Instant): TransitionFact;
  toSnapshot(): WagerTransactionSnapshot;
}
```

`canProduceWalletMovement` não substitui `WalletEffect`: LOSS pode ser PROCESSED sem movimento; replays não criam efeito. `markProcessed` exige ID resolvido para REFUND/ROLLBACK e também para WIN/LOSS quando uma referência opcional foi fornecida; não aceita ID se a referência foi omitida ou é proibida. A factory/contrato externo valida valor e presença ou ausência de referência permitidos pelo kind antes do aceite. Origem preserva `payloadHash` já fornecido; a aplicação pode comparar hashes fornecidos, mas o domínio não calcula hash. `REJECTED` aceita somente código de negócio; `FAILED` só é permitido após a aplicação comprovar falha permanente, ausência de efeito financeiro confirmado e possibilidade de registrar duravelmente o estado terminal. Erro transitório, timeout ou commit desconhecido jamais viram terminal `FAILED`. Falha em transição inválida lança erro de programação (`InvalidTransactionStateError`). Transição válida devolve fato imutável, não publica evento.

## Estados e transições

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> PENDING_REFERENCE : referência ausente ou elegível pendente
  PENDING --> PROCESSED : processada
  PENDING --> REJECTED : violação de negócio
  PENDING --> FAILED : falha permanente confirmada
  PENDING_REFERENCE --> PROCESSED : referência elegível resolvida
  PENDING_REFERENCE --> REJECTED : inválida ou expirada
  PENDING_REFERENCE --> FAILED : falha permanente confirmada
  PROCESSED --> [*]
  REJECTED --> [*]
  FAILED --> [*]
```

| Estado atual | Próximo estado | Regra |
|---|---|---|
| `PENDING` | `PENDING_REFERENCE` | Primeira entrada em pendência; sem saldo, ledger ou version. |
| `PENDING` | `PROCESSED` | Resultado válido; inclui LOSS sem movimento. |
| `PENDING` | `REJECTED` | Violação de domínio conhecida, sem movimento. |
| `PENDING` | `FAILED` | Falha permanente confirmada; registro final possível. |
| `PENDING_REFERENCE` | `PROCESSED` | Resolver e revalidar tudo, inclusive prazo, reversão e saldo, antes de aplicar uma vez. |
| `PENDING_REFERENCE` | `REJECTED` | Referência incompatível/terminal ou expirada; código apropriado. |
| `PENDING_REFERENCE` | `FAILED` | Somente falha permanente confirmada. |
| `PROCESSED`, `REJECTED`, `FAILED` | nenhuma | Terminais; tentativa de transição é erro de programação. |

`processedAt` existe apenas em sucesso; estados `PENDING`/`PENDING_REFERENCE` não o têm. `PROCESSED` não tem failureCode. `reject` e `fail` guardam código estável. `markPendingReference` não pode ser chamado para retry já pendente: retry altera apenas metadados operacionais externos a esta transição e não emite outro evento. Rehydrate restaura exatamente snapshot estruturalmente válido sem chamar factories de criação, validar elegibilidade histórica, consultar relógio, repetir transição, saldo, efeitos ou eventos. Dado corrompido é erro de integridade tratado fora da regra histórica; histórico não é corrigido silenciosamente. Não se escolhe precedência entre violações simultâneas.

## Valores, movimentos e reversões

| Kind | Valor e referência | Efeito em saldo | Casos sem movimento |
|---|---|---|---|
| `OPENING` | Positivo, interno, sem referência; saldo inicial pode ser zero | Crédito inicial, se positivo, Wallet versão 1 | Abertura zero não cria WagerTransaction, ledger ou eventos de movimento. |
| `BET` | Positivo, sem referência | Débito; saldo insuficiente rejeita | Rejeitada não movimenta. |
| `WIN` | Positivo; referência BET opcional | Crédito | Rejeitada não movimenta. |
| `LOSS` | Zero ou positivo; BET opcional | Nenhum | Sempre sem saldo/ledger, mesmo PROCESSED. |
| `REFUND` | Positivo, BET obrigatória, valor integral idêntico | Crédito da BET | Rejeitada não movimenta. |
| `ROLLBACK` | Positivo, BET/WIN/REFUND obrigatória, valor integral idêntico | Inverte direção do lançamento original | Rejeitada não movimenta; direção vem do ledger original, não do kind. |

Zero em BET/WIN/REFUND/ROLLBACK é erro de contrato; OPENING zero é apenas abertura sem crédito; LOSS zero é auditável. Nenhum estado de Round/Game, WIN único ou igualdade de `gameId` é introduzido. Quando uma referência é obrigatória e ausente do payload, erro de contrato pré-aceite. Resolver referência externa somente por `providerId + referenceExternalTransactionId`, nunca por ID interno ou busca cross-provider. Rejeitar self-reference, tipo de alvo proibido e incompatibilidade de provider/player/wallet/currency/round; `gameId` não adiciona restrição. Grafo: BET não referencia; WIN/REFUND/LOSS podem referenciar BET conforme tabela; ROLLBACK referencia BET/WIN/REFUND. Referência inexistente, ou não terminal mas estruturalmente elegível, torna a transação `PENDING_REFERENCE`. Alvo incompatível ou `REJECTED`/`FAILED` é rejeitado. Expirado ausente usa `REFERENCE_NOT_FOUND`; existente ainda não PROCESSED usa `REFERENCE_NOT_PROCESSED_TIMEOUT`. TTL, relógio, schedule/backoff e coordenação ficam em Q-08/Q-12.

`ReferencePolicy` recebe transação, candidato encontrado, fatos/snapshots históricos e fato de expiração calculado pela aplicação para a política de prazo; retorna decisão discriminada `eligible`, `pending` ou `rejected` com referência/código quando pertinente. A aplicação carrega fatos pela port escopada e avalia sob proteção concorrente. Referência elegível em estado PROCESSED apenas permite processamento após revalidar os fatos dentro da política de prazo. Ausente expirada e existente não processada expirada seguem a distinção definida em BR-04. Política pura não lê DB, consulta relógio, calcula TTL ou backoff e não garante exclusão global. Precedência de violações simultâneas fica para ARC-004/006.

`ReversalPolicy` recebe uma candidata (comando novo ou a mesma transação `PENDING_REFERENCE` em reprocessamento, sem reservar nova identidade), referência `PROCESSED`, fatos de reversões `PROCESSED` aplicáveis e o lançamento original quando há movimento. Verifica igualdade integral e escopo, além destes predicados de BR-05: REFUND está ativo se PROCESSED e sem ROLLBACK PROCESSED sobre ele; REFUND é permitido somente sem REFUND PROCESSED histórico e sem ROLLBACK direto da BET PROCESSED; ROLLBACK direto da BET é permitido somente sem REFUND ativo e sem ROLLBACK direto anterior; ROLLBACK do REFUND pode ocorrer uma vez, e falha por saldo mantém o REFUND ativo; ROLLBACK de WIN pode ocorrer uma vez, independentemente. Rejeição não consome limite. Disputas entre REFUND, ROLLBACK direto e ROLLBACK de REFUND devem corresponder a uma ordem serial legal. A política recebe fatos protegidos pela aplicação e não determina lock ou ordem de queries. Se transação PROCESSED deveria ter movimento e o lançamento estiver ausente/inconsistente, é anomalia de integridade: não inventar efeito nem classificar como insuficiência de saldo. Código operacional definitivo fica para ARC-003/004/005.

| Sequência sobre BET de 25.00; saldo antes da BET = 100.00 | Resultado e saldo |
|---|---|
| BET `DEBIT` 25.00 | saldo 75.00 |
| REFUND da BET, `CREDIT` 25.00 | saldo 100.00; REFUND ativo |
| ROLLBACK direto da BET enquanto REFUND ativo | rejeitado; saldo 100.00 |
| ROLLBACK do REFUND, inverte `CREDIT` para `DEBIT` | saldo 75.00; REFUND deixa de estar ativo |
| ROLLBACK direto da BET, inverte `DEBIT` para `CREDIT` | saldo 100.00 |
| Novo REFUND ou segundo ROLLBACK direto | rejeitado; saldo 100.00 |

Se ROLLBACK direto da BET acontecer primeiro, credita 25.00 para saldo 100.00 e REFUND é rejeitado. ROLLBACK de WIN inverte crédito para débito e pode ser rejeitado por insuficiência, usando código distinto de BET insuficiente. Se ROLLBACK do REFUND não tem saldo, rejeita e mantém REFUND ativo. Em disputa concorrente REFUND versus ROLLBACK direto, somente uma operação pode ser aceita na ordem serial protegida; a política não escolhe locks ou query. Tudo acima é semântica de BR-02/04/05, não uma regra nova.

## Ledger e reconciliação

`WalletLedgerEntry` guarda `id`, `walletId`, `transactionId`, direção `DEBIT | CREDIT`, magnitude positiva, `balanceBefore`, `balanceAfter`, instante e versão da wallet do efeito (para integração lógica; sequência/campos físicos ficam em Q-09/ARC-003). Factory recebe fatos/efeito, confirma currency igual, valor positivo, before/after não negativos e equação exata `before - amount = after` para DEBIT ou `before + amount = after` para CREDIT. Verifica igualdade com o efeito da Wallet. `rehydrate` restaura o lançamento sem reaplicar movimento. Entrada não tem setters/transições e `isBalanced` testa somente aritmética/estrutura.

Um efeito real gera exatamente uma entrada vinculada por IDs. LOSS, rejeição, pendência, FAILED e replay não têm ledger; abertura positiva tem um crédito em versão 1 e abertura zero nenhum. Reversão sempre acrescenta entrada inversa e não altera histórico original. Um lançamento PROCESSED ausente que deveria existir é divergência, não convite a reparar automaticamente.

Reconciliação é caso de uso somente leitura com snapshot consistente (consistência de leitura em Q-09). Acumulador inteiro assinado amplo soma valores pela direção sem limite máximo de `Money` intermediário; calcula saldo reconstruído e diferença sem truncar. Retorna divergências explicitamente, emite log/métrica conforme contrato futuro e não repara dados. Se diferença não couber no limite de `Money`, sua representação de DTO é ARC-006/Q-09; não amplia silenciosamente o limite de `Money`.

## Aplicação, integração e eventos

`ProcessWagerTransaction` e `ReprocessPendingReference` coordenam a única UoW: identificam/carregam fatos duráveis, chamam domínio/políticas, aplicam possível efeito e transição, criam lançamento e contratos de integração e persistem tudo atomicamente. Um resultado conceitual discriminado pode ser `processed` (com/sem efeito), `pendingReference`, `rejected` ou `permanentFailed`; conflito, inválido, transitório e commit incerto permanecem fora de uma transição terminal incorreta. Quando existe wallet válida e compatível, o resultado durável aplicável inclui snapshot do saldo observado; wallet ausente ou incompatível não inclui saldo. Replay terminal preserva a resposta original persistida; saldo atual não a substitui. Replay pendente, escopo/reserva/hash e formato do snapshot permanecem Q-02/Q-03/ARC-004. Envelope, ordem de locks e assinatura física não são escolhidos aqui.

Eventos lógicos: `WagerTransactionProcessed`, inclusive LOSS; `WagerTransactionRejected`; `WagerTransactionPendingReference` somente na primeira transição para esse estado; `WalletBalanceChanged` somente quando saldo muda, incluindo OPENING positivo com versão 1. Sem evento financeiro adicional obrigatório para FAILED. Replay, rehydrate ou retry sem transição não cria evento lógico. Domínio produz fatos imutáveis; aplicação monta subclasses de `IntegrationEvent` com MoneyProps, eventId lógico estável, timestamps explícitos e nenhum entity ou bigint cru. Persistir outbox na mesma UoW e publicar somente pós-commit. Schema final, algoritmo de ID/dedup e envelope são ARC-006/Q-08.

## Inbox, outbox e portas (fora do domínio financeiro)

`messaging` não é dependência do domínio financeiro. Modelo conceitual: `InboxMessage` tem identidade `(consumerName, messageId)`, `payloadHash`, `receivedAt` e `processedAt` opcional; `OutboxMessage` tem `id`/`eventId` estável, `aggregateId`, `eventType`, payload serializável imutável, `occurredAt`, `attempts`, `nextAttemptAt` e `publishedAt` opcionais conforme estado. Factories `receive`/`enqueue`/`rehydrate` e consultas (`isProcessed`, `isPending`, `isDue`) encapsulam construção e leitura. São classes encapsuladas com construtores privados/protegidos e `rehydrate` sem efeitos laterais. Transições de metadados de entrega são explícitas. Semântica final de tentativas/lease e operações mark/retry/claim, conflito de hash, ack, exaustão e backoff ficam Q-08/Q-12/ARC-005; não fixar schema ou mecanismo. Inbox dedup não é idempotência do comando.

Portas conceituais junto aos consumidores, com responsabilidades: `WalletRepository` carrega e persiste wallet; `WagerTransactionRepository` carrega e persiste transações; `LedgerRepository` grava lançamentos e lê fatos/lançamentos necessários; `UnitOfWork` coordena atomicidade dos writes; read ports carregam snapshots e fatos de consulta sem mutação; `InboxStore` registra e consulta deduplicação e processamento inbox; `OutboxWriter` acrescenta eventos à outbox na UoW; `OutboxDeliveryStore` fornece operações conceituais de entrega e atualização do estado outbox; `Clock` fornece instantes explícitos quando necessário; `IdGenerator` fornece IDs quando necessário. São responsabilidades, não assinaturas finais, generic repository ou implementação técnica. Não escolher ORM/emulador nesta entrega.

## Casos de domínio ilustrativos

| Caso | Decisão do domínio | Movimento/ledger/evento |
|---|---|---|
| Abrir com 0.00 | Wallet v1; sem OPENING | Nenhum. |
| Abrir com 25.00 | Wallet v1 e OPENING PROCESSED interno | Um CREDIT 0.00 → 25.00; Processed e BalanceChanged version 1. |
| BET 25.00, saldo 100.00 | PROCESSED | DEBIT 100.00 → 75.00. |
| BET maior que saldo | REJECTED `INSUFFICIENT_FUNDS` | Nenhum saldo/ledger; evento Rejected. |
| WIN 10.00 referindo BET válida | PROCESSED após elegibilidade | CREDIT e ledger. |
| LOSS 0.00 ou positivo | PROCESSED, referência BET opcional e validada se fornecida | Sem saldo/ledger; evento Processed. |
| REFUND/ROLLBACK | Validar BR-05 e lançar somente se elegível | Efeito integral e ledger inverso conforme movimento original. |
| Referência ausente/elegível não terminal | PENDING_REFERENCE | Sem saldo/ledger/version; evento somente na primeira entrada. |
| Referência incompatível/terminal/expirada | REJECTED com código estável | Sem movimento; evento Rejected. |
| Replay ou rehydrate | Não transiciona nem reaplica regra histórica | Sem novo efeito, ledger ou evento lógico. |
| Erro transitório ou commit incerto | Não terminaliza como FAILED | Consultar/repetir após recuperação com identidade persistente; detalhe ARC-004/005. |
| Falha permanente confirmada | FAILED, se registro durável possível | Sem efeito financeiro confirmado; nenhum evento extra exigido. |
| Overflow de crédito | Rejeição sem mutação | Código `BALANCE_LIMIT_EXCEEDED`; nenhum ledger. |
| Moeda divergente | Erro de domínio antes de operação | Nenhum efeito. |
| Ledger fora do limite em soma total | Reconciliar com acumulador bigint amplo | Exatidão preservada; Money individual permanece limitado. |

## Rastreabilidade

| Decisão/modelo | Requisitos e regras cobertos |
|---|---|
| D1 — fronteiras, identidade e ownership | DOM-01; FIN-02/03; TX-02; MSG-04; BR-03/10 |
| D2 — Money exato e serialização | FIN-01/02/04; SCP-01; ELIM-01; BR-01 |
| D3 — Wallet e efeitos | FIN-02/03; TX-01; BR-02/03/09 |
| D4 — WagerTransaction e origem | TX-01–07; BR-02/04/06/07/09 |
| D5 — estados e falhas | TX-02/06/07; MSG-04; EVT-01; BR-06/07 |
| D6 — ledger e reconciliação | FIN-03/04; API-04; BR-03/10 |
| D7 — políticas de referência/reversão | TX-03/04/05/06; CON-01; BR-04/05 |
| D8 — orquestração e eventos | MSG-04; EVT-01/02; BR-06/09/10 |
| D9 — inbox/outbox e portas | MSG-02/04/05; IDE-01/02; BR-07/10 |
| D10 — diagramas, casos e mapa | Todos BR-01–10; DOM-01; FIN-01–04; TX-01–07; IDE/CON/MSG/EVT/TST conforme acima |

| Requisito | Cobertura nesta especificação |
|---|---|
| BR-01 | Gramática, limites, escala, moeda, operações, serialização e acumulador. |
| BR-02 | Valores por kind, referências permitidas e efeito; LOSS sem movimento. |
| BR-03 | Wallet não negativa/versionada, ledger append-only conceitual e efeito. |
| BR-04 | Escopo, tipos, estados, ausência, expiração e reprocessamento de referência. |
| BR-05 | Igualdade, limite por tipo, combinações econômicas e exemplos exatos. |
| BR-06 | Máquina de estados, terminalidade, FAILED, eventos por transição e rehydrate. |
| BR-07 | Pré-aceite, códigos distintos e falhas transitórias/permanentes. |
| BR-08 | Semântica HTTP permanece em DOMAIN-RULES.md; não se inventa envelope. |
| BR-09 | OPENING interno, zero/positivo, identidade, ledger e versão. |
| BR-10 | Atomicidade, saldo/ledger, ausência de duplicação e limites de decisão física. |

| Requisito da baseline | Cobertura e limite nesta entrega |
|---|---|
| DOM-01 | Factories, construtores encapsulados, `rehydrate` sem transição e ausência de dependência Nest/ORM no domínio. |
| FIN-01 | D2 / Money: escala, parsing exato, imutabilidade, erros e serialização. |
| FIN-02 | Wallet: moeda, saldo não negativo e version. Unicidade e concorrência são constraint/UoW futuras. |
| FIN-03 | Ledger: imutabilidade conceitual, equação, cardinalidade e ausência de lançamento sem movimento. |
| FIN-04 | Valor exato reconhecido; schema, índices, enforcement físico e testes de integração ficam ARC-003/007. |
| TX-01–TX-07 | OPENING, kinds, referências, reversões, estados, códigos e regras de rejeição. |
| CON-01/02 | Declarada unidade lógica `walletId` e resultado serial observável. Estratégia/instâncias/retries não são decididos nem testados nesta entrega; Q-07/ARC-004. |
| IDE-01/02 | Preserva key/hash e separa identidade de domínio. Canonicalização, reserva, replay e snapshot original permanecem Q-02/03/ARC-004. |
| API-01–API-05 | Regras de consulta/reconciliação e semântica mínima existente em BR-08; rotas, envelope, cursor, health e códigos finais são ARC-006/questões abertas. |
| MSG-01–MSG-05 | Reuso do caso de uso, inbox/outbox, atomicidade e pós-commit; envelope, ack, SIGTERM, retry, DLQ e claim permanecem Q-08/Q-12/ARC-005. |
| EVT-01/02 | Tipos de evento, condições de emissão, MoneyProps e serialização; schema final e IDs em ARC-006. |
| OBS-01/02 | Não são implementados aqui. Log/métrica para divergência é responsabilidade futura do caso de uso/adapters; evitar payload monetário completo e dados sensíveis. |
| TST-01–TST-05 | Exemplos e invariantes documentados como casos futuros, sem alegar testes executados; ambientes reais e concorrência dependem de ARC-007. |
| SCP-01 | Modelo multi-moeda, moeda operacional BRL, sem FX. |
| SCP-02/03 | Autenticação, stack de observabilidade e diferenciais opcionais não são alterados por ARC-002. |
| SCP-04 / STK-01/02 | Nenhuma tecnologia, ORM, versão, emulador ou dependência é selecionada nesta modelagem. |

Q-02/03/07/08/09/11/12/13 permanecem abertas. Próximas entregas: ARC-003 mapping, constraints e Q-09; ARC-004 concorrência, identidade/replay; ARC-005 inbox/outbox/recuperação; ARC-006 contratos; ARC-007 testes. Q-11 exige validação de compatibilidade real e não é afirmada aqui; Q-13 requer confirmação do proprietário. Cinco questões já resolvidas no nível de domínio (Q-01/04/05/06/10) ficam preservadas. Esta Issue não altera baseline, matriz ou regras BR. Sem testes executados ou alegação de implementação.
