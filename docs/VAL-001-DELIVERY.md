# VAL-001 — guia suplementar de entrega (histórico)

> **Registro histórico.** Recorte de 30 de novembro de 2026, vinculado ao contrato de recuperação e à base IMP-007 integrada `9f13ec208be3e8f23bc7036e3b3a0134e79f9fac`.
> As falhas, os estados `NOT_RUN` e os comandos futuros pertencem às etapas
> descritas abaixo. O aceite consolidado na base
> `7b280f19f9412643e4efc191354f524ee6a09146` está na
> [matriz canônica](ACCEPTANCE-MATRIX.md) e no
> [parecer pós-integração da DEL-001 de 2 de dezembro de 2026](https://github.com/n1imp/jungle-gaming-backend-challenge/pull/46#issuecomment-7352321262).
> Para a execução local de avaliação, use o [quickstart](../README.md#quickstart-local).

Preparação estática `VAL-001-FINAL-RECOVERY-R1` sobre a IMP-007 integrada. No candidato anterior, TECH-D01 natural passou em 62,041 s e a etapa de deduplicação falhou antes do primeiro envio de evento. A janela real das duas filas e E3/E6 seguem **NOT_RUN** no candidato de recuperação. A execução requer revisão independente, nova autorização de runtime vinculada ao contrato e ambiente aprovado. [Contrato de recuperação](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7287870961)

## Arquitetura e contratos disponíveis na base

O processador é um monólito modular com portas e adaptadores. PostgreSQL é a fonte de verdade. Os valores monetários usam centavos em `bigint` e strings decimais na API. A persistência serializa a atualização por wallet, usa `READ COMMITTED` com `FOR NO KEY UPDATE` e relê o estado protegido. A identidade persistente é limitada ao provedor e o replay retorna o resultado inicial. Inbox/outbox transacionais e jobs de referência persistentes sustentam o processamento SQS pelo menos uma vez. Deduplicação no broker e no consumidor têm responsabilidades distintas. Consulte [arquitetura](../ARCHITECTURE.md), [ADRs](adr/), [contratos HTTP/SQS](COMMUNICATION-CONTRACTS.md) e [observabilidade](VERIFICATION-OBSERVABILITY.md).

BRL é operacional e OPENING é interno. Autenticação via IdP é uma extensão futura. Double-entry, OpenTelemetry, dashboard e carga ficam após o aceite obrigatório. As evidências esperadas cobrem PostgreSQL e LocalStack reais no ambiente aprovado.

## Execução futura, após os gates da missão

Em host Linux exclusivo aprovado, confira Bun 1.4.5, Bash, Python 3.10 ou superior com `/proc` acessível, GNU coreutils, OpenSSL, curl e Docker/Compose. Confira os digests e a arquitetura nativa das imagens fixadas em `compose.yaml` e `tests/integration/messaging/compose.yaml` (PostgreSQL 16.14 e LocalStack 4.8.1). O lockfile fixa TypeScript 5.9.3, NestJS 11.1.6, MikroORM 6.6.2, Knex 3.1.0, pg 8.16.3 e AWS SDK SQS 3.922.0.

Confirme o head limpo, as dependências existentes, o lockfile, a autorização e seus limites. A preparação estática usa somente o compilador já disponível. Em eventual execução seletiva, aplique os gates autorizados de setup offline e reúso das evidências de regressão. Faça o preflight VAL-R5 imediatamente antes dos estágios autorizados. Preserve o sampler, a janela passiva, os limiares, o monitor ativo, o baseline de inventário e as verificações de portas antes da execução e no encerramento.

Em uma cópia de evidência do transcript recém-concluído, acrescente exatamente uma linha `VAL-001-R5 head=<SHA> host_sha256=<hash> finished_epoch=<segundos UTC>`. Use o SHA aprovado, o SHA-256 de `/etc/machine-id` no host da execução e o instante real de conclusão observado no sampler. Preserve o transcript bruto. Fixe o digest dessa cópia e use os limites de validade e prazo da autorização funcional. O wrapper confere o hash, o head, o host, a idade e a presença de um único marcador PASS conforme os limiares existentes. Qualquer marcador FAIL impede o início.

O exemplo abaixo descreve a interface interna do supervisor integral. Em execução sob o contrato VAL-001, o adaptador de monitoramento revisado deve chamar o supervisor com os parâmetros fixados na autorização.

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

O perfil de recuperação aceita somente a sequência explícita `--stages VAL-DEDUP-WINDOW,FINAL-RUNTIME,RECOVERY-EXAMPLES` imediatamente antes do transcript. Forneça três limites na ordem selecionada. Os estágios usam projetos descartáveis próprios. O primeiro migra 7/0/7 e provisiona filas vazias. O segundo mantém a suíte IMP-007 e E3/E6. O terceiro reproduz os exemplos e o controle negativo em um projeto independente, com a mesma sequência de migration e provisionamento do runner de runtime. A seleção exige o par 24071/24072, confere cada binding retornado pelo Compose e exige idade máxima de 120 s para o VAL-R5. A execução seletiva depende dos hashes das suítes excluídas, do vínculo com suas evidências anteriores e da aceitação independente desse reúso.

O adaptador anterior está vinculado ao head e ao wrapper anteriores. A invocação futura precisa de uma adaptação de identidade e de seleção revisada e autorizada separadamente. O contrato de execução deve fixar a sequência, os limites e o prazo absoluto no orçamento então autorizado, com tempo reservado para cleanup, inventário e evidência. Os slots de preflight e wrapper da execução anterior foram consumidos.

O supervisor reserva a limpeza final dentro do prazo global e desconta de cada limite o período de SIGTERM e um segundo para verificar a escalada. Cada estágio executa em grupo de processos próprio. Timeout, sinal recebido ou descendente remanescente interrompe o avanço. O supervisor registra o sinal, a saída observada e os descendentes. Se o grupo próprio continuar ativo após a tolerância, envia SIGKILL a esse grupo. Um descendente em outro grupo da sessão ou um inventário de processos inconclusivo torna a verificação inconclusiva e a execução falha.

O socket Unix aprovado fixa o mesmo daemon local para execução e limpeza. Cada projeto Compose entra no registro privado após inventário vazio e antes do primeiro `up`. Dentro da reserva, o wrapper consulta apenas as labels desses projetos, tenta `down --volumes` se houver resíduos e torna a consultar containers, volumes e redes. Timeout, falha do estágio, reparo de resíduo ou limpeza incerta produzem saída de falha. Preserve o transcript com os projetos registrados, sinais, saídas e inventário. A sequência para na primeira falha e retorna para revisão independente. [Mapa de evidências](VAL-001-EVIDENCE.md)

## Exemplos contratuais com resultado esperado

Os exemplos estão `NOT_RUN` no candidato de recuperação. Use API pronta em loopback e projeto descartável novo. Abra a wallet e substitua o texto `WALLET_ID` pelo `id` retornado antes do segundo curl e antes do envio SQS.

```bash
curl -fsS -X POST http://127.0.0.1:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
curl -fsS -X POST http://127.0.0.1:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: provider-a:bet-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"bet-1","playerId":"player-1","walletId":"WALLET_ID","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

Espere HTTP 201 na abertura e HTTP 200 com `PROCESSED` e BRL 75,00 no primeiro BET. Consulte `GET /wallets/WALLET_ID`, `GET /wallets/WALLET_ID/ledger?limit=50`, `GET /wagering/transactions/TRANSACTION_ID`, `GET /providers/provider-a/wagering/transactions/bet-1` e `POST /wallets/WALLET_ID/reconciliation` com o ID retornado de cada recurso.

Para SQS, use o SDK instalado com endpoint do projeto próprio em loopback, região `us-east-1`, credenciais de fixture `test/test`, `GetQueueUrlCommand` e `SendMessageCommand` como em `tests/integration/messaging/broker.ts`. A fila de entrada é `wager-transactions.fifo`. Envie o envelope UTF-8 mostrado abaixo, substituindo `WALLET_ID` antes de calcular `SHA256(corpo UTF-8 exato)` para `MessageDeduplicationId`. Use `wallet:SHA256(walletId)` como `MessageGroupId` e preserve os bytes no retry. A topologia padrão usa 60 s de visibilidade e redrive nativo à `wager-transactions-dlq.fifo` após cinco recebimentos. `wager-events.fifo` usa `SHA256(eventId)` para dedup. As filas usam IDs explícitos de deduplicação.

```json
{"messageId":"msg-2","type":"WagerTransactionRequested","occurredAt":"2026-11-30T00:00:00.000Z","data":{"providerId":"provider-a","externalTransactionId":"bet-2","idempotencyKey":"provider-a:bet-2","playerId":"player-1","walletId":"WALLET_ID","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"10.00","currency":"BRL"}}}
```

Salve o corpo UTF-8 com o ID real em um arquivo local de demonstração, sem BOM nem nova linha final, por exemplo com `printf '%s' "$body" > "$envelope_file"`. Use em `broker` o binding do LocalStack do mesmo projeto, no formato `127.0.0.1:porta`.

```bash
JUNGLE_SQS_ENDPOINT="http://$broker" VAL001_EXAMPLE_ENVELOPE="$envelope_file" bun - <<'TS'
import { createHash } from "node:crypto";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
const endpoint = process.env.JUNGLE_SQS_ENDPOINT!;
if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(endpoint)) throw new Error("Expected owned loopback endpoint");
const client = new SQSClient({ endpoint, region: "us-east-1", maxAttempts: 1, useQueueUrlAsEndpoint: false,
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

Após o ACK do consumidor para o segundo BET, faça `GET /providers/provider-a/wagering/transactions/bet-2`. Espere `PROCESSED` e saldo BRL 65,00. Reenvie o primeiro POST HTTP com o mesmo corpo e a mesma chave. O snapshot continua mostrando BRL 75,00, com `idempotentReplay: true`. Consulte o saldo atual e a reconciliação, que verificam BRL 65,00 e três lançamentos. O ID retornado no envio confirma o aceite no broker. O inbox e a consulta por provider confirmam processamento durável.

O estágio `RECOVERY-EXAMPLES` confere o endpoint de loopback no setup do projeto descartável e reproduz as requisições HTTP com os campos e headers dos exemplos. O cliente SQS usa a mesma fila, os mesmos bytes do envelope substituído e as mesmas regras de grupo e dedup. O caso negativo adapta o segundo BET com `providerId: "provider/a"` e um novo `messageId`. Por meio do consumidor real, verifica cinco classificações `invalid_envelope`, redrive nativo com o corpo exato e snapshot SQL independente inalterado de wallet, ledger, wagers, inbox, outbox e jobs. A cobertura anterior de OPENING externo inválido continua vinculada a `CROSS`.

## Runtime IMP-007 e limpeza

Use a sequência do README para iniciar PostgreSQL e LocalStack do projeto próprio, migrar, provisionar e iniciar os quatro processos com as mesmas credenciais descartáveis. A API escuta em loopback e usa `GET /health/live` e `GET /health/ready`. Envie SIGTERM aos PIDs próprios, verifique as saídas e confira containers, redes e volumes pela label `com.docker.compose.project` antes e depois de `down`. Preserve os logs sanitizados e as 16 métricas conforme as regras de observação compartilhada. O runner de runtime usa Compose com `--pull never`, a mesma configuração e os mesmos comandos de migração, provisionamento e cleanup do README. As roles normais entram pelo mesmo `bun src/main.ts ROLE` em porta efêmera no teste. A execução convencional `bun run test:runtime` mantém a suíte IMP-007. E3/E6 e a reprodução dos exemplos ficam nos estágios autorizados do wrapper VAL-001. [Setup local](../README.md) · [Observabilidade](VERIFICATION-OBSERVABILITY.md) · [IMP-007](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/44)
