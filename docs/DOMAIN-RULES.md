# Regras de domínio — REQ-002

Esta especificação versiona as decisões de domínio aprovadas na [Issue #5](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/5). As regras identificam requisitos literais da baseline REQ-001 e interpretações do Tech Lead. Interpretações são decisões desta entrega, sujeitas à revisão do proprietário; não escolhem arquitetura física. Valores monetários e códigos abaixo são exemplos normativos para contratos e verificações futuras, não evidência de implementação.

## BR-01 — Money, moeda e formato

**Origem e rastreabilidade:** decisão para Q-05; FIN-01/02/04, IDE-01 e SCP-01. A exatidão, escala 2 e serialização decimal em string são exigências de FIN-01. A gramática estrita e o limite são interpretações desta decisão.

O contrato público representa dinheiro como string decimal não negativa, exatamente com duas casas, dígitos ASCII e sem espaços, sinal, separador de milhar, expoente ou zeros à esquerda, exceto no inteiro zero. A correspondência da gramática é integral, sem newline final:

```regex
^(0|[1-9][0-9]{0,17})\.[0-9]{2}$
```

Válidos: `"0.00"`, `"0.01"`, `"25.00"`, `"999999999999999999.99"`. Inválidos: number JSON; `"1"`, `"1.0"`, `"01.00"`, `"+1.00"`, `"-0.00"`, `"-1.00"`, `"1.001"`, `"1e2"`, NaN, Infinity ou valores com espaços. Não normalizar entradas inválidas.

O limite por valor e saldo é 18 dígitos inteiros e 2 fracionários: `999999999999999999.99`. A aritmética interna é exata, com intermediários sem perda; dinheiro não usa number/float/double, não arredonda a entrada nem satura overflow. `Money` é imutável; add/subtract/negate são exatos. A representação interna pode ser assinada dentro da magnitude, inclusive para diferenças de reconciliação; separar a factory pública não negativa das operações e do rehydrate assinados. Zero serializa como `"0.00"`, nunca `"-0.00"`. Testes devem cobrir arredondamento silencioso ausente, carry `0.01`, overflow e reconstrução exata quando somas acumuladas excedam o limite individual, com acumulador suficientemente amplo.

Currency é ISO-4217 maiúscula. O modelo aceita moedas válidas diferentes e testa pelo menos BRL/USD, sem conversão. HTTP/SQS operacional aceita somente BRL. Operações ou comparações entre moedas diferentes falham; moeda inválida/não suportada no contrato é erro de validação. O mapeamento físico/ORM não faz parte desta decisão.

**Exemplos verificáveis:** `0.01 + 0.02 = 0.03`; `0.99 + 0.01 = 1.00`; somar não modifica os operandos; valores acima do limite individual podem ser acumulados exatamente para reconciliação sem alterar o limite de um Money público.

## BR-02 — Valores e efeitos por kind

**Origem e rastreabilidade:** interpretação para Q-05; TX-01/03/04/07 e FIN-02/03. TX-01 e TX-03/04 definem os efeitos gerais; os limites de zero abaixo os tornam explícitos.

| Kind | Valor permitido | Referência | Efeito |
|---|---|---|---|
| OPENING | `> 0` internamente; abertura da wallet pode ser zero | Proibida | Crédito inicial |
| BET | `> 0` | Proibida | Débito |
| WIN | `> 0` | Opcional BET | Crédito |
| LOSS | `>= 0` | Opcional BET | Nenhum; valor é auditável |
| REFUND | `> 0` | Obrigatória BET | Crédito igual ao original |
| ROLLBACK | `> 0` | Obrigatória BET/WIN/REFUND | Inverso do lançamento original |

Zero em BET/WIN/REFUND/ROLLBACK é erro de contrato antes do aceite. LOSS zero ou positivo não move saldo. Não impor unicidade por rodada, WIN único, encerramento de rodada ou igualdade de gameId: identidade da transação e regras de referência governam. WIN/LOSS com BET válida referenciada não dependem de estado de liquidação da rodada; não existe estado de rodada nesta especificação. OPENING não é kind público.

## BR-03 — Wallet e ledger

**Origem e rastreabilidade:** FIN-02/03/04, CON-01 e API-04. Saldo não negativo, unicidade player+currency, version 1 e ledger auditável são requisitos da baseline; a semântica completa de version e atomicidade abaixo é decisão de domínio.

Wallet mantém saldo não negativo, player/currency correspondentes e unicidade por player+currency. `version=1` na abertura, inclusive quando saldo inicial é positivo. Version incrementa exatamente uma vez por mudança posterior de saldo. LOSS, pendência, rejeição, FAILED ou replay não incrementam version nem criam ledger.

Cada efeito monetário positivo em magnitude tem exatamente uma entrada de ledger correspondente, com direção, before/after e valor exato. Ledger nunca é alterado nem apagado; reversões acrescentam entradas. BET com saldo insuficiente e débito de reversão insuficiente são rejeitados com códigos distintos. Crédito que excederia o limite monetário é rejeitado sem efeito. Mutação financeira, elegibilidade de reversão e respectivos registros são atômicos e serializados na unidade `walletId`. Lock, constraints físicas e consistência de leitura serão definidos em ARC.

## BR-04 — Referências e elegibilidade

**Origem e rastreabilidade:** decisão para Q-04; TX-03/04/05/06. Resolver referências por provider e ID externo, conferir escopo e processar referências ausentes são exigências existentes; as regras por tipo/estado abaixo completam a decisão.

Quando obrigatória, referência ausente do payload é erro de contrato. Quando fornecida, resolver por `providerId + referenceExternalTransactionId`, nunca por ID interno. Não buscar nem revelar referências de outro provider. Rejeitar autorreferência e kind de alvo não permitido. Exigir mesmo provider, player, wallet, currency e round; `gameId` não acrescenta restrição. WIN e LOSS podem omitir referência; se a fornecerem, aplicar as mesmas verificações e exigir BET `PROCESSED`. BET não aceita referência. OPENING, LOSS e ROLLBACK não são alvos de reversão; só os kinds indicados na tabela BR-02 são alvos válidos. As regras de kinds formam grafo acíclico: BET não referencia; WIN/REFUND/LOSS só referenciam BET; ROLLBACK só BET/WIN/REFUND. Autorreferência é rejeitada explicitamente.

Referência ainda inexistente, ou existente em estado não terminal e tipo/escopo elegível, resulta em `PENDING_REFERENCE`, sem saldo/ledger/version, com reprocessamento agendado. Referência conhecida incompatível em tipo/escopo ou terminal `REJECTED`/`FAILED` é rejeitada definitivamente, sem aguardar TTL. Quando a referência passa a `PROCESSED` dentro do limite, revalidar tudo — inclusive reversão, saldo e prazo — e aplicar uma vez se elegível. Expiração com referência ausente resulta em `REFERENCE_NOT_FOUND`; existente que ainda não ficou `PROCESSED` resulta em `REFERENCE_NOT_PROCESSED_TIMEOUT`. Esta distinção complementa TX-06 da baseline, que cita código de referência inexistente no esgotamento sem separar o caso de referência existente ainda não processada; a Issue #5 decide os dois códigos e a especificação registra essa precisão. TTL, relógio, agendamento/backoff e coordenação inbox pertencem a Q-08/Q-12. Transação terminal não é ressuscitada.

Se a identidade externa não é encontrada para aquele provider, tratá-la como ausente sem sondagem cross-provider. Não inferir conflito de outro provider com base em identidade igual.

## BR-05 — Reversões econômicas

**Origem e rastreabilidade:** decisão para Q-01; TX-04/05/07, FIN-03/04 e CON-01. Reversão integral e kinds elegíveis são requisitos da baseline; as interações entre tipos e seu efeito líquido resolvem Q-01.

REFUND e ROLLBACK exigem valor exatamente igual ao da referência; não há reversão parcial. REFUND credita a BET. ROLLBACK inverte o lançamento real da BET/WIN/REFUND. Nunca alterar status terminal da referência, ledger original ou valor histórico.

Admite-se no máximo uma reversão `PROCESSED` por `(referenceTransactionId, kind)`. Rejeição não consome o limite; replay retorna resultado idempotente sem novo efeito (detalhes de identidade/replay permanecem Q-02/03). Comando novo, de identidade distinta, continua sujeito à elegibilidade.

Para BET, REFUND ativo e ROLLBACK direto `PROCESSED` não podem coexistir. REFUND ativo significa REFUND `PROCESSED` sem ROLLBACK `PROCESSED` sobre esse REFUND. ROLLBACK direto da BET só é elegível se não houver REFUND ativo nem ROLLBACK direto anterior. REFUND só é elegível se não houver REFUND anterior `PROCESSED` nem ROLLBACK direto `PROCESSED`. ROLLBACK de REFUND `PROCESSED` é permitido uma vez e debita o mesmo valor se houver saldo; se rejeitado, REFUND continua ativo. Após ROLLBACK do REFUND `PROCESSED`, ROLLBACK direto da BET pode ocorrer uma vez, mas novo REFUND não é permitido. ROLLBACK de ROLLBACK é proibido. ROLLBACK de WIN é permitido uma vez e não altera reversões da BET. Não criar restrições adicionais por rodada.

A regra evita devolver duas vezes a mesma aposta sem impedir reversão expressamente permitida e preserva unicidade histórica por tipo. Verificar elegibilidade e registrar reversão na mesma transação protegida pela unidade de concorrência `walletId`; constraints e mecanismos físicos são ARC-003/004.

**Exemplo base:** saldo inicial `100.00`, BET `25.00` → `75.00`; REFUND → `100.00`; ROLLBACK direto enquanto REFUND está ativo → rejeitado, `100.00`; ROLLBACK do REFUND → `75.00`; ROLLBACK direto da BET → `100.00`; novo REFUND ou segundo ROLLBACK direto → rejeitado, `100.00`. Se ROLLBACK direto ocorrer primeiro, saldo `100.00` e REFUND é rejeitado. Se faltar saldo para ROLLBACK do REFUND, rejeitar e manter REFUND ativo. Em disputa concorrente REFUND versus ROLLBACK direto, um crédito efetivo e o outro comando rejeitado; com três comandos incluindo ROLLBACK de REFUND, avaliar uma ordem serial legal e saldo final consistente. ROLLBACK de WIN debita o crédito original e pode ser rejeitado por saldo insuficiente, com código próprio.

## BR-06 — Estados

**Origem e rastreabilidade:** decisão para Q-06; TX-02/06/07, MSG-04 e EVT-01. Estados base e terminalidade vêm de TX-02; transições, FAILED e eventos são especificados aqui.

Toda `WagerTransaction` aceita nasce `PENDING`. Transições permitidas: `PENDING → PENDING_REFERENCE | PROCESSED | REJECTED | FAILED`; `PENDING_REFERENCE → PROCESSED | REJECTED | FAILED`. Retry em `PENDING_REFERENCE` atualiza metadados operacionais, não é nova transição e não emite outro evento `PendingReference`. `PROCESSED`, `REJECTED` e `FAILED` são terminais; tentativa de transição terminal lança erro de programação. Replay/consulta não invoca transição.

`PROCESSED` significa resultado válido, inclusive LOSS sem movimento. `REJECTED` é violação de domínio terminal e auditável, sem movimento. `FAILED` é falha permanente de infraestrutura de transação aceita; só persistir quando comprovado que não houve efeito financeiro confirmado e a falha puder ser registrada duravelmente. Timeout, erro transitório, commit de resultado desconhecido ou indisponibilidade do DB não autorizam `FAILED`; resolver por retry/consulta persistente após recuperação. Não se exige evento adicional para FAILED, pois não consta da lista mínima. Política concreta de DLQ/retry/exaustão permanece em Q-08/Q-12.

Rehydrate restaura estado sem repetir transições nem efeitos colaterais. Eventos e efeitos são persistidos atomicamente conforme MSG-04: `PendingReference` somente na primeira entrada nesse estado; `Processed`/`Rejected` uma vez por transição terminal; `BalanceChanged` somente com movimento real. Duplicatas de publicação são possíveis, mas não se duplica evento lógico na outbox.

## BR-07 — Fronteira de validação e códigos

**Origem e rastreabilidade:** decisão para Q-06; TX-07, API-03 e MSG-02. Validação pré-aceite versus rejeição auditável e catálogo inicial são decisões do Tech Lead, não taxonomia oficial do README.

Payload malformado — Money inválido, kind público inválido, campo obrigatório ausente ou referência proibida no contrato — é rejeitado antes de criar `WagerTransaction` e não causa efeito. Erro de contrato não é `REJECTED` de transação aceita. Comando estruturalmente válido que viola domínio resulta em `REJECTED` auditável. Conflito de idempotência não sobrescreve resultado original. Q-02/03 definem reserva, escopo, hash e replay; Q-12 define mensagens inválidas.

Catálogo inicial estável:

| Código | Classe |
|---|---|
| `INVALID_PAYLOAD`, `INVALID_MONEY`, `UNSUPPORTED_CURRENCY`, `INVALID_KIND`, `REFERENCE_REQUIRED`, `REFERENCE_NOT_ALLOWED` | Contrato |
| `WALLET_ALREADY_EXISTS`, `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT` | Conflito (identidade detalhada em Q-02) |
| `WALLET_NOT_FOUND`, `WALLET_PLAYER_MISMATCH`, `WALLET_CURRENCY_MISMATCH`, `INSUFFICIENT_FUNDS`, `REVERSAL_INSUFFICIENT_FUNDS`, `BALANCE_LIMIT_EXCEEDED`, `SELF_REFERENCE`, `REFERENCE_KIND_MISMATCH`, `REFERENCE_SCOPE_MISMATCH`, `REFERENCE_NOT_FOUND`, `REFERENCE_NOT_PROCESSED_TIMEOUT`, `REFERENCE_TERMINAL_INVALID`, `REVERSAL_AMOUNT_MISMATCH`, `REVERSAL_ALREADY_APPLIED`, `BET_ALREADY_COMPENSATED` | Negócio |
| `INFRASTRUCTURE_UNAVAILABLE` | Transitório |
| `PERMANENT_PROCESSING_FAILURE` | Permanente |

A taxonomia é decisão de projeto, não lista oficial. Códigos distintos identificam aposta e reversão sem saldo. Comando válido contra wallet inexistente/incompatível é rejeição de negócio auditável: preservar IDs solicitados sem fabricar wallet nem revelar saldo de outra identidade; vínculo opcional/resolução e constraints ficam em ARC-003. Não devolver saldo quando wallet não existe ou identidade é incompatível. Códigos comunicam classificação e possibilidade de retry sem revelar dados sensíveis.

## BR-08 — Semântica HTTP mínima

**Origem e rastreabilidade:** decisão para Q-06; API-01/02/03 e IDE-02. A baseline pede distinção consistente (API-03); esta tabela fixa o mapeamento mínimo de status, não o envelope.

| HTTP | Resultado |
|---:|---|
| 201 | Criação de wallet |
| 200 | Consulta ou comando `PROCESSED` |
| 202 | Aceite `PENDING`/`PENDING_REFERENCE` |
| 400 | Contrato inválido |
| 409 | Conflito: wallet duplicada, idempotência ou identidade externa conforme Q-02 |
| 422 | `REJECTED` de negócio |
| 404 | Recurso inexistente em consulta |
| 503 | Falha transitória/resultado incerto; cliente pode repetir com a mesma key |
| 500 | Falha interna permanente confirmada (`code` e `retryable=false` quando `FAILED` durável); não confundir com resultado incerto |

GET de transação existente retorna 200 com status corrente, terminal ou pendente. Replay de operação terminal preserva resultado original e snapshot do saldo, distinguindo `idempotentReplay`; identidade e comportamento para pendência permanecem Q-02/Q-03. Não inventar resultado em commit desconhecido. Envelope, campos e contratos detalhados ficam para ARC-006; mapear por código, não por texto livre. Não divulgar saldo de wallet ausente/incompatível.

## BR-09 — OPENING

**Origem e rastreabilidade:** decisão para Q-10; TX-01, FIN-02/03, EVT-01 e MSG-04. OPENING interno e crédito atômico são requisitos; identidade interna, eventos e versionamento da abertura completam Q-10.

`POST /wallets` com `initialBalance=0.00` cria wallet `version=1`, sem OPENING, ledger ou eventos `WagerTransactionProcessed`/`WalletBalanceChanged`. Valor positivo cria wallet `version=1`, OPENING `PROCESSED`, ledger `CREDIT` (`before=0.00`, `after=initialBalance`), e eventos `WagerTransactionProcessed` e `WalletBalanceChanged` (`walletVersion=1`) atomicamente. A abertura não incrementa para 2. OPENING não é aceito por HTTP/SQS de wagering. Duplicata player+currency é conflito sem nova wallet, ledger ou eventos.

Identidade interna é inequívoca e estável por wallet, em namespace de origem separado do provider externo e sem prefixo que um provider possa simular. Não inventar provider, game ou round reais para OPENING. Campos internos/externos, constraints e formato do evento interno ficam em ARC-002/003/006. OPENING nunca é alvo de referência ou reversão pública.

## BR-10 — Invariantes transversais

**Origem e rastreabilidade:** FIN-01–04, TX-01–07, IDE-01/02, CON-01 e MSG-04. Atomicidade e consistência entre wallet, ledger e outbox são requisitos; as proibições abaixo consolidam invariantes sem escolher mecanismos.

Toda transição com efeito usa uma transação SQL atômica; ledger permanece auditável e saldo materializado equivale à reconstrução exata a partir dele. Nenhum débito/crédito duplicado, saldo negativo, mutação de histórico, evento pré-commit ou lock global. Não confundir idempotência de comando, deduplicação inbox e unicidade/elegibilidade de reversão. Falhas e retries preservam invariantes. Esta missão não define lock/DDL/ORM, algoritmo de hash, política de replay pendente ou mensageria concreta.

## Rastreabilidade consolidada

| Regra | Requisitos/decisões |
|---|---|
| BR-01 | Q-05; FIN-01/02/04, IDE-01, SCP-01 |
| BR-02 | Q-05; TX-01/03/04/07, FIN-02/03 |
| BR-03 | FIN-02/03/04, CON-01, API-04 |
| BR-04 | Q-04; TX-03/04/05/06 |
| BR-05 | Q-01; TX-04/05/07, FIN-03/04, CON-01 |
| BR-06 | Q-06; TX-02/06/07, MSG-04, EVT-01 |
| BR-07 | Q-06; TX-07, API-03, MSG-02 |
| BR-08 | Q-06; API-01/02/03, IDE-02 |
| BR-09 | Q-10; TX-01, FIN-02/03, EVT-01, MSG-04 |
| BR-10 | FIN-01–04, TX-01–07, IDE-01/02, CON-01, MSG-04 |

## Limites e questões relacionadas

Q-01, Q-04, Q-05, Q-06 e Q-10 ficam resolvidas no nível de domínio/semântica acima. Q-02/03/07/08/09/11/12/13 continuam abertas. Contratos/envelopes detalhados, reserva e replay, retries/TTL, DLQ, inbox/outbox, DDL, locks, ORM e compatibilidade permanecem nas questões e ADRs pertinentes; esta especificação não os decide.
