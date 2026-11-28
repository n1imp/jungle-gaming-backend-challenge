# Contratos de comunicação — ARC-006

- **Estado:** contrato documental v1, delimitado pela [Issue #24](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/24) e ADR [0006](adr/0006-http-and-event-contracts.md).
- **Base:** ARC-001–005 integradas em main no baseline da Issue. Este documento fecha somente representação wire dentro de H1–H10; não altera domínio, persistência, concorrência ou política de entrega.
- **Limite:** não afirma endpoint implementado, compatibilidade de runtime/driver/broker, teste funcional, autenticação ou operação. Q-11 e Q-13 continuam abertas.

## 1. Convenções wire

JSON é UTF-8 estrito, sem BOM, com um único objeto no topo. Rejeitar bytes UTF-8 inválidos, surrogate isolado, NUL em qualquer string, chaves duplicadas em qualquer profundidade, trailing data após o valor JSON (whitespace JSON final é permitido), arrays/escalar no topo, tipo incorreto, chave de entrada desconhecida e null onde não está expressamente permitido. Validar a árvore antes de materializá-la em objetos de aplicação; parser que descarta chave duplicada não atende. Não converter string em número, number em string, boolean em string, ou null em ausência. Não aplicar trim, case-folding, normalização Unicode ou correção automática.

Strings são sequências Unicode válidas. Identificadores de negócio são opacos e case-sensitive, não requerem UUID. Sua gramática por code point é letra ou número Unicode no primeiro caractere, seguida por zero ou mais letras, números, ponto, sublinhado, dois-pontos ou hífen. Cada valor tem de 1 a 128 bytes UTF-8. Preservar todos os bytes/grafia após decodificação; formas Unicode equivalentes continuam IDs distintos. A gramática exclui espaços, controles, NUL, barra e delimitadores de rota/query.

Idempotency-Key usa ASCII: primeiro caractere alfanumérico; demais alfanuméricos, ponto, sublinhado, til, dois-pontos ou hífen; 1–128 bytes. É opaca e sensível a maiúsculas. A restrição ASCII simplifica transporte e indexação sem impor formato ou UUID. Os limites de ID/key são limites de contrato, não prova de capacidade física de índice: Q-11 continua gate para a collation, driver e índice reais.

Limites conservadores de transporte:

| Entrada | Limite / gramática | Fora do limite |
|---|---|---|
| Body HTTP / corpo SQS | 16.384 bytes UTF-8; corpo JSON acima do limite é rejeitado | HTTP 400; SQS mensagem inválida conforme ARC-005/Q-12 |
| Identificador em body e segmento de rota decodificado | 1–128 bytes UTF-8 e gramática de identificador acima | HTTP 400 |
| X-Correlation-ID | opcional; quando presente, 1–128 bytes UTF-8 e a mesma gramática de identificador acima | HTTP 400 INVALID_CORRELATION_ID |
| Idempotency-Key | 1–128 bytes ASCII e gramática acima | HTTP 400 antes de reservar identidade |
| Cursor | 1–2.048 bytes ASCII base64url canônico | HTTP 400 |
| Query limit | inteiro decimal ASCII sem sinal, 1–100; primeira página ausente equivale a 50; com cursor ausente herda cursor.limit | HTTP 400, sem clamp |
| Timestamp SQS | ISO-8601 UTC exato YYYY-MM-DDTHH:mm:ss.sssZ, data/hora gregoriana existente | mensagem inválida conforme ARC-005/Q-12 |

Os limites de body e cursor deixam espaço para os exemplos e envelopes pequenos do desafio e evitam entrada ilimitada. Eles são valores do contrato de transporte, não limites descobertos de infraestrutura. Campos numéricos JSON usam inteiro somente onde um contrato os define; Money nunca é JSON number.

### 1.1 URL, headers e query

Rota, nomes e capitalização abaixo são literais. Segmentos dinâmicos são decodificados percent-encoding exatamente uma vez como UTF-8 estrito e depois validados como ID. Rejeitar escape incompleto/inválido, UTF-8 inválido, barra ou barra invertida codificada, separador introduzido por decoding, segmento vazio e segunda interpretação; não decodificar duas vezes. Percent-encoding de caracteres não reservados é aceito uma vez e resulta no mesmo valor textual; o valor decodificado preserva case e grafia. Fragmentos não são enviados pelo cliente HTTP.

Query admite somente chaves definidas pela rota; duplicata, chave desconhecida, valor vazio quando não permitido ou encoding inválido resulta em 400. cursor é um único parâmetro opaco ASCII. limit corresponde a ^[0-9]+$ e deve caber no intervalo definido; sinais, decimal, expoente e whitespace são inválidos. Separadores & e = são parseados antes da decodificação; valores não podem injetar novo par após decode.

Nomes de header HTTP são case-insensitive conforme HTTP. Requests HTTP com body exigem exatamente um Content-Type application/json; charset pode estar ausente ou ser utf-8 (case-insensitive); ausência, duplicidade ou tipo/charset diferente é 400 INVALID_PAYLOAD. Em POST /wagering/transactions, deve existir exatamente um header Idempotency-Key; ausência, duplicidade ou valor inválido é 400. Não combinar headers repetidos nem escolher primeiro/último. X-Correlation-ID é opcional; quando ocorre exatamente uma vez, seu valor deve obedecer ao limite e à gramática da tabela e é propagado sem alteração. Header ausente produz ID transitório gerado pela borda. Header repetido ou inválido retorna 400 com `{"error":{"code":"INVALID_CORRELATION_ID","retryable":false,"correlationId":"<generated-correlation-id>"}}`, também em `/health/live` e `/health/ready`; neste caso a resposta usa o envelope comum de erro, não o shape de status de health. A borda gera e estabelece esse correlationId antes de validar qualquer entrada e o inclui na resposta de erro; nunca ecoa valor inválido. Para health, com correlação válida ou ausente, aplica-se o shape de status da seção 3.8. Nenhum header de correlação entra no C3, snapshot ou hash M3. Os demais endpoints não recebem Idempotency-Key por inferência.

## 2. Dinheiro e envelope de erro

Money público é objeto exato { "amount": string, "currency": string }. amount obedece BR-01: ^(0|[1-9][0-9]{0,17})\.[0-9]{2}$, magnitude máxima 999999999999999999.99, sem sinal, number, arredondamento ou normalização. Nesta API e no SQS, currency deve ser BRL. Exemplo:

~~~json
{ "amount": "25.00", "currency": "BRL" }
~~~

Valores calculados de reconciliação são projeções decimais com sinal e escala fixa 2, independentes do limite de um Money individual e serializadas como { "amount": string, "currency": "BRL" }. A forma canônica permite 1–34 dígitos inteiros, sem zeros à esquerda exceto zero, sinal menos opcional somente para valor negativo, e exatamente duas casas; -0.00 é inválido. O limite de 34 dígitos cobre a soma exata de até 9007199254740991 lançamentos no limite individual permitido; checkedEntries acima do inteiro seguro falha explicitamente. Acumulador amplo é exato. Nenhuma camada converte por floating point.

Erros de endpoints de negócio/consulta usam o mesmo envelope, sem payload financeiro integral. Health tem shape de status próprio, definido em 3.8:

~~~json
{
  "error": {
    "code": "INVALID_PAYLOAD",
    "retryable": false,
    "correlationId": "corr-123"
  }
}
~~~

Somente quando a operação foi aceita e um resultado REJECTED ou FAILED foi confirmado duravelmente, a resposta de erro inclui transaction com o snapshot inicial; erro pré-aceite, conflito, indisponibilidade e commit incerto não incluem esse objeto. Para rejeição auditável:

~~~json
{
  "error": {
    "code": "WALLET_NOT_FOUND",
    "retryable": false,
    "correlationId": "corr-123"
  },
  "transaction": {
    "transactionId": "tx-rejected",
    "status": "REJECTED",
    "failureCode": "WALLET_NOT_FOUND",
    "idempotentReplay": false
  }
}
~~~

Em replay de rejeição, status/código/snapshot persistidos permanecem iguais e idempotentReplay passa a true. Não incluir saldo quando wallet não existe ou identidade é incompatível.

code é identificador estável em ASCII. details não é enviado por padrão; se houver detalhe de validação em implementação futura, não pode conter corpo recebido, saldo, identidade de outro provider ou internals. Status e retryability vêm da tabela de resultados, nunca de texto livre. Erros de transporte/consulta podem usar códigos técnicos estáveis sem ampliar o catálogo de failureCode de domínio.

## 3. HTTP — rotas, requests e responses

Não há rotas públicas adicionais nesta especificação. IDs na rota são IDs solicitados; em resposta de transação, transactionId é o ID interno resolvido. Uma transação rejeitada preserva walletId solicitado separadamente do resolvedWalletId, que só existe quando o vínculo foi realmente verificado. Nenhuma rota usa OPENING como comando de wagering.

### 3.1 Criar wallet

~~~http
POST /wallets
Content-Type: application/json; charset=utf-8
X-Correlation-ID: corr-123
~~~

~~~json
{
  "playerId": "player-1",
  "initialBalance": { "amount": "1000.00", "currency": "BRL" }
}
~~~

Campos: playerId e initialBalance obrigatórios; chaves extras e null são inválidos. O formato de resposta preserva o enunciado:

~~~http
HTTP/1.1 201 Created
Content-Type: application/json
X-Correlation-ID: corr-123
~~~

~~~json
{
  "id": "wallet-1",
  "playerId": "player-1",
  "balance": { "amount": "1000.00", "currency": "BRL" },
  "version": 1
}
~~~

version é inteiro JSON seguro, começa em 1 inclusive com abertura positiva. Saldo zero cria wallet sem OPENING, ledger ou evento de movimento. Saldo positivo cria OPENING interno e crédito inicial atomicamente sem incrementar a versão para 2. Duplicata playerId+currency retorna 409 WALLET_ALREADY_EXISTS sem novo efeito.

### 3.2 Consultar wallet

~~~http
GET /wallets/{walletId}
~~~

Sem body. 200:

~~~json
{
  "id": "wallet-1",
  "playerId": "player-1",
  "balance": { "amount": "975.00", "currency": "BRL" },
  "version": 2
}
~~~

ID inexistente retorna 404 RESOURCE_NOT_FOUND. Esta consulta mostra o saldo atual persistido; não é snapshot de uma transação. A resposta não inclui carteira de outro jogador/provider nem dados internos.

### 3.3 Consultar ledger

Primeira página, com limit 2:

~~~http
GET /wallets/wallet-1/ledger?limit=2
~~~

cursor é omitido na primeira página; limit opcional tem default 50. A resposta completa de exemplo fixa H=8 e entrega duas entradas:

~~~json
{
  "walletId": "wallet-1",
  "highWaterVersion": 8,
  "entries": [
    {
      "transactionId": "tx-8",
      "direction": "DEBIT",
      "money": { "amount": "25.00", "currency": "BRL" },
      "balanceBefore": { "amount": "1000.00", "currency": "BRL" },
      "balanceAfter": { "amount": "975.00", "currency": "BRL" },
      "walletVersion": 8,
      "createdAt": "2026-11-28T15:00:00.000Z"
    },
    {
      "transactionId": "tx-7",
      "direction": "CREDIT",
      "money": { "amount": "10.00", "currency": "BRL" },
      "balanceBefore": { "amount": "990.00", "currency": "BRL" },
      "balanceAfter": { "amount": "1000.00", "currency": "BRL" },
      "walletVersion": 7,
      "createdAt": "2026-11-28T14:00:00.000Z"
    }
  ],
  "nextCursor": "eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6NywibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ"
}
~~~

O cursor da resposta acima decodifica para `{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2,"walletId":"wallet-1"}`. A continuação omite limit e, portanto, usa o limit 2 fixado no cursor:

~~~http
GET /wallets/wallet-1/ledger?cursor=eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6NywibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ
~~~

Resposta da continuação: versões estritamente menores que 7 e não maiores que H=8:

~~~json
{
  "walletId": "wallet-1",
  "highWaterVersion": 8,
  "entries": [
    {
      "transactionId": "tx-6",
      "direction": "CREDIT",
      "money": { "amount": "20.00", "currency": "BRL" },
      "balanceBefore": { "amount": "970.00", "currency": "BRL" },
      "balanceAfter": { "amount": "990.00", "currency": "BRL" },
      "walletVersion": 6,
      "createdAt": "2026-11-28T13:00:00.000Z"
    },
    {
      "transactionId": "tx-5",
      "direction": "CREDIT",
      "money": { "amount": "10.00", "currency": "BRL" },
      "balanceBefore": { "amount": "960.00", "currency": "BRL" },
      "balanceAfter": { "amount": "970.00", "currency": "BRL" },
      "walletVersion": 5,
      "createdAt": "2026-11-28T12:00:00.000Z"
    }
  ],
  "nextCursor": "eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6NSwibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ"
}
~~~

O cursor seguinte decodifica para `{"cursorVersion":1,"highWaterVersion":8,"lastVersion":5,"limit":2,"walletId":"wallet-1"}`. A sequência sem abertura positiva continua com versões `[4,3]` e depois `[2]`; com abertura positiva, continua com `[4,3]` e depois `[2,1]`, sendo v1 a entrada OPENING. Cada página usa `wallet_version < lastVersion AND wallet_version <= H`; após `[4,3]`, o cursor canônico contém `lastVersion=3` (`eyJjdXJzb3JWZXJzaW9uIjoxLCJoaWdoV2F0ZXJWZXJzaW9uIjo4LCJsYXN0VmVyc2lvbiI6MywibGltaXQiOjIsIndhbGxldElkIjoid2FsbGV0LTEifQ`), e a página final não tem cursor. Um movimento v9 criado entre requests fica fora de todas as páginas porque excede H=8. Assim, a busca limit+1 em `[6,5]` encontra v4 e exige o cursor não nulo mostrado; declarar final essa página seria incorreto.

Se limit for informado junto a cursor, deve ser igual ao cursor.limit; divergência retorna 400 INVALID_CURSOR. Na primeira página, o limit efetivo (50 quando omitido) é copiado para o cursor. Busca limit+1 decide se há próxima página; cursor só é emitido quando há item adicional. Sem cursor, a consulta captura H uma vez. Página vazia/final tem entries [] quando aplicável e nextCursor null. Nunca usar OFFSET nem timestamp como ordem financeira. Wallet ausente é 404 mesmo com cursor.

Cursor v1 é opaco para cliente e codifica JSON UTF-8 compacto com chaves ASCII ordenadas lexicograficamente, sem espaços, em base64url sem padding:

~~~json
{"cursorVersion":1,"highWaterVersion":8,"lastVersion":7,"limit":2,"walletId":"wallet-1"}
~~~

Os inteiros são lexemas decimais canônicos sem sinal, sem zeros à esquerda, 1..9007199254740991; cursorVersion deve ser 1, H >= lastVersion >= 1, limit 1..100 e walletId deve corresponder exatamente à rota. Cada página subsequente aplica estritamente `wallet_version < lastVersion AND wallet_version <= highWaterVersion`; a primeira página usa somente `wallet_version <= H`. A string walletId é serializada com aspas e barra invertida escapadas e caracteres de controle proibidos; demais caracteres Unicode válidos aparecem diretamente em UTF-8, sem escapes alternativos nem escape de barra. Decode é base64url estrito, UTF-8/JSON estritos, sem chaves duplicadas/desconhecidas; reserializar no formato canônico deve reproduzir os bytes recebidos. Qualquer campo extra, ordem/formato não canônico, versão futura/desconhecida, faixa inválida, outra wallet, limit diferente do cursor, truncamento ou encoding malformado retorna 400 INVALID_CURSOR. Cursor não é credencial e não oferece integridade criptográfica; não autoriza acesso.

### 3.4 Submeter transação de wagering

~~~http
POST /wagering/transactions
Content-Type: application/json; charset=utf-8
Idempotency-Key: provider-a:transaction-123
X-Correlation-ID: corr-123
~~~

~~~json
{
  "providerId": "provider-a",
  "externalTransactionId": "transaction-123",
  "playerId": "player-1",
  "walletId": "wallet-1",
  "roundId": "round-987",
  "gameId": "fortune-chimp",
  "kind": "BET",
  "money": { "amount": "25.00", "currency": "BRL" }
}
~~~

providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money e Idempotency-Key são obrigatórios, não nulos. referenceExternalTransactionId é omitido ou string de ID quando o kind e a regra permitem; ausência e null não são equivalentes. OPENING é inválido como entrada pública. Kind é fechado: BET, WIN, LOSS, REFUND, ROLLBACK. Regras de valor/referência seguem BR-02/04/05. Request estrutural inválido não cria WagerTransaction.

Resultado terminal inicial:

~~~http
HTTP/1.1 200 OK
~~~

~~~json
{
  "transactionId": "tx-123",
  "status": "PROCESSED",
  "balance": { "amount": "975.00", "currency": "BRL" },
  "idempotentReplay": false
}
~~~

balance é saldo histórico observado no snapshot inicial, somente se uma wallet compatível foi resolvida e o resultado permite sua exposição. Para LOSS, balance pode refletir saldo histórico sem movimento. Não incluir payload integral nem expor saldo em ausência/incompatibilidade.

O POST serializa o objeto `initial_result` persistido no primeiro aceite, sem recomputar status ou saldo no replay. `balance` aparece somente quando está presente nesse snapshot e o `resolvedWalletId` persistido é igual ao `requestedWalletId`, com vínculo de player/currency comprovado; caso contrário é omitido. Resultado que não salvou `balance` não passa a incluí-lo em replay. No POST, `idempotentReplay` é sempre incluído e é o único campo de resposta que muda no replay.

Aceite pendente:

~~~http
HTTP/1.1 202 Accepted
~~~

~~~json
{
  "transactionId": "tx-pending",
  "status": "PENDING_REFERENCE",
  "idempotentReplay": false
}
~~~

O estado transitório PENDING jamais é commitado. Só PENDING_REFERENCE é pendência durável e elegível a 202. 202 representa snapshot inicial imutável: repetir o mesmo POST retorna o mesmo snapshot e status original mesmo se o estado corrente depois terminalizar. Só idempotentReplay muda de false para true no replay. Replay não reexecuta efeito. Um aceite que nasceu terminal usa 200 para PROCESSED ou 422 para REJECTED; a resposta original não muda.

### 3.5 Consultar transação por ID interno

~~~http
GET /wagering/transactions/{transactionId}
~~~

Retorna 200 para qualquer estado persistido, inclusive REJECTED, PENDING_REFERENCE e FAILED. Forma:

~~~json
{
  "transactionId": "tx-123",
  "status": "PROCESSED",
  "origin": "EXTERNAL",
  "kind": "BET",
  "requestedPlayerId": "player-1",
  "requestedWalletId": "wallet-1",
  "resolvedWalletId": "wallet-1",
  "money": { "amount": "25.00", "currency": "BRL" },
  "providerId": "provider-a",
  "externalTransactionId": "transaction-123",
  "roundId": "round-987",
  "gameId": "fortune-chimp",
  "balance": { "amount": "975.00", "currency": "BRL" },
  "createdAt": "2026-11-28T15:00:00.000Z",
  "processedAt": "2026-11-28T15:00:00.000Z"
}
~~~

O shape de leitura tem estes campos: `transactionId`, `status`, `origin`, `kind`, `requestedPlayerId`, `requestedWalletId`, `money` e `createdAt` são obrigatórios. `resolvedWalletId` aparece somente quando o vínculo foi verificado e persistido. Para `origin=EXTERNAL`, `providerId`, `externalTransactionId`, `roundId` e `gameId` são obrigatórios; `referenceExternalTransactionId` aparece somente quando persistida. Para `origin=INTERNAL_OPENING`, `kind=OPENING`, `resolvedWalletId` e `processedAt` são obrigatórios; campos de provider, transação externa, round, game e referência são omitidos. `failureCode` existe somente para REJECTED/FAILED conforme BR-06. `processedAt` existe somente quando persistido. `balance` é opcional e nunca null.

Fechamento por estado para campos de resultado:

| status | failureCode | processedAt | balance |
|---|---|---|---|
| PROCESSED | omitido | obrigatório | opcional, somente do resultado durável permitido; OPENING usa ledger próprio |
| REJECTED | obrigatório BR-07 | omitido | opcional somente se snapshot durável contém valor e wallet compatível foi verificada |
| PENDING_REFERENCE | omitido | omitido | opcional somente se resultado durável contém valor e wallet compatível foi verificada |
| FAILED | PERMANENT_PROCESSING_FAILURE | omitido | opcional somente se resultado durável contém valor e wallet compatível foi verificada |

GET não serializa `idempotentReplay` nem retorna o snapshot inicial do POST como se fosse estado atual. Para EXTERNAL, status e campos do resultado corrente vêm do estado durável: `terminal_result` em status terminal e `initial_result` enquanto PENDING_REFERENCE; balance só é copiado do resultado selecionado quando presente e autorizado pelas mesmas condições de vínculo compatível, nunca consultado do saldo atual. Para INTERNAL_OPENING, que não tem `initial_result` nem `terminal_result`, o resultado histórico é formado pelos campos imutáveis da transação e pela entrada de ledger da própria transação; `balance` corresponde a `balanceAfter` daquela entrada, não ao saldo atual da wallet. Campos opcionais ausentes são omitidos, nunca enviados como null. GET mostra estado durável corrente, não reexecuta efeito. ID inexistente retorna 404 RESOURCE_NOT_FOUND.

Exemplo completo de leitura de OPENING positivo; o saldo é histórico da entrada própria e nenhum campo externo é inferido:

~~~json
{
  "transactionId": "tx-opening-1",
  "status": "PROCESSED",
  "origin": "INTERNAL_OPENING",
  "kind": "OPENING",
  "requestedPlayerId": "player-1",
  "requestedWalletId": "wallet-1",
  "resolvedWalletId": "wallet-1",
  "money": { "amount": "25.00", "currency": "BRL" },
  "balance": { "amount": "25.00", "currency": "BRL" },
  "createdAt": "2026-11-28T15:00:00.000Z",
  "processedAt": "2026-11-28T15:00:00.000Z"
}
~~~

### 3.6 Consultar por identidade externa do provider

~~~http
GET /providers/{providerId}/wagering/transactions/{externalTransactionId}
~~~

Resposta tem a mesma forma de consulta por ID interno; lookup é exato e escopado por providerId+externalTransactionId. Não consulta nem revela outro provider. Par inexistente retorna 404 RESOURCE_NOT_FOUND, sem distinguir se existe registro fora desse escopo.

### 3.7 Reconciliação

~~~http
POST /wallets/{walletId}/reconciliation
~~~

Sem body. Leitura somente, consistente no mesmo snapshot; nunca repara. Resposta 200 inclusive divergente:

~~~json
{
  "walletId": "wallet-1",
  "storedBalance": { "amount": "975.00", "currency": "BRL" },
  "calculatedBalance": { "amount": "975.00", "currency": "BRL" },
  "difference": { "amount": "0.00", "currency": "BRL" },
  "consistent": true,
  "checkedEntries": 42
}
~~~

calculatedBalance = soma signed exata dos lançamentos; difference = storedBalance - calculatedBalance; consistent iff difference matematicamente zero. As duas projeções decimais signed podem exceder a magnitude individual de Money e sempre têm escala 2 e currency BRL. Não serializar -0.00. Divergência continua 200 e produz somente log/métrica sanitizados, sem reparo. checkedEntries é inteiro JSON exato não negativo até 9007199254740991. Se COUNT exceder esse limite, falhar explicitamente com 500 INTEGRITY_REPRESENTATION_ERROR; nunca arredondar, truncar, saturar ou limitar COUNT na query. Wallet ausente: 404.

### 3.8 Health

~~~http
GET /health/live
GET /health/ready
~~~

Sem autenticação, body de entrada ou dados sensíveis. 200:

~~~http
HTTP/1.1 200 OK
Content-Type: application/json
~~~

~~~json
{"status":"ok","correlationId":"corr-123"}
~~~

/live é 200 se o processo responde. /ready é 200 somente se PostgreSQL e SQS estão alcançáveis e a aplicação não está draining; caso contrário retorna HTTP 503 com shape próprio de health (não o envelope `error`):

~~~json
{"status":"unavailable","code":"INFRASTRUCTURE_UNAVAILABLE","correlationId":"corr-123"}
~~~

`code` é estável e `correlationId` obedece a regra da seção 1.1, inclusive quando outro aspecto do request inválido resultar em 400. A resposta de health não contém `retryable` nem detalhe da dependência. Não fazer consulta que muta estado. Resposta não identifica host, credenciais, DSN, payload ou detalhe interno.

## 4. Mapeamento de resultados HTTP

| Situação | HTTP | code | retryable | Persistência / regra |
|---|---:|---|---:|---|
| Wallet criada | 201 | — | — | Wallet e efeitos OPENING aplicáveis confirmados |
| GET existente / reconciliação, inclusive divergente | 200 | — | — | Estado/snapshot durável |
| Wager PROCESSED | 200 | — | — | Resultado inicial terminal confirmado |
| Wager PENDING_REFERENCE durável | 202 | — | — | Snapshot/pendência/evento/job confirmados |
| Body/header/path/query inválido | 400 | código BR-07 ou transporte estável | false | Pré-aceite; sem reserva/efeito |
| X-Correlation-ID malformado ou repetido, inclusive em health | 400 | INVALID_CORRELATION_ID | false | Envelope comum de erro com correlationId transitório gerado; health não usa shape de status neste caso |
| Cursor inválido | 400 | INVALID_CURSOR | false | Consulta recusada |
| Recurso consultado inexistente | 404 | RESOURCE_NOT_FOUND | false | GET não cria transação |
| Chave/external identity divergente ou wallet duplicada | 409 | IDEMPOTENCY_CONFLICT, EXTERNAL_TRANSACTION_CONFLICT ou WALLET_ALREADY_EXISTS | false | Não é replay; resultado original intacto |
| Rejeição de regra de negócio | 422 | failureCode BR-07 | false | REJECTED durável, sem movimento/saldo exposto se wallet não compatível |
| Indisponibilidade/transação ou commit incerto | 503 | INFRASTRUCTURE_UNAVAILABLE | true | Resultado final não afirmado; retry permitido com mesma Idempotency-Key |
| Readiness indisponível (PostgreSQL/SQS inalcançável ou draining) | 503 | INFRASTRUCTURE_UNAVAILABLE | — | Shape próprio de health em 3.8; não afirma resultado financeiro |
| FAILED permanente comprovado e persistido | 500 | PERMANENT_PROCESSING_FAILURE | false | Estado FAILED durável conforme BR-06 |
| COUNT não representável exatamente | 500 | INTEGRITY_REPRESENTATION_ERROR | false | Falha explícita de integridade/representação, sem resposta truncada |
| Falha interna confirmada sem resultado financeiro terminal | 500 | INTERNAL_ERROR | false | Erro técnico genérico; não cria FAILED, REJECTED nem outro resultado durável |

Precedência é BR-07 + C7 + M3: validar formato/contrato antes de identidade; comparar Idempotency-Key antes de externalTransactionId; para resolução, wallet ausente precede player mismatch e currency mismatch; depois avaliar autorreferência, kind, escopo, estado/elegibilidade, política temporal já aprovada, valor de reversão, duplicidade por tipo, incompatibilidade econômica e, por fim, saldo/limite. Não acrescentar regras/códigos de negócio. Resolver identidade conforme ARC-004; conflito não pode ser promovido a replay; apenas key igual, identidade externa correspondente na mesma linha e hash C3 igual reproduzem snapshot. Uma indisponibilidade antes de confirmar commit retorna 503 e pode ser repetida com a mesma key. Nunca converter commit incerto em FAILED, REJECTED, 200 ou 202 sem leitura durável que comprove o resultado. 409 não é replay. Não revelar payload financeiro completo, saldo de wallet ausente/incompatível, existência de identidade de outro provider nem internals. Erros de transporte não inventam failureCode de negócio.

## 5. Identidade, snapshots e hash

Idempotency-Key é obrigatória e única em cada POST de wagering HTTP. Não há key gerada pelo servidor nem default providerId:externalTransactionId. A key tem escopo provider-scoped conforme ARC-004. A identidade externa providerId+externalTransactionId continua independente. Conflito segue tabela C2 vigente; não alterar prioridade, unicidade nem revelar identidade de outro provider.

C3 v1 continua SHA-256 lowercase sobre JSON UTF-8 compacto de campos de negócio permitidos, nomes ordenados recursivamente por ordem ASCII, sem espaços. Campos fixos: providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money:{amount,currency}; referenceExternalTransactionId é incluído somente quando presente e válido. Campo ausente é omitido; não equivale a null ou string vazia. Header, correlation, causation, timestamps, ordenação original de chaves e metadados de transporte não entram. Tipos e grafia exatos; sem coerção ou normalização.

HTTP e SQS mapeiam ao mesmo comando de negócio e produzem hash C3 idêntico para os mesmos campos. Snapshot inicial de POST é imutável após primeiro aceite, incluindo 202 após terminalização; GET lê estado/snapshot corrente durável e nunca substitui POST. Commit incerto não gera novo resultado terminal e retry não reaplica efeito. INTERNAL_OPENING não tem provider, external ID, idempotency key ou hash externo.

Vetores preservados e recomputáveis com SHA-256 dos bytes UTF-8 sem newline:

| Vetor | Bytes / entrada | SHA-256 esperado |
|---|---|---|
| C3 BET do envelope oficial | Projeção de negócio documentada em MESSAGING-RECOVERY.md, seção M3 | 629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344 |
| M3 envelope original | Corpo JSON oficial, bytes originais | 473b88713ddb25d370dca55b16845d84228009bfa5a781ef3c579067a6bdef9d |
| M3 envelope reordenado | Mesmo conteúdo, ordem superior type/messageId trocada | d1817fd13938f7bb09f4f34567f2b059b17a3e0b1875b9a1706037ea524199b9 |

C3 é invariável entre as duas representações do envelope; M3 muda por ser hash do corpo cru. O vetor C3 separado provider-7/tx-bet-001 continua sendo 66df488795c2f46bb70e32f278061943c0169f15b44ff26b735ef2c5a5b0c3b4; não substituir um vetor pelo outro.

## 6. SQS inbound

Filas e políticas M1–M10 permanecem ARC-005: wager-transactions.fifo, wager-transactions-dlq.fifo; inbox persistente, hash M3 do corpo original, mesma UoW financeira, ack apenas pós-commit, redelivery, DLQ, fencing, TTL, retry e shutdown conforme [MESSAGING-RECOVERY.md](MESSAGING-RECOVERY.md). Esta seção fixa representação e validação, não reabre essas decisões.

Envelope obrigatório:

~~~json
{
  "messageId": "msg-123",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": {
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "idempotencyKey": "provider-a:transaction-123",
    "playerId": "player-1",
    "walletId": "wallet-1",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
~~~

messageId, type, occurredAt e data são obrigatórios; `messageId` usa a gramática de identificador da seção 1 (1–128 bytes UTF-8, case-sensitive, sem normalização); type é exatamente WagerTransactionRequested; data contém exatamente os campos do comando HTTP mais idempotencyKey e referenceExternalTransactionId opcional quando aplicável. idempotencyKey é obrigatória em data, usa a mesma gramática/key provider-scoped do HTTP e não tem default. `occurredAt` deve corresponder exatamente ao formato UTC com milissegundos da tabela: além da forma lexical, mês/dia (incluindo ano bissexto), hora, minuto e segundo devem existir no calendário gregoriano; offsets, leap second e normalização são rejeitados. Não se aplica política de idade nem comparação com relógio atual. Não exigir version, correlationId ou causationId adicionais no envelope oficial. SQS MessageId (broker) e receiptHandle não são o messageId de aplicação: M3 e inbox usam messageId do JSON; receiptHandle só é handle transitório de ack. O `consumer_name` da inbox é sempre o literal `wager-transaction-requested-v1` em todas as réplicas, conforme MESSAGING-RECOVERY.md.

Validar corpo, JSON, envelope e dados antes de reservar inbox ou identidade de negócio. O hash M3 é SHA-256 dos bytes UTF-8 exatos de todo o body recebido, antes de parse, whitespace/ordenação/canonicalização; inclui todos os campos e bytes efetivamente presentes no corpo e exclui atributos SQS, receiptHandle e metadados do broker. Nunca remover/reconstruir campo de correlação ou outro campo antes do hash. Schema v1 não aceita campo extra no envelope; eventual correlationId dentro do body só pode entrar por revisão aprovada do schema, e seus bytes sempre participam de M3. Retry da mesma inbox identity exige body byte-a-byte idêntico. Não reconstruir body para comparar. C3 é calculado separadamente sobre projeção de negócio. Mensagem inválida, identidade/hash divergente e ack/DLQ seguem classificação já aprovada M3/Q-12; esta especificação não inventa outcomeCode ou política de retry.

## 7. Eventos de integração v1

Eventos são contratos readonly da aplicação financeira, persistidos com a UoW e publicados depois do commit pela outbox para wager-events.fifo. Não expor entidade ORM, bigint, Money runtime, conexão, segredo ou objeto mutável. Pseudotipo normativo (sem prescrever linguagem ou implementação):

~~~text
abstract IntegrationEvent<TData> {
  readonly eventId: OpaqueId
  readonly eventType: EventTypeConstant
  readonly aggregateId: OpaqueId
  readonly correlationId: OpaqueId
  readonly causationId?: OpaqueId
  readonly occurredAt: UtcTimestampMillis
  readonly version: 1
  readonly data: TData
}

WagerTransactionProcessed extends IntegrationEvent<ProcessedData>
WagerTransactionRejected extends IntegrationEvent<RejectedData>
WagerTransactionPendingReference extends IntegrationEvent<PendingReferenceData>
WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData>
~~~

`eventId`, `aggregateId`, `correlationId` e `causationId` são IDs opacos não vazios; `causationId` é opcional. `occurredAt` é string UTC `YYYY-MM-DDTHH:mm:ss.sssZ`; `version` é o literal inteiro 1 no wire. Envelope serializado tem exatamente:

~~~json
{
  "eventId": "evt-1",
  "eventType": "WalletBalanceChanged",
  "aggregateId": "wallet-1",
  "correlationId": "corr-123",
  "causationId": "tx-123",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "walletId": "wallet-1",
    "transactionId": "tx-123",
    "direction": "DEBIT",
    "money": { "amount": "25.00", "currency": "BRL" },
    "balanceBefore": { "amount": "1000.00", "currency": "BRL" },
    "balanceAfter": { "amount": "975.00", "currency": "BRL" },
    "walletVersion": 2
  }
}
~~~

`eventType` e `data` são discriminados em conjunto pelo subtipo. `eventId` identifica uma ocorrência lógica estável, não uma tentativa de entrega; `aggregateId` segue a regra de cada evento abaixo. O `eventId` não é `MessageGroupId` nem `MessageDeduplicationId`: group e dedup de publicação seguem M5; em particular, `dedup_id` deriva de SHA-256 UTF-8 do `eventId` original e o group deriva da wallet pertinente. `correlationId` é criado/propagado no processamento e persistido no envelope; `occurredAt` é o instante persistido da transição. Envelope/payload, eventId e timestamp são criados uma vez e persistidos com outbox; retries/publicações não os recalculam.

No payload, IDs são strings opacas conforme a seção 1; status, origin, kind e direction são strings dos conjuntos fechados listados em cada subtipo; timestamps são strings no formato do envelope; `money`, `balanceBefore` e `balanceAfter` usam MoneyProps BRL; `walletVersion` é inteiro JSON seguro >=1. Campos marcados obrigatórios devem existir com o tipo indicado e nenhum campo opcional ausente é serializado como null.

### 7.1 WagerTransactionProcessed v1

Emitir uma vez para cada transição financeira a PROCESSED, inclusive LOSS sem movimento. OPENING positivo também emite; OPENING zero não existe como WagerTransaction. aggregateId é walletId quando wallet resolvida, caso contrário o transactionId interno (para eventos de resultado sem wallet vinculada). data:

~~~json
{
  "eventId": "evt-processed-1",
  "eventType": "WagerTransactionProcessed",
  "aggregateId": "wallet-1",
  "correlationId": "corr-123",
  "causationId": "tx-123",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "transactionId": "tx-123",
    "origin": "EXTERNAL",
    "status": "PROCESSED",
    "kind": "BET",
    "playerId": "player-1",
    "walletId": "wallet-1",
    "money": { "amount": "25.00", "currency": "BRL" },
    "providerId": "provider-a",
    "externalTransactionId": "transaction-123",
    "roundId": "round-987",
    "gameId": "fortune-chimp"
  }
}
~~~

origin é EXTERNAL ou INTERNAL_OPENING. EXTERNAL exige providerId, externalTransactionId, roundId e gameId; referenceExternalTransactionId aparece somente quando presente. INTERNAL_OPENING omite esses campos e omite qualquer providerId, externalTransactionId, idempotencyKey ou hash externo; inclui transactionId, origin, status, kind, playerId, walletId e money. Nenhuma chave ausente é serializada como null. Para LOSS money representa valor auditável, sem movimento.

Constraints: `origin=INTERNAL_OPENING` implica `kind=OPENING`; `origin=EXTERNAL` admite BET, WIN, LOSS, REFUND ou ROLLBACK, nunca OPENING. `status` é sempre PROCESSED. Exemplo do subtipo INTERNAL_OPENING, sem snapshot/comando externo:

~~~json
{
  "eventId": "evt-opening-1",
  "eventType": "WagerTransactionProcessed",
  "aggregateId": "wallet-1",
  "correlationId": "corr-123",
  "causationId": "tx-opening-1",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "transactionId": "tx-opening-1",
    "origin": "INTERNAL_OPENING",
    "status": "PROCESSED",
    "kind": "OPENING",
    "playerId": "player-1",
    "walletId": "wallet-1",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
~~~

### 7.2 WagerTransactionRejected v1

Emitir uma vez para uma rejeição de domínio auditável, sem movimento. aggregateId é walletId somente quando foi resolvida e vinculada; caso contrário transactionId. data:

~~~json
{
  "eventId": "evt-rejected-1",
  "eventType": "WagerTransactionRejected",
  "aggregateId": "tx-rejected",
  "correlationId": "corr-123",
  "causationId": "tx-rejected",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "transactionId": "tx-rejected",
    "origin": "EXTERNAL",
    "status": "REJECTED",
    "kind": "BET",
    "failureCode": "WALLET_NOT_FOUND",
    "playerId": "player-1",
    "requestedWalletId": "wallet-missing",
    "providerId": "provider-a",
    "externalTransactionId": "transaction-456",
    "roundId": "round-987",
    "gameId": "fortune-chimp"
  }
}
~~~

Campos obrigatórios: transactionId, origin=EXTERNAL, status=REJECTED, kind, failureCode, playerId, requestedWalletId, providerId, externalTransactionId, roundId e gameId. referenceExternalTransactionId aparece somente quando presente no pedido; resolvedWalletId só aparece se o vínculo foi comprovado. Não incluir balance ou payload integral; nunca inventar wallet existente. Payload malformado pré-aceite não cria esse evento. OPENING não gera rejeição externa.

### 7.3 WagerTransactionPendingReference v1

Emitir somente na primeira transição para PENDING_REFERENCE; retry, redelivery ou claim não emitem outra vez. aggregateId é transactionId. data:

~~~json
{
  "eventId": "evt-pending-1",
  "eventType": "WagerTransactionPendingReference",
  "aggregateId": "tx-pending",
  "correlationId": "corr-123",
  "causationId": "tx-pending",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "transactionId": "tx-pending",
    "origin": "EXTERNAL",
    "status": "PENDING_REFERENCE",
    "kind": "REFUND",
    "providerId": "provider-a",
    "externalTransactionId": "transaction-789",
    "referenceExternalTransactionId": "transaction-bet-1",
    "playerId": "player-1",
    "requestedWalletId": "wallet-1",
    "roundId": "round-987",
    "gameId": "fortune-chimp",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
~~~

Todos os campos mostrados são obrigatórios para evento emitido: origin=EXTERNAL, status=PENDING_REFERENCE, uma referenceExternalTransactionId presente e kind=WIN|LOSS|REFUND|ROLLBACK. BET e OPENING são excluídos. Para WIN/LOSS a referência é opcional na entrada do comando; sua ausência, por si só, não cria pendência nem evento. Quando WIN/LOSS fornece referência, assim como REFUND/ROLLBACK com referência exigida, uma referência ainda inexistente ou existente em estado não terminal com tipo/escopo elegível cria PENDING_REFERENCE conforme BR-04; referência conhecida incompatível ou terminal rejeitada segue BR-04. LOSS continua sem movimento de saldo. O evento existe somente na primeira transição durável, sem provider/key fictício e sem resolvedWalletId não verificado; não emite para PENDING transitório ou retries de pendência.

### 7.4 WalletBalanceChanged v1

Emitir somente junto a efeito real de saldo; nunca por LOSS, rejeição, pendência, replay, retry sem transição ou abertura zero. aggregateId = walletId. data:

~~~json
{
  "eventId": "evt-balance-1",
  "eventType": "WalletBalanceChanged",
  "aggregateId": "wallet-1",
  "correlationId": "corr-123",
  "causationId": "tx-123",
  "occurredAt": "2026-11-28T15:00:00.000Z",
  "version": 1,
  "data": {
    "walletId": "wallet-1",
    "transactionId": "tx-123",
    "direction": "DEBIT",
    "money": { "amount": "25.00", "currency": "BRL" },
    "balanceBefore": { "amount": "1000.00", "currency": "BRL" },
    "balanceAfter": { "amount": "975.00", "currency": "BRL" },
    "walletVersion": 2
  }
}
~~~

walletId, transactionId, direction (DEBIT|CREDIT), money, balanceBefore, balanceAfter e walletVersion são obrigatórios. Valores são MoneyProps BRL estritos; walletVersion é inteiro seguro >=1. transactionId identifica a transação financeira correlata, cujo origin/kind não são duplicados neste payload: são efeito EXTERNAL ou OPENING positivo. OPENING positivo usa CREDIT, before 0.00, after igual ao saldo inicial e walletVersion 1; abertura zero não emite evento.

### 7.5 Compatibilidade e publicação

eventType e versão são constants do subtipo conceitual; nomes v1: WagerTransactionProcessed, WagerTransactionRejected, WagerTransactionPendingReference e WalletBalanceChanged. O produtor v1 serializa exatamente os campos e opcionalidades descritos acima; correlationId é obrigatório, causationId pode ser omitido, nunca enviado como null. Consumidores exigem os campos obrigatórios e ignoram campos adicionais desconhecidos apenas quando uma revisão de contrato os declarar explicitamente opcionais e aditivos, sem alterar o significado existente; nomes/tipos conhecidos mantêm semântica. Campo novo obrigatório ou mudança incompatível exige novo tipo/versionamento e decisão registrada. Rejeitar versão desconhecida e payload sem campos obrigatórios. Nunca reserializar evento histórico, recalcular occurredAt/eventId nem inferir estado financeiro de mensagem duplicada. Eventos lógicos compartilham a UoW da mutação; publish acontece depois do commit. Destino, group/dedup FIFO, retry, claim, fencing, exhaustion e dedup downstream permanecem ARC-005 M5–M6. Não prometer exactly-once.

## 8. Correlação e privacidade

Correlation ID HTTP vem de X-Correlation-ID válido ou é gerado pela borda; resposta propaga o mesmo ID válido ou o ID gerado conforme seção 1.1. Para SQS não há fonte de correlação aprovada no envelope nem em atributos do broker: gerar um correlationId opaco transitório por entrega/processamento, sem ler MessageAttributes; redelivery pode receber novo correlationId. Eventos herdam esse ID e persistem o valor uma vez na outbox. causationId identifica `messageId` de aplicação SQS; em HTTP/eventos financeiros, identifica o transactionId interno; para OPENING identifica somente o OPENING interno persistido. Correlation/causation não é identidade financeira, não altera projeção C3, snapshot ou processo de comparação M3 e não autoriza acesso. Quando correlation metadata estiver efetivamente serializada dentro do body SQS após revisão aprovada, os bytes do campo permanecem incluídos no M3 bruto. Não usar providerId como autenticação. SCP-02 permanece: sem auth no timebox; extensão futura IdP/JWT e ProviderIdentityPort documentada em ARCHITECTURE.

Logs/métricas devem evitar corpo financeiro, credenciais e valores completos; health não revela internals. Observabilidade detalhada segue OBS-01/02 e ARC-007. Nenhum endpoint nesta especificação autentica provider pelo ID declarado.

## 9. Exemplos de validação

Casos aceitos: Money "0.00" em abertura; "0.00" em LOSS; limite máximo BR-01; IDs player-a e Δ-jogo preservados exatamente; request sem referenceExternalTransactionId quando opcional; cursor v1 canônico com wallet correspondente.

Casos recusados antes de identidade/efeito: amount JSON number 25.0; "01.00", "1.0", "-0.00", escala >2 ou moeda diferente de BRL; kind OPENING em POST/SQS; null para campo obrigatório; chave extra; JSON com chaves duplicadas em objeto interno; UTF-8 inválido, surrogate isolado, NUL; campo ID contendo controle, espaço, barra ou >128 bytes; key ausente/repetida/inválida/>128 bytes; body >16.384 bytes; query limit=0/101/1.0/+1/duplicado; cursor >2.048 bytes, não canônico, de outra wallet ou com versão desconhecida; URL % inválido, slash codificada, dupla codificação que produz delimitador; header Idempotency-Key duplicado. Todos esses exemplos são definição documental, não teste funcional.

## 10. Rastreabilidade e estado de validação

| Requisito | Seções deste contrato | Fonte normativa |
|---|---|---|
| AC01 nove endpoints/métodos | 3.1–3.8 | README §§9 |
| AC02 shapes, obrigatoriedade, limites, parsing | 1–3, 6 | H1/H2/H8 |
| AC03 Money BRL sem coerção | 2, 3.1, 3.4, 3.7 | BR-01/02 |
| AC04 erro, retry, privacidade | 2, 4 | BR-07/08, C7 |
| AC05 snapshots, replay, C3/M3 | 4–6 | C2/C3, M3 |
| AC06 cursor v1 | 3.3 | P5/P9 |
| AC07 reconciliação | 3.7 | P6, Q-11 gate |
| AC08 envelope SQS/política preservada | 6 | README §10, M1–M4 |
| AC09 quatro eventos serializáveis | 7 | README §11, BR-06/09, M5 |
| AC10 health/correlação/auth futura | 3.8, 8 | README §§2/12, SCP-02 |
| AC11 exemplos/reprodução | 1–9 e comandos no PR | H10 |
| AC12 Regression Guard e questões | 10 | Issue #24 |

Verificações desta entrega são documentais e reproduzíveis; nenhum PASS funcional é atribuído. Q-11 mantém gates de compatibilidade física, NUMERIC/COUNT/driver e comportamento real. Q-13 permanece aberta para confirmação do proprietário. Veja ADR 0006 para alternativas e trade-offs.
