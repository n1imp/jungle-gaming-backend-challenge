# Jungle Gaming · Distributed Wagering Processor

O backend do desafio técnico processa apostas e seus efeitos sobre carteiras
em BRL por HTTP e SQS. A API abre e consulta carteiras, recebe BET, WIN, LOSS,
REFUND e ROLLBACK, consulta transações e expõe ledger e reconciliação. Um worker
retoma reversões com referência pendente.

A aplicação é um monólito modular com portas e adaptadores, em Bun 1.4.5,
TypeScript strict e NestJS. Usa MikroORM e PostgreSQL como fonte de verdade,
e LocalStack para SQS no ambiente local.

- **Valoração:** Money usa centavos em `bigint`, persistidos como `NUMERIC`
  e representados no wire por strings decimais com duas casas.
- **Consistência:** lock por carteira serializa escritas. Saldo, ledger
  imutável e registros duráveis aplicáveis são gravados atomicamente. A
  reconciliação compara o saldo materializado com o ledger e sinaliza diferenças.
- **Replay e entrega:** a identidade persistente por provider preserva o
  resultado inicial sem repetir o efeito financeiro. SQS entrega pelo menos
  uma vez. Inbox, outbox e jobs persistem o trabalho, com ack após commit
  e possibilidade de redelivery.

[Arquitetura](ARCHITECTURE.md) · [ADRs](docs/adr/) · [Contratos HTTP e SQS](docs/COMMUNICATION-CONTRACTS.md) · [Regras de domínio](docs/DOMAIN-RULES.md) · [Matriz de aceitação](docs/ACCEPTANCE-MATRIX.md)

## Quickstart local

Use Bun 1.4.5, Bash, Docker com daemon acessível e Compose, `curl` e
`openssl`. Reserve as portas loopback 3000 (API), 15432 (PostgreSQL) e
14566 (LocalStack). Em WSL, confira também a disponibilidade no Windows.
Se precisar trocar portas, ajuste as variáveis abaixo antes de iniciar.
Use um clone e um projeto Compose descartáveis.

Na raiz do clone, rode os blocos na mesma sessão Bash para manter as
variáveis e os PIDs. O script usa PostgreSQL 16.14 e LocalStack 4.8.1 pelos
digests fixados nos Compose de [PostgreSQL](compose.yaml) e
[LocalStack](tests/integration/messaging/compose.yaml).
`up` baixa pelo digest somente as imagens ausentes. Migrations e
provisionamento das filas são etapas explícitas.

A partir da raiz, aponte `NODE_PATH` para o `node_modules` do clone. Isso
mantém a checagem de versões do MikroORM nos pacotes fixados, inclusive
quando o nome do diretório do clone contém um ponto.

```bash
bun install --frozen-lockfile
export NODE_PATH="$PWD/node_modules"
export JUNGLE_RUNTIME_PROJECT="jungle-imp-007-$(openssl rand -hex 8)"
export JUNGLE_DB_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export JUNGLE_DB_MIGRATOR_PASSWORD="$(openssl rand -hex 24)"
export JUNGLE_DB_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export JUNGLE_RUNTIME_TEST_POSTGRES_PORT=15432
export JUNGLE_RUNTIME_TEST_LOCALSTACK_PORT=14566
export JUNGLE_HTTP_PORT=3000
bash scripts/local-runtime.sh up
bash scripts/local-runtime.sh migrate
bash scripts/local-runtime.sh provision
```

Inicie as quatro roles independentes. A API só fica ready quando PostgreSQL
e a topologia SQS estão disponíveis. A liveness reflete o processo da API.

```bash
bash scripts/local-runtime.sh run api & api_pid=$!
JUNGLE_OBSERVE_SHARED=1 bash scripts/local-runtime.sh run sqs-consumer & consumer_pid=$!
bash scripts/local-runtime.sh run reference-worker & reference_pid=$!
JUNGLE_OBSERVE_SHARED=1 bash scripts/local-runtime.sh run outbox-publisher & publisher_pid=$!

api="http://127.0.0.1:$JUNGLE_HTTP_PORT"
ready_deadline=$((SECONDS + 30))
until ready=$(curl -fsS --max-time 1 -w '\nHTTP %{http_code}\n' "$api/health/ready" 2>/dev/null); do
  if (( SECONDS >= ready_deadline )); then
    printf 'Readiness indisponível; confira os logs e execute a limpeza.\n' >&2
    break
  fi
  sleep 1
done
printf '%s\n' "$ready"
curl -fsS --max-time 5 -w '\nHTTP %{http_code}\n' "$api/health/live"
```

Prossiga para a demonstração após HTTP 200 nas duas rotas de saúde.
Cada role também pode ser iniciada com `bun run start ROLE` e os
endpoints preparados em `JUNGLE_DB_RUNTIME_URL` e `JUNGLE_SQS_ENDPOINT`.

## Demonstração HTTP

Abra uma carteira com BRL 100,00, debite BRL 25,00 e reenvie o mesmo corpo
com a mesma `Idempotency-Key`. O exemplo imprime o código e o JSON de
cada resposta.

```bash
request() {
  local expected=$1 response status
  shift
  response=$(curl -fsS --max-time 5 -w $'\n%{http_code}' "$@") || return
  status=${response##*$'\n'}
  printf 'HTTP %s\n' "$status" >&2
  [[ $status == "$expected" ]] || return 1
  printf '%s\n' "${response%$'\n'*}"
}

wallet=$(request 201 -X POST "$api/wallets" -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}')
printf '%s\n' "$wallet"
wallet_id=$(printf '%s\n' "$wallet" | bun -e 'console.log((await new Response(Bun.stdin.stream()).json()).id)')

bet='{"providerId":"provider-a","externalTransactionId":"bet-1","playerId":"player-1","walletId":"'"$wallet_id"'","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
submit_bet() {
  request 200 -X POST "$api/wagering/transactions" \
    -H 'Content-Type: application/json' -H 'Idempotency-Key: provider-a:bet-1' \
    -d "$bet"
}
submit_bet
submit_bet
request 200 -X POST "$api/wallets/$wallet_id/reconciliation"
request 200 "$api/wallets/$wallet_id"
request 200 "$api/wallets/$wallet_id/ledger?limit=50"
```

| Chamada | Resultado esperado |
|---|---|
| Criar carteira | HTTP 201, BRL 100,00, versão 1 |
| BET e replay | HTTP 200 nos dois POSTs, `PROCESSED`, mesmo `transactionId`, BRL 75,00 e `idempotentReplay` de `false` para `true` |
| Reconciliar | HTTP 200, `storedBalance` e `calculatedBalance` de BRL 75,00, `difference` de BRL 0,00, `consistent: true`, `checkedEntries: 2` |
| Consultar carteira e ledger | HTTP 200 nas duas consultas, carteira na versão 2 com BRL 75,00 e dois lançamentos, um crédito de abertura e um débito da BET |

## Encerramento

Envie SIGTERM aos quatro PIDs iniciados nesta sessão. As roles param
o ingresso e drenam trabalho ativo. `JUNGLE_SHUTDOWN_GRACE_MS` controla
a janela (45000 ms por padrão, de 1 a 45000 ms). Em um supervisor externo,
reserve pelo menos a janela configurada mais 5 segundos antes de um sinal
forçado. Após os processos saírem, `down` remove os recursos e volumes do
projeto descartável selecionado.

```bash
kill -TERM "$api_pid" "$consumer_pid" "$reference_pid" "$publisher_pid"
for pid in "$api_pid" "$consumer_pid" "$reference_pid" "$publisher_pid"; do
  wait "$pid" || printf 'PID %s exit=%s\n' "$pid" "$?" >&2
done
bash scripts/local-runtime.sh down
```

Os processos escrevem logs e snapshots JSON de métricas no stdout. Use
`JUNGLE_OBSERVE_SHARED=1` em um consumidor por broker e em um publisher
por banco. Os snapshots são cumulativos por `processSeries`. A interpretação
dos sinais e as condições de readiness estão no
[guia de observabilidade](docs/VERIFICATION-OBSERVABILITY.md).

## Verificação e limites

| Comando | Cobertura |
|---|---|
| `bun run typecheck` | TypeScript strict, sem gerar arquivos |
| `bun run test` | Suíte unitária |
| `bun run test:integration` | Integração PostgreSQL, incluindo migrations, concorrência e HTTP |
| `bash tests/integration/messaging/run-aggregate.sh` | Integração com PostgreSQL e LocalStack, incluindo redelivery e DLQ |
| `bun run test:runtime` | Integração dos quatro processos, health, falhas e recuperação |

Rode as integrações em sequência, em ambiente isolado. O runner de runtime
usa Python 3 para selecionar portas quando elas não são fornecidas. Ele
inicia as dependências com `--pull never`. Antes de rodá-lo, confirme que as
duas imagens pelos digests dos arquivos Compose já estão no daemon. Use
portas distintas e livres para PostgreSQL e LocalStack.

A tabela da demonstração descreve o comportamento esperado. O aceite
funcional registrado, com a proveniência de cada verificação, consta na
[matriz canônica](docs/ACCEPTANCE-MATRIX.md) e no
[parecer pós-integração da DEL-001](https://github.com/n1imp/jungle-gaming-backend-challenge/pull/46#issuecomment-7352321262).
O [guia VAL-001](docs/VAL-001-DELIVERY.md) e o
[registro de evidências VAL-001](docs/VAL-001-EVIDENCE.md) preservam etapas
históricas.

As rotas financeiras e de saúde são abertas. `providerId` delimita a
identidade da transação. A configuração local destina-se a desenvolvimento
e avaliação em loopback, sem autenticação de produção. Os resultados SQS
e os tempos observados se limitam à topologia, à versão do emulador e à
janela de cada execução. O lock pode aumentar a espera em uma carteira
com alta contenção.
