# VAL-001 — mapa e registro de evidências (histórico)

> **Registro histórico.** Recorte da preparação e da recuperação de 30 de novembro de 2026, sobre a base IMP-007 integrada `9f13ec208be3e8f23bc7036e3b3a0134e79f9fac`.
> As falhas, os estados `NOT_RUN` e os comandos futuros pertencem às etapas
> descritas abaixo. O aceite consolidado na base
> `7b280f19f9412643e4efc191354f524ee6a09146` está na
> [matriz canônica](ACCEPTANCE-MATRIX.md) e no
> [parecer pós-integração da DEL-001 de 2 de dezembro de 2026](https://github.com/n1imp/jungle-gaming-backend-challenge/pull/46#issuecomment-7352321262).
> Para a execução local de avaliação, use o [quickstart](../README.md#quickstart-local).

Preparação estática `VAL-001-FINAL-PREP-R1` sobre a base IMP-007 integrada `9f13ec208be3e8f23bc7036e3b3a0134e79f9fac`. Os 74 IDs abaixo seguem as atribuições de PLN-001, com 40 primários da VAL, incluindo oito cenários §13 e oito critérios eliminatórios. Nomes curtos de testes referem-se a arquivos em `tests/unit` ou `tests/integration`. Nomes em maiúsculas também identificam fases do harness de mensageria. Cada rota indica onde coletar evidência. As oito rubricas constam na matriz. [Contrato da preparação](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7284558042) · [Matriz canônica](ACCEPTANCE-MATRIX.md)

- **E1/E6** — C1–C3, concorrência PostgreSQL, replay e oráculo SQL independente. A divergência intencional usa uma wallet descartável e verifica detecção sem reparo.
- **E2** — `VAL-CONSUMERS` observa processos e sessões PostgreSQL antes de liberar COMMIT. Uma segunda disputa usa grupos e envelopes distintos para a mesma identidade de negócio.
- **E4** — `VAL-DEDUP-WINDOW` usa projeto descartável próprio, os atributos nativos das duas filas e relógio monotônico. O teste de janela é complementar a `TECH-D01`, que verifica redelivery natural após expiração de visibilidade.
- **E5** — As suítes existentes cobrem pending, ausência, escopo, continuidade e precedência. O acréscimo cobre os pares restantes de tipo de referência nos três limites do timestamp persistido, com observação após o prazo.
- **E3** — A etapa aguarda quatro roles prontas e mantém o worker de referência e o publisher antes do primeiro claim. O WIN dependente recebe HTTP 202. A fixture do consumidor vincula a entrega do WIN à tentativa de ACK pela identidade do broker e pela impressão digital do recibo. A barreira impede permanentemente o envio de `DeleteMessage`. O pai verifica o inbox confirmado por SQL, o PID próprio e a barreira antes do prazo de SIGKILL. Um BET do mesmo grupo permanece no broker. Esperam-se referência pendente e três eventos outbox ainda sem publicação. Após confirmar que o consumidor terminou por SIGKILL, as quatro roles reiniciam sobre o mesmo estado. A redelivery natural do WIN deve ter o mesmo ID do broker, recibo diferente, contagem 2 e ACK confirmado. A evidência registra a troca do recibo sem divulgar seu valor. O BET é recebido uma vez, o job termina com o prazo original, o POST replay devolve o HTTP 202 inicial e os GETs retornam PROCESSED com BRL 105,00.
- **E6 final** — Após os ACKs e a publicação dos sete eventos esperados, reconcilia três wagers, dois registros de inbox e um job concluído em snapshot `REPEATABLE READ READ ONLY`. Depois que as quatro roles param, o oráculo independente consulta as filas de origem e eventos. Uma entrega duplicada ou inesperada reprova a etapa. Eventos legados são identificados pelo ID e conteúdo do outbox conhecido. Três amostras limpas consecutivas dentro da observação limitada combinam recepções diretas vazias e atributos aproximados em zero para mensagens visíveis, em voo e atrasadas. A reconciliação SQL deve permanecer idêntica, com OPENING +10000, BET −1000 e WIN +1500 em centavos, versão 3 e saldo 10500. A divergência deliberada do IMP-007 continua detectada sem reparo em 6001 contra 6000 reconstruído. A evidência se limita à fixture e à janela observada.

Os registros IMP-007 de 177 testes unitários, 116 casos PostgreSQL, 13 fases de mensageria e runtime pertencem a heads históricos. A fase histórica `C8` do runner de mensageria cobre timeout de lock. §13-C8 exige restart e reconciliação final. [Plano e histórico](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7272409927) · [Integração IMP-007](https://github.com/n1imp/jungle-gaming-backend-challenge/pull/45#issuecomment-7284192802)

## Histórico da tentativa final e preparação da recuperação

No candidato anterior `d6c28815f28f9a5f6678ccfba7237e36fb1a4de9`, o executor registrou 53 PASS, 18 PARTIAL e 3 NOT_RUN para 74 IDs. As 13 fases legadas passaram, incluindo TECH-D01 com redelivery natural em 62,041 s. A primeira falha foi `VAL-DEDUP-WINDOW`, saída 1, após entrega de origem e inbox ACK/PROCESSED. A consulta usou o ID interno da transação na coluna de agregado da wallet. O primeiro envio de evento, os reenvios além de 300 s, o oráculo SQLite e E3/E6 ficaram sem execução. A linha da fixture no predicado corrigido ficou sem leitura dinâmica antes da limpeza. O pacote histórico e sua atribuição permanecem vinculados ao candidato anterior. [Parecer e contrato REC-A01–A06](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/29#issuecomment-7287870961)

No candidato de recuperação, os registros funcionais do novo head seguem `NOT_RUN` e o Regression Guard permanece `PARTIAL`. O inventário do outbox seleciona por transação e inclui linhas vinculadas à wallet ou à causa para que anomalias de tipo, agregado ou cardinalidade apareçam. O teste seleciona o tipo processado dentro desse inventário, confere os campos do envelope, identidade e roteamento, e compara as linhas depois do replay. A espera monotônica e os oráculos de inbox, SQL financeiro e SQLite são os mesmos da tentativa anterior.

O pacote privado de recuperação contém a matriz de impacto completa com os 74 IDs e o índice de estágios. Ele reflete as fontes preservadas, os registros do head anterior e as lacunas que ainda exigem observação. A aceitação do reúso de TECH-D01 natural, das 13 fases, dos testes originais e completos, do ciclo 7/0/7 e de `VAL-CONSUMERS` cabe à revisão independente.

## Modelo de registro por verificação

Registre a execução futura autorizada por ID e por comando. Guarde evidência sanitizada, sem credenciais, recibos brutos ou payloads sensíveis.

| Campo | Informação a registrar |
|---|---|
| Identidade | IDs de aceite, cenário/fase, autorização, base, head, tree e branch |
| Execução | Comando exato, código de saída, início/fim UTC, resultado esperado, observado e `PASS`, `FAIL`, `NOT_RUN` ou `UNKNOWN` |
| Ambiente | SO/arquitetura, versões de ferramentas, dependências e digests de imagens, identidade e SHA-256 do VAL-R5 aplicável |
| Observações | Relógios monotônico e PostgreSQL, sobreposição, PIDs e sessões, identidades sanitizadas, disposições e redelivery observados no broker |
| Oráculos | Consultas SQL independentes, consistência da carteira/ledger e contagens de wagers, inbox, outbox e jobs, IDs de eventos, divergências e limites |
| Limpeza | Projeto e PIDs próprios, inventários inicial/final, comandos e saídas de limpeza, resíduos ou dívidas, referências e SHA-256 dos artefatos sanitizados |

## Rastreabilidade dos critérios

| ID | Missão primária | Rota de evidência | Funcional |
|---|---|---|---|
| STK-01 | TECH | package.json, tsconfig.json, compose.yaml, messaging/compose.yaml; TECH-001 Issue30 | NOT_RUN |
| STK-02 | TECH | run-postgres.sh, schema, ARCHITECTURE Q-11 | NOT_RUN |
| DOM-01 | IMP1 | money, wallet-ledger, wager-transaction, domain imports | NOT_RUN |
| FIN-01 | IMP1 | money, postgres-values, schema | NOT_RUN |
| FIN-02 | IMP2 | open-wallet, schema, unit-of-work, financial-engine | NOT_RUN |
| FIN-03 | IMP2 | wallet-ledger, schema, open-wallet, reads | NOT_RUN |
| FIN-04 | IMP2 | schema, postgres-values | NOT_RUN |
| TX-01 | IMP2 | open-wallet, http-contract, CROSS | NOT_RUN |
| TX-02 | IMP1 | wager-transaction, schema | NOT_RUN |
| TX-03 | IMP3 | financial-engine, http-contract | NOT_RUN |
| TX-04 | IMP3 | reversal-policy, financial-engine, reference-worker | NOT_RUN |
| TX-05 | IMP3 | reference-policy, reversal-policy, financial-engine, reference-worker | NOT_RUN |
| TX-06 | IMP4 | reference-worker, reference-timing, reference-scheduler | NOT_RUN |
| TX-07 | IMP3 | financial-engine, http-contract | NOT_RUN |
| CON-01 | VAL | `VAL-CONSUMERS` e C3 | NOT_RUN |
| CON-02 | VAL | `val001-financial.test.ts` | NOT_RUN |
| IDE-01 | IMP3 | wager-command, financial-engine, http-contract, sqs-envelope | NOT_RUN |
| IDE-02 | IMP3 | financial-engine, http-contract, CROSS, E3 | NOT_RUN |
| API-01 | IMP5 | http-contract, reads | NOT_RUN |
| API-02 | IMP5 | http-contract | NOT_RUN |
| API-03 | IMP5 | http-contract, http-projections, strict-json | NOT_RUN |
| API-04 | IMP5 | reads, http-contract, runtime IMP-007, E3/E6 | NOT_RUN |
| API-05 | IMP7 | runtime IMP-007 | NOT_RUN |
| MSG-01 | IMP6 | broker, CROSS, sqs-envelope, local-sqs, RECOVERY-EXAMPLES (BET válido e redrive de provider inválido) | NOT_RUN |
| MSG-02 | IMP6 | `TECH-D01`, `INBOX`, `CONSUMERS`, `ACK-FAILURE`, `OUTAGE`, `R2-RECOVERY`, `R2-HEARTBEAT`, `VAL-DEDUP-WINDOW` | NOT_RUN |
| MSG-03 | IMP7 | CONSUMERS, runtime IMP-007, E3 | NOT_RUN |
| MSG-04 | IMP3 | unit-of-work, open-wallet, INBOX, CONSUMERS | NOT_RUN |
| MSG-05 | IMP6 | `PUBLISHERS`, `REARM`, `CLAIM`, `SEND-MARK`, `VAL-DEDUP-WINDOW` | NOT_RUN |
| EVT-01 | IMP3 | integration-events, financial-engine, open-wallet | NOT_RUN |
| EVT-02 | IMP3 | integration-event-hierarchy, integration-events, financial-engine | NOT_RUN |
| OBS-01 | IMP7 | runtime IMP-007 | NOT_RUN |
| OBS-02 | IMP7 | runtime IMP-007 | NOT_RUN |
| TST-01 | IMP3 | money, wallet-ledger, wager-transaction, reference-policy, reversal-policy, wager-command | NOT_RUN |
| TST-02 | VAL | val001-run.sh, run-postgres.sh, messaging/run-aggregate.sh, runtime/run.sh | NOT_RUN |
| TST-03 | VAL | financial-engine, unit-of-work, CONSUMERS | NOT_RUN |
| TST-04 | VAL | CONSUMERS, PUBLISHERS, reference-worker, runtime IMP-007, E3–E5 | NOT_RUN |
| TST-05 | VAL | `val001-oracle.ts`, E1/E6 e E3/E6 no runtime final | NOT_RUN |
| DOC-01 | VAL | README.md, VAL-001-DELIVERY.md, RECOVERY-EXAMPLES (nove rotas, FIFO e lifecycle) | NOT_RUN |
| SCP-01 | IMP1 | money, wallet-ledger, schema | NOT_RUN |
| SCP-02 | IMP5 | http-contract, ARCHITECTURE, HTTP adapter, RECOVERY-EXAMPLES | NOT_RUN |
| SCP-03 | VAL | PLN-D07, README limitations | NOT_RUN |
| SCP-04 | TECH | Issue30 Q-11, ARCHITECTURE, compose, schema/unit-of-work | NOT_RUN |
| §13-C1 | VAL | `val001-financial.test.ts`, E1/E6 | NOT_RUN |
| §13-C2 | VAL | `val001-financial.test.ts`, E1/E6 | NOT_RUN |
| §13-C3 | VAL | `val001-financial.test.ts`, E1/E6 | NOT_RUN |
| §13-C4 | VAL | `VAL-CONSUMERS`, E2/E6 | NOT_RUN |
| §13-C5 | VAL | `CONSUMERS`, `TECH-D01`, `ACK-FAILURE` | NOT_RUN |
| §13-C6 | VAL | `PUBLISHERS`, `REARM`, `CLAIM`, `SEND-MARK`, `VAL-DEDUP-WINDOW` | NOT_RUN |
| §13-C7 | VAL | `reference-worker.test.ts`, `CROSS`, E5 | NOT_RUN |
| §13-C8 | VAL | E3/E6 em runtime/acceptance.ts, via val001-run.sh | NOT_RUN |
| ELIM-01 | VAL | money, postgres-values, schema, domain/source review | NOT_RUN |
| ELIM-02 | VAL | C2, schema | NOT_RUN |
| ELIM-03 | VAL | C1,C5,C6,C7 | NOT_RUN |
| ELIM-04 | VAL | financial-engine, http-contract, §13-C8 (restart sobre estado durável e reconciliação independente) | NOT_RUN |
| ELIM-05 | VAL | CONSUMERS, `VAL-CONSUMERS` | NOT_RUN |
| ELIM-06 | VAL | INBOX, CONSUMERS, open-wallet | NOT_RUN |
| ELIM-07 | VAL | schema, reads, wallet-ledger, E6 | NOT_RUN |
| ELIM-08 | VAL | Compose, runners PostgreSQL, mensageria e runtime | NOT_RUN |
| TL-A1 | VAL | open-wallet, schema, wallet-ledger | NOT_RUN |
| TL-A2 | VAL | money, reversal-policy, financial-engine | NOT_RUN |
| TL-A3 | VAL | financial-engine, http-contract, CROSS | NOT_RUN |
| TL-A4 | VAL | C1–C8 | NOT_RUN |
| TL-A5 | VAL | agregado de mensageria, reference-worker, runtime IMP-007, E3–E5 | NOT_RUN |
| TL-A6 | VAL | reads, http-contract, runtime IMP-007, E6 | NOT_RUN |
| BR-A1 | VAL | money, postgres-values | NOT_RUN |
| BR-A2 | VAL | wager-transaction, financial-engine, http-contract | NOT_RUN |
| BR-A3 | VAL | wallet-ledger, open-wallet, financial-engine | NOT_RUN |
| BR-A4 | VAL | reference-policy, reference-worker | NOT_RUN |
| BR-A5 | VAL | reversal-policy, financial-engine, reference-worker | NOT_RUN |
| BR-A6 | VAL | wager-transaction, financial-recovery, reference-worker, INBOX | NOT_RUN |
| BR-A7 | VAL | strict-json, http-contract, sqs-envelope | NOT_RUN |
| BR-A8 | VAL | http-contract, http-projections | NOT_RUN |
| BR-A9 | VAL | open-wallet, wallet-ledger, http-contract, CROSS | NOT_RUN |
| BR-A10 | VAL | schema, financial-recovery, C1–C8 | NOT_RUN |
