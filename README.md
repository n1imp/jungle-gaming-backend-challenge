# jungle-gaming-backend-challenge
Distributed Wagering Processor - Jungle Gaming Technical Challenge

O processador usa um monólito modular com portas e adaptadores, PostgreSQL
como fonte de verdade e centavos em `bigint`. A atualização do saldo usa
lock por wallet e a trilha financeira passa pelo ledger. Inbox, outbox e jobs
de referência persistem o trabalho assíncrono. A entrega SQS é pelo menos uma
vez, com deduplicação durável por identidade. [Arquitetura](ARCHITECTURE.md) · [ADRs](docs/adr/) · [Contratos HTTP e SQS](docs/COMMUNICATION-CONTRACTS.md)

## Execução local

Use Bun 1.4.5, Docker com Compose e um terminal local com Bash,
`curl` e `openssl`. O setup reutiliza o PostgreSQL 16.14 e o LocalStack
4.8.1 com digests fixados nos arquivos Compose existentes. Os serviços e a
API escutam no loopback. Use somente para desenvolvimento e testes locais.

```bash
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
curl -fsS http://127.0.0.1:3000/health/live
curl -fsS http://127.0.0.1:3000/health/ready
```

Consulte as rotas health após a API publicar o endereço no log. Aguarde
`ready` retornar HTTP 200 antes de enviar os exemplos financeiros.

Cada role aceita exatamente um argumento. Também pode ser iniciada com
`bun run start ROLE` quando `JUNGLE_DB_RUNTIME_URL` e `JUNGLE_SQS_ENDPOINT`
identificarem as dependências preparadas no loopback. `JUNGLE_HTTP_PORT`
define a porta da API (3000 por padrão, 0 seleciona uma porta efêmera registrada
no log). `JUNGLE_WORKER_SLOTS` controla os slots do worker (4 por padrão,
até 4 no consumidor e publisher e até 64 no worker de referência).
`JUNGLE_SHUTDOWN_GRACE_MS` tem padrão de 45000 ms, faixa de 1 a 45000 ms.
Provisionamento e migrations são operações explícitas de setup.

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

As validações descartáveis podem ser executadas com
`bash tests/integration/run-postgres.sh`,
`bash tests/integration/messaging/run-aggregate.sh` e `bun run test:runtime`.
Execute-as em sequência em um ambiente local isolado. O emulador local
exercita a integração, o redrive e a recuperação para esta configuração.

O guia VAL-001 reúne os exemplos HTTP/SQS, os estágios de validação e a
coleta de evidências. A preparação de recuperação preserva o resultado da
execução anterior. O candidato de recuperação aguarda revisão estática
independente e autorização para execução. [Guia de entrega](docs/VAL-001-DELIVERY.md) · [Mapa de evidências](docs/VAL-001-EVIDENCE.md)
