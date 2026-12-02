# jungle-gaming-backend-challenge
Distributed Wagering Processor - Jungle Gaming Technical Challenge

O processador usa um monólito modular com portas e adaptadores, PostgreSQL
como fonte de verdade e centavos em `bigint`. A atualização do saldo usa
lock por wallet e a trilha financeira passa pelo ledger. Inbox, outbox e jobs
de referência persistem o trabalho assíncrono. A entrega SQS é pelo menos uma
vez, com deduplicação durável por identidade. [Arquitetura](ARCHITECTURE.md) · [ADRs](docs/adr/) · [Contratos HTTP e SQS](docs/COMMUNICATION-CONTRACTS.md)

## Execução local

Na raiz de um clone do repositório, use Bun 1.4.5, Docker com Compose e Bash
com `curl` e `openssl`. O setup usa PostgreSQL 16.14 e LocalStack
4.8.1 com digests fixados nos arquivos Compose existentes. Os serviços e a
API escutam no loopback. Use um projeto descartável para desenvolvimento e
testes locais. A API tem rotas financeiras e de saúde abertas. O `providerId`
identifica o namespace da transação e a configuração local não autentica o chamador.

```bash
git clone https://github.com/n1imp/jungle-gaming-backend-challenge.git
cd jungle-gaming-backend-challenge
bun install --frozen-lockfile
export JUNGLE_RUNTIME_PROJECT="jungle-imp-007-$(openssl rand -hex 8)"
export JUNGLE_DB_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export JUNGLE_DB_MIGRATOR_PASSWORD="$(openssl rand -hex 24)"
export JUNGLE_DB_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
bash scripts/local-runtime.sh up
bash scripts/local-runtime.sh migrate
bash scripts/local-runtime.sh provision
```

Use a mesma configuração do projeto nos quatro processos independentes. Rode
cada comando em um terminal com as variáveis do projeto exportadas ou inicie os
quatro no mesmo Bash para registrar seus PIDs:

```bash
JUNGLE_HTTP_PORT=3000 bash scripts/local-runtime.sh run api & api_pid=$!
JUNGLE_OBSERVE_SHARED=1 bash scripts/local-runtime.sh run sqs-consumer & consumer_pid=$!
bash scripts/local-runtime.sh run reference-worker & reference_pid=$!
JUNGLE_OBSERVE_SHARED=1 bash scripts/local-runtime.sh run outbox-publisher & publisher_pid=$!
```

Quando a API publicar o endereço no log, consulte as rotas de saúde.
Repita a consulta de readiness até receber HTTP 200.

```bash
curl -fsS http://127.0.0.1:3000/health/live
curl -fsS http://127.0.0.1:3000/health/ready
```

Cada role aceita exatamente um argumento. Também pode ser iniciada com
`bun run start ROLE` quando `JUNGLE_DB_RUNTIME_URL` e `JUNGLE_SQS_ENDPOINT`
identificarem as dependências preparadas no loopback. `JUNGLE_HTTP_PORT`
define a porta da API (3000 por padrão, 0 seleciona uma porta efêmera registrada
no log). `JUNGLE_WORKER_SLOTS` controla os slots do worker (4 por padrão,
até 4 no consumidor e publisher e até 64 no worker de referência).
`JUNGLE_SHUTDOWN_GRACE_MS` tem padrão de 45000 ms, faixa de 1 a 45000 ms.
Provisionamento e migrations são operações explícitas de setup.

## Exemplo HTTP

Use uma carteira nova. O exemplo segue o contrato e os testes de integração.
Os comandos `curl` são ilustrativos.

```bash
api=http://127.0.0.1:3000
curl -fsS -X POST "$api/wallets" -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

A abertura retorna HTTP 201, o `id` da carteira, saldo BRL 100,00 e versão 1.
Copie o `id` retornado para `wallet_id`.

```bash
wallet_id='ID_RETORNADO'
bet='{"providerId":"provider-a","externalTransactionId":"bet-1","playerId":"player-1","walletId":"'"$wallet_id"'","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
submit_bet() {
  curl -fsS -X POST "$api/wagering/transactions" \
    -H 'Content-Type: application/json' -H 'Idempotency-Key: provider-a:bet-1' \
    -d "$bet"
}
submit_bet
submit_bet
curl -fsS -X POST "$api/wallets/$wallet_id/reconciliation"
```

As duas apostas retornam HTTP 200 e `PROCESSED`, com o mesmo
`transactionId` e `balance` de BRL 75,00. A primeira tem
`idempotentReplay: false` e a segunda tem `idempotentReplay: true`.
A reconciliação retorna HTTP 200, `storedBalance` e `calculatedBalance` de
BRL 75,00, `difference` de BRL 0,00, `consistent: true` e
`checkedEntries: 2`. Consulte `GET /wallets/{walletId}` para o saldo atual e
`GET /wallets/{walletId}/ledger?limit=50` para os lançamentos.

## Operação e limpeza

A liveness da API é independente das dependências. A readiness exige
PostgreSQL e a topologia SQS válidos e fica indisponível durante a drenagem.
Os workers registram mudanças de readiness no JSON de `runtime_state`.
Ao receber SIGTERM, a role impede ingresso novo e aguarda seu trabalho ativo
dentro da janela de grace. Se a janela expirar, a role encerra com falha e
os recibos e leases incertos permanecem sujeitos à expiração normal. As roles
são processos no host. Para um supervisor externo, reserve ao menos o grace
configurado mais 5 segundos antes de enviar um sinal forçado.

Envie SIGTERM somente aos PIDs desse projeto e aguarde todos encerrarem.
O comando `down` remove os volumes descartáveis do projeto selecionado.

```bash
kill -TERM "$api_pid" "$consumer_pid" "$reference_pid" "$publisher_pid"
for pid in "$api_pid" "$consumer_pid" "$reference_pid" "$publisher_pid"; do
  wait "$pid" || printf 'PID %s exit=%s\n' "$pid" "$?" >&2
done
bash scripts/local-runtime.sh down
```

Logs operacionais e snapshots JSON de métricas saem pelo stdout. Cada
`processSeries` identifica a série de um processo. Contadores e histogramas
são cumulativos por série e começam uma nova série após o reinício. A ausência
de um rótulo observado em um snapshot válido indica zero para contadores de
eventos, enquanto a reconciliação exige uma leitura concluída para ter amostra.
Contagens exatas usam strings decimais. O histograma usa tempo monotônico e
buckets cumulativos em segundos (0,005; 0,025; 0,1; 0,25; 1; 2,5; 5; 10; 30; 45).
O campo `count` inclui os valores acima do último bucket.

Habilite `JUNGLE_OBSERVE_SHARED=1` em um consumidor por broker e em um
publisher por banco. Selecione um observador lógico por fonte ao consultar,
inclusive se houver réplicas. `null` indica que a leitura da fonte falhou e
a ausência da fonte indica observador desabilitado. Um zero vem de uma leitura
válida. O gauge de DLQ usa a contagem aproximada visível do broker. Os gauges do
banco usam o relógio PostgreSQL e incluem exhausted no backlog. Os sinais
operacionais indicam backlog, atenção à retenção, exhaustion e referências
overdue ou bloqueadas. Os eventos de poison, fencing, commit incerto e
reconciliação divergente informam ocorrências por processo.

## Verificação local

| Comando | Cobertura |
|---|---|
| `bun run typecheck` | TypeScript strict, sem gerar arquivos |
| `bun run test` | Suíte unitária |
| `bun run test:integration` | Integração PostgreSQL, incluindo migrations, concorrência e HTTP |
| `bash tests/integration/messaging/run-aggregate.sh` | Integração com PostgreSQL e LocalStack, incluindo redelivery e DLQ |
| `bun run test:runtime` | Integração dos quatro processos, health, falhas e recuperação |

Execute as integrações em sequência em um ambiente local isolado. A cobertura
SQS se aplica à topologia e à versão do emulador fixadas no projeto.
[Matriz de aceitação](docs/ACCEPTANCE-MATRIX.md) · [Guia VAL-001 histórico](docs/VAL-001-DELIVERY.md)
