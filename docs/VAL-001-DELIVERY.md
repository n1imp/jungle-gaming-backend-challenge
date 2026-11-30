# VAL-001 — guia suplementar de entrega

Preparação estática `VAL-001-FINAL-PREP-R1` sobre a IMP-007 integrada. VAL-001 funcional, TECH-D01 final e a janela real de deduplicação seguem **NOT_RUN**. A execução requer revisão independente, autorização de runtime vinculada ao contrato e ambiente aprovado. [Contrato de preparação](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7284558042)

## Arquitetura e contratos disponíveis na base

O processador é um monólito modular com portas e adaptadores. PostgreSQL é a fonte de verdade. Os valores monetários usam centavos em `bigint` e strings decimais na API. A persistência serializa a atualização por wallet, usa `READ COMMITTED` com `FOR NO KEY UPDATE` e relê o estado protegido. A identidade persistente é limitada ao provedor e o replay retorna o resultado inicial. Inbox/outbox transacionais e jobs de referência persistentes sustentam o processamento SQS pelo menos uma vez. Deduplicação no broker e no consumidor têm responsabilidades distintas. Consulte [arquitetura](../ARCHITECTURE.md), [ADRs](adr/), [contratos HTTP/SQS](COMMUNICATION-CONTRACTS.md) e [observabilidade](VERIFICATION-OBSERVABILITY.md).

BRL é operacional e OPENING é interno. Autenticação via IdP é uma extensão futura. Double-entry, OpenTelemetry, dashboard e carga ficam após o aceite obrigatório. As evidências esperadas cobrem PostgreSQL e LocalStack reais no ambiente aprovado.

## Execução futura, após os gates da missão

Em host Linux exclusivo aprovado, confira Bun 1.4.5, Bash, Python 3.10 ou superior com `/proc` acessível, GNU coreutils, OpenSSL, curl e Docker/Compose. Confira os digests e a arquitetura nativa das imagens fixadas em `compose.yaml` e `tests/integration/messaging/compose.yaml` (PostgreSQL 16.14 e LocalStack 4.8.1). O lockfile fixa TypeScript 5.9.3, NestJS 11.1.6, MikroORM 6.6.2, Knex 3.1.0, pg 8.16.3 e AWS SDK SQS 3.922.0.

Confirme o head limpo, as dependências, a autorização e seus limites. Instale com `bun install --frozen-lockfile --no-progress` apenas se a aquisição estiver aprovada. Registre as verificações estáticas e execute `bun run typecheck` e `bun run test` no head aprovado. Depois, faça o preflight VAL-R5 aplicável imediatamente antes dos estágios funcionais. Preserve o sampler, a janela passiva, os limiares e o monitor ativo previstos no contrato funcional. O operador verifica a proveniência, amostras, relógios, portas, monitoramento, orçamento e a autorização antes de iniciar.

Em uma cópia de evidência do transcript recém-concluído, acrescente exatamente uma linha `VAL-001-R5 head=<SHA> host_sha256=<hash> finished_epoch=<segundos UTC>`. Use o SHA aprovado, o SHA-256 de `/etc/machine-id` no host da execução e o instante real de conclusão observado no sampler. Preserve o transcript bruto. Fixe o digest dessa cópia e use os limites de validade e prazo da autorização funcional. O wrapper confere o hash, o head, o host, a idade e a presença de um único marcador PASS conforme os limiares existentes. Qualquer marcador FAIL impede o início.

```bash
VAL001_R5_SHA256="$preflight_sha256" \
VAL001_R5_MAX_AGE_SECONDS="$approved_preflight_age" \
VAL001_DEADLINE_UTC_EPOCH="$approved_deadline_epoch" \
VAL001_PHASE_SECONDS="$approved_phase_limits_csv" \
VAL001_TERM_GRACE_SECONDS="$approved_term_grace" \
VAL001_CLEANUP_RESERVE_SECONDS="$approved_cleanup_reserve" \
VAL001_DOCKER_SOCKET="$approved_local_docker_socket" \
bash tests/integration/val001-run.sh --execute --authorized-head "$approved_head" \
  --authorization "$approval_ref" "$val_r5_transcript"
```

Forneça cinco limites de estágio em segundos, separados por vírgulas, na ordem do wrapper. Ele chama `run-postgres.sh` (migrations 7/0/7 e integração), as 13 fases de `messaging/run-aggregate.sh`, `VAL-CONSUMERS`, `VAL-DEDUP-WINDOW` e `runtime/run.sh` com E3/E6 no fim da suíte IMP-007. A janela de deduplicação usa mais de 300 segundos após os primeiros envios e precisa de tempo adicional para setup e observações.

O supervisor reserva a limpeza final dentro do prazo global e desconta de cada limite o período de SIGTERM e um segundo para verificar a escalada. Cada estágio executa em grupo de processos próprio. Timeout, sinal recebido ou descendente remanescente interrompe o avanço. O supervisor registra o sinal, a saída observada e os descendentes. Se o grupo próprio continuar ativo após a tolerância, envia SIGKILL a esse grupo. Um descendente em outro grupo da sessão ou um inventário de processos inconclusivo torna a verificação inconclusiva e a execução falha.

O socket Unix aprovado fixa o mesmo daemon local para execução e limpeza. Cada projeto Compose entra no registro privado após inventário vazio e antes do primeiro `up`. Dentro da reserva, o wrapper consulta apenas as labels desses projetos, tenta `down --volumes` se houver resíduos e torna a consultar containers, volumes e redes. Timeout, falha do estágio, reparo de resíduo ou limpeza incerta produzem saída de falha. Preserve o transcript com os projetos registrados, sinais, saídas e inventário, e reconcilie eventual resíduo no mesmo daemon antes de reexecutar. [Mapa de evidências](VAL-001-EVIDENCE.md)

## Exemplos contratuais com resultado esperado

Os exemplos estão `NOT_RUN` nesta preparação. Com a API autorizada em loopback, abra uma wallet para um player novo e use o `id` retornado como `WALLET_ID`.

```bash
curl -fsS -X POST http://127.0.0.1:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
curl -fsS -X POST http://127.0.0.1:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: provider-a:bet-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"bet-1","playerId":"player-1","walletId":"WALLET_ID","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

Espera-se `200 PROCESSED` com `75.00` e replay do snapshot original ao repetir o mesmo corpo e chave. Consulte `GET /wallets/WALLET_ID`, `GET /wallets/WALLET_ID/ledger?limit=50`, `GET /wagering/transactions/TRANSACTION_ID`, `GET /providers/provider-a/wagering/transactions/bet-1` e `POST /wallets/WALLET_ID/reconciliation`.

Para SQS, use o SDK instalado com endpoint do projeto próprio em loopback, região `us-east-1`, credenciais de fixture `test/test`, `GetQueueUrlCommand` e `SendMessageCommand` como em `tests/integration/messaging/broker.ts`. A fila de entrada é `wager-transactions.fifo`. Envie o envelope UTF-8 mostrado abaixo, substituindo `WALLET_ID` antes de calcular `SHA256(corpo UTF-8 exato)` para `MessageDeduplicationId`. Use `wallet:SHA256(walletId)` como `MessageGroupId` e preserve os bytes no retry. A topologia padrão usa 60 s de visibilidade e redrive nativo à `wager-transactions-dlq.fifo` após cinco recebimentos. `wager-events.fifo` usa `SHA256(eventId)` para dedup. As filas usam IDs explícitos de deduplicação.

```json
{"messageId":"msg-2","type":"WagerTransactionRequested","occurredAt":"2026-11-30T00:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"bet-2","idempotencyKey":"provider-a:bet-2","playerId":"player-1","walletId":"WALLET_ID","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"10.00","currency":"BRL"}}}
```

Salve o corpo UTF-8 com o ID real em um arquivo local de demonstração. Use em `broker` o binding do LocalStack do mesmo projeto, no formato `127.0.0.1:porta`.

```bash
JUNGLE_SQS_ENDPOINT="http://$broker" VAL001_EXAMPLE_ENVELOPE="$envelope_file" bun - <<'TS'
import { createHash } from "node:crypto";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
const endpoint = process.env.JUNGLE_SQS_ENDPOINT!;
if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(endpoint)) throw new Error("Expected owned loopback endpoint");
const client = new SQSClient({ endpoint, region: "us-east-1", useQueueUrlAsEndpoint: false,
  credentials: { accessKeyId: "test", secretAccessKey: "test" } });
const digest = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");
const body = await Bun.file(process.env.VAL001_EXAMPLE_ENVELOPE!).text();
const { walletId } = JSON.parse(body).data;
try {
  const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName: "wager-transactions.fifo" }));
  if (!QueueUrl || new URL(QueueUrl).origin !== endpoint) throw new Error("Unexpected queue endpoint");
  const result = await client.send(new SendMessageCommand({ QueueUrl, MessageBody: body,
    MessageGroupId: "wallet:" + digest(walletId), MessageDeduplicationId: digest(body) }));
  console.log(result.MessageId);
} finally {
  client.destroy();
}
TS
```

Após o ACK do consumidor para o segundo BET, espera-se `PROCESSED` na consulta por `bet-2` e saldo BRL 65,00 se a wallet recebeu apenas os dois BETs do exemplo. O ID da mensagem confirma o envio ao broker. Consulte o resultado persistido pela API.

## Runtime IMP-007 e limpeza

Use a sequência do README para iniciar PostgreSQL e LocalStack do projeto próprio, migrar, provisionar e iniciar os quatro processos com as mesmas credenciais descartáveis. A API escuta em loopback e usa as duas rotas `GET /health/live` e `GET /health/ready`. Emita os sinais de shutdown somente aos PIDs próprios, confira as saídas e confirme containers, redes e volumes pela label `com.docker.compose.project` antes e depois de `down`. Preserve os logs sanitizados e as 16 métricas conforme as regras de observação compartilhada. A execução convencional `bun run test:runtime` mantém a suíte IMP-007. A execução integral com E3/E6 passa pelo wrapper VAL-001. [Setup local](../README.md) · [Observabilidade](VERIFICATION-OBSERVABILITY.md) · [IMP-007](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/44)
