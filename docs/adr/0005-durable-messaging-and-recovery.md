# ADR 0005 — Mensageria durável e recuperação

- **Estado:** proposta de desenho da [Issue #18 (ARC-005)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/18), sujeita à revisão do Tech Lead e do proprietário; Q-08/Q-12 decididas somente no nível de desenho.
- **Data:** 2026-11-28.
- **Decisões relacionadas:** [ADR 0001](0001-modular-monolith-hexagonal-architecture.md), [ADR 0003](0003-postgresql-integrity-and-ledger-order.md), [ADR 0004](0004-wallet-row-locking-and-durable-idempotency.md).
- **Detalhamento:** [MESSAGING-RECOVERY.md](../MESSAGING-RECOVERY.md); extensão lógica/física: [PERSISTENCE.md](../PERSISTENCE.md); boundaries e roles: [ARCHITECTURE.md](../../ARCHITECTURE.md).
- **Requisitos:** TX-06, MSG-01–05, EVT-01/02, OBS-01/02, TST-02–05, §13-C5–C7, BR-04/06/10, Q-08/Q-12.

## Contexto

ARC-003/004 definiram persistência, UoW financeira, locks e idempotência de negócio, mas não a política durável de transporte, ack, claims concorrentes da outbox ou continuação de referência. FIFO tem janela limitada, mensagens podem redeliver e uma publicação confirmada pode ser repetida antes da marcação persistida. É necessário coordenar recepção, inbox e efeitos financeiros sem alegar exactly-once, preservando atomicidade PostgreSQL e os limites de negócio existentes.

## Decisões

1. Inbound `wager-transactions.fifo` com DLQ FIFO nativa `wager-transactions-dlq.fifo`; outbound separado em `wager-events.fifo`. Nenhum SNS/serviço adicional. FIFO/dedup são auxiliares; DB é autoridade e ordenação causal/global não é garantida.
2. Aplicar grupo de entrada derivado de SHA-256 do walletId opaco e dedup explícita SHA-256 do envelope imutável. Consumer name estável e inbox PK `(consumer_name,message_id)`; hash v1 dos bytes UTF-8 originais do body, antes de parsing/canonicalização. Hash de transporte não substitui hash de negócio C3.
3. Reservar inbox, resultado financeiro, ledger, snapshots, outbox e job de referência aplicáveis em uma UoW. Ack depois de commit confirmado para resultado terminal e pendência durável. Invalidez/hash conflitante/permanência não recebem DeleteMessage; redrive nativo governa DLQ. Incerto não vira FAILED nem ack sem confirmar inbox específica.
4. Outbox mantém payload/eventId imutável e metadados de entrega separados. Publishers usam claim curto READ COMMITTED com `FOR UPDATE SKIP LOCKED`, token aleatório por claim e lease DB; não seguram locks durante SQS. Send fica fora da transação e finalização exige id+token atual+lease ativa. Tentativas/backoff bounded; exhaustion retém evento e exige rearm manual auditável. Duplicatas são permitidas e consumer downstream deduplica durablemente por eventId.
5. Referência pendente recebe job persistido e deadline DB imutável na mesma UoW que a primeira pendência. Claim usa lease, mas efeito exige locks/revalidação financeiros na ordem ARC-004/C5. TTL decide elegibilidade final, não apaga o job nem prova ausência durante outage. Inbox redelivery não cria worker nem novo efeito.
6. Shutdown interrompe novos receives/claims, drena por grace bounded e só devolve visibilidade/lease quando não houver trabalho local concorrente. Health, logs e métricas separam fontes de evidência e evitam dados sensíveis/high-cardinality.
7. Q-08 e Q-12 ficam decididas em desenho, condicionadas à revisão/integração. Q-11 permanece gate de stack/emulador/DB real; Q-13 depende do proprietário. Contratos finais e evidência operacional pertencem ARC-006/007.

## Alternativas e trade-offs

| Alternativa | Decisão e custo |
|---|---|
| Ack antes do commit ou ack universal | Rejeitada: pode perder trabalho financeiro ou a continuação pendente. |
| Usar SQS dedup como idempotência/garantia exactly-once | Rejeitada: janela limitada e redelivery/retry fora dela; DB mantém identidade durável. |
| Manter inbox em commit separado | Rejeitada: crash pode registrar conclusão sem efeito ou efeito sem dedup coordenada. |
| Outbox publisher singleton ou lock durante rede | Rejeitada: disponibilidade limitada e transação/lock prolongado; leases fenced permitem múltiplos workers, com duplicata possível. |
| Apagar evento ao esgotar ou marcar falha financeira | Rejeitada: send pode ter ocorrido; estado EXHAUSTED mantém evidência e não reverte o financeiro. |
| Republicar comando para retomar referência | Rejeitada: mistura transporte e continuação, pode criar nova identidade; job próprio continua operação existente. |
| Auto-expirar/deletar pendência ao TTL | Rejeitada: outage e referência confirmada antes do deadline precisam avaliação protegida e auditável. |
| Redrive DLQ automático ou copiar e excluir origem | Rejeitada nesta proposta: diagnóstico e identidade devem ser preservados, sem loop ou janela de perda. |

## Consequências e limites

- SQS entrega at-least-once na prática; consumers e publishers são idempotentes pela persistência, não por promessa de broker.
- Claim token impede publisher antigo de sobrescrever metadata mais nova; não cancela um SendMessage já iniciado. Lease vencida não prova ausência de efeito externo.
- TTL/outbox/retry têm limites e precisam alarmes/operação autorizada; outage permanente pode exigir intervenção e não há entrega infinita garantida.
- Configurações iniciais (poll/slots/timeout/visibility/grace/TTL/retention/attempts) são propostas configuráveis, não valores medidos ou SLA.
- Migrations futuras, compatibilidade do SDK/emulador/ORM, broker real, comportamento do driver e todos os testes de falha/concorrência continuam sem execução. Nada nesta ADR autoriza DDL, instalação, deploy ou operação em infraestrutura.
- A ADR não muda BR-01–10, P1–P9, C1–C10, topologia de roles existentes, limites entre módulos, contratos ARC-006 ou observabilidade/testes ARC-007.

## Revisão e rastreabilidade

Revisar se testes autorizados indicarem semântica diferente do broker/driver, se colisões/retention/outage alterarem recuperação ou se requisitos mudarem. Qualquer mudança de produto, arquitetura ou policy volta ao Tech Lead e proprietário. Consulte [MESSAGING-RECOVERY.md](../MESSAGING-RECOVERY.md) para fluxos/pseudopolíticas, [PERSISTENCE.md](../PERSISTENCE.md) para constraints/índices futuros e [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md) para histórico de Q-08/Q-12. Esta ADR não atesta implementação nem teste real.
