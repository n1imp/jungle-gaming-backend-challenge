# ADR 0004 — Lock de wallet e idempotência durável

- **Estado:** proposta de desenho da Issue [#15 (ARC-004)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/15), sujeita a revisão do Tech Lead e integração pelo proprietário.
- **Data:** 2026-11-28.
- **Decisões relacionadas:** [ADR 0001](0001-modular-monolith-hexagonal-architecture.md), [ADR 0002](0002-exact-money-with-bigint.md), [ADR 0003](0003-postgresql-integrity-and-ledger-order.md).
- **Detalhes e pseudocódigo:** [CONCURRENCY-IDEMPOTENCY.md](../CONCURRENCY-IDEMPOTENCY.md); extensão física: [PERSISTENCE.md](../PERSISTENCE.md).
- **Requisitos:** CON-01/02, FIN-02/03/04, IDE-01/02, API-03, TX-01–07, MSG-02/04/05, EVT-01/02, TST-01–05; BR-01–10; Q-02/Q-03/Q-07.

## Contexto

O desafio exige que múltiplas instâncias serializem mutações da mesma wallet, mantenham wallets distintas independentes e preservem saldo, ledger, identidade, resposta idempotente e registros de integração em uma UoW PostgreSQL. A ARC-003 especifica constraints locais, ledger e chave `(provider_id, external_transaction_id)`, mas deixou o escopo da key, canonicalização/reserva, lock de escrita e snapshots para ARC-004. Q-08/Q-12 ainda regem entrega/ack e não são encerradas nesta ADR.

## Decisões

1. UoWs financeiras usam `READ COMMITTED`; cada mutação de wallet bloqueia por id com `SELECT ... FOR NO KEY UPDATE` antes de ler saldo e fatos financeiros autoritativos, mantém o lock até o fim e relê a versão atualizada após espera. Uma wallet por UoW. `wallet_version` é sequência/guarda, não substitui o lock. Confirmar SQL gerado, flush e refresh na stack autorizada (Q-11); se necessário, SQL parametrizado no mesmo contexto transacional.
2. `Idempotency-Key` é obrigatória e seu escopo físico é provider: índice único parcial `UNIQUE(provider_id,idempotency_key) WHERE origin='EXTERNAL'`. O índice já aprovado para `UNIQUE(provider_id,external_transaction_id)` permanece. Uma operação tem uma key imutável e uma identidade imutável; sem aliases, TTL de dedup ou tabela de reserva separada. IDs são comparados exatamente. Conflitos seguem a tabela C2 em [CONCURRENCY-IDEMPOTENCY.md](../CONCURRENCY-IDEMPOTENCY.md).
3. Hash de payload é SHA-256 dos bytes UTF-8 de JSON canônico v1 allowlisted, ordenado recursivamente, compacto e com propriedades de negócio fixas. `hash_version=1`; nenhum campo de transporte/key/timestamp participa. Persistir os vetores completos em [CONCURRENCY-IDEMPOTENCY.md](../CONCURRENCY-IDEMPOTENCY.md); domain não hasheia.
4. Reservar key e identidade externa por um único INSERT `PENDING ... ON CONFLICT DO NOTHING RETURNING id` na UoW, deixando PostgreSQL arbitrar ambos os índices únicos. Sem `DO UPDATE`, sem select-then-insert, sem commit da reserva intermediária. Quando não insere, nova leitura `READ COMMITTED` classifica key e identidade juntas. Violação não tratada exige rollback antes de consulta.
5. Persiste-se a resposta inicial imutável e, se houver pendência, resultado terminal separado. Replay POST devolve a resposta inicial original (incluindo aceitação `202 PENDING_REFERENCE`); GET mostra o estado/resultado terminal corrente. Snapshots compartilham commit com operação e eventos aplicáveis.
6. Lock order financeiro é: eventual reserva inbox (ARC-005) → reserva idempotente → wallet → reler/revalidar referência e reversões → efeitos/ledger/snapshots/outbox → commit. Workers não seguram lock de claim/transação enquanto esperam wallet; depois da wallet, bloqueiam/releem a transação e no-op se terminal. Nunca lockar wallet de referência.
7. SQLSTATE estrutura classificação. Erros transitórios selecionados permitem até 3 tentativas totais, com backoff full-jitter fora da UoW e limites iniciais configuráveis (2s lock, 5s statement, 10s orçamento total), ainda gate Q-11/ARC-007. Commit desconhecido nunca é presumido rollback nem FAILED: descartar contexto e resolver pela mesma identidade/snapshot ou retornar 503 sem duplicar efeito.
8. Constraints/checks e trigger futuro protegem forma local e imutabilidade; invariantes cross-row e “sem commit de reserva PENDING” dependem do protocolo/UoW, privileges e testes reais. Não se alega exatamente-uma-vez no transporte nem ausência de deadlocks.

## Alternativas e trade-offs

| Alternativa | Razão para não escolher |
|---|---|
| `FOR UPDATE` | Mais restritivo que o necessário e conflita com `KEY SHARE` de FK. |
| Optimistic/CAS ou update condicional como garantia primária | Requer revalidar/reaplicar referências, reversões e registros em conjunto; o lock da wallet representa diretamente a unidade de concorrência do requisito. |
| `SERIALIZABLE` | Pode gerar abortos de serialização e demanda retry integral sem benefício demonstrado para o padrão de uma wallet por operação. |
| Advisory/Redis/global lock | Coordenação externa ou contenção global adiciona falhas/complexidade; não melhora a atomicidade SQL local. |
| Key global, alias ou retornar operação achada só pela identidade externa | Colide entre providers ou permite key diferente herdar resposta de outra solicitação; regras C2 mantêm duas identidades explícitas. |
| Hash do envelope ou `DO UPDATE` no conflito | Metadado alterado quebraria replay HTTP/SQS ou sobrescreveria histórico idempotente. |
| Sobrescrever resposta inicial após resolver pendência | Muda a resposta do mesmo POST; separar POST replay de GET status dá estabilidade e consulta atual. |
| Salvar apenas estado atual / criar tabela de reservation | Perde o snapshot original ou duplica coordenação; a própria linha transacional comporta identidade e snapshots. |

## Consequências e limites

- Um comando concorrente da mesma wallet espera e revalida saldo, elegibilidade da referência e reversões sob o mesmo lock; wallets distintas podem avançar em paralelo.
- Uma referência cruzada de wallet não é lockada; fatos incompatíveis não produzem efeitos nem revelam dados. Ausência de wallet não é gap-lockada ou criada implicitamente.
- Índices únicos são garantia final para disputas de key/identidade e abertura; `ON CONFLICT DO NOTHING` pode esperar concorrente que ainda não era visível ao snapshot do statement. A reconsulta exige novo statement.
- Locks explícitos ainda admitem deadlock; SQLSTATE 40P01/40001 e timeouts têm retry limitado, não promessa de FIFO. Valores de timeout são defaults a revisar, não SLA.
- Commit incerto requer recuperação idempotente usando a mesma identidade; ausência numa leitura instantânea não prova que a transação original reverteu.
- JSONB/checks/triggers são desenho lógico. Não executar DDL nem afirmar compatibilidade do driver/ORM. UoW e teste são necessários para garantias cross-row e para proibir commit de reserva PENDING.
- Q-02/Q-03/Q-07 são resolvidas no desenho, condicionadas à integração/revisão. Q-08, Q-11, Q-12 e Q-13 continuam abertas. Nenhum resultado concorrente foi medido.

## Revisão e rastreabilidade

Revisar com evidência de Q-11/ARC-007 se a stack não gerar lock/refresh compatível, se concorrência real violar invariantes, se requisitos alterarem replay/identidade ou se medições autorizadas mostrarem limitação operacional. Mudança de requisito, semântica de produto, formato público, política SQS/TTL ou escopo exige decisão registrada pelo Tech Lead. Consulte [CONCURRENCY-IDEMPOTENCY.md](../CONCURRENCY-IDEMPOTENCY.md) para C1–C10, vetores e matriz de teste futura; [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md) registra status condicionado; [ACCEPTANCE-MATRIX.md](../ACCEPTANCE-MATRIX.md) preserva status de implementação como não executado.

As semânticas de lock row, snapshots `READ COMMITTED`, `ON CONFLICT` e SQLSTATE foram conferidas na documentação oficial PostgreSQL 18, ligada no documento de desenho. Essa conferência documental não substitui execução em PostgreSQL/stack pinados.
