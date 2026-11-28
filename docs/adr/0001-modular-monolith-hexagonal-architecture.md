# ADR 0001: Monólito modular com arquitetura hexagonal

- **Estado:** proposta do Tech Lead, aguardando revisão e integração pelo proprietário.
- **Data:** 2026-11-27.
- **Issue:** [#9 — ARC-001](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/9).
- **Documento relacionado:** [Arquitetura proposta](../../ARCHITECTURE.md).

## Contexto

O desafio exige consistência financeira, ledger auditável, idempotência persistente, processamento concorrente e entrega assíncrona recuperável. Uma mudança financeira precisa persistir seus efeitos e registros aplicáveis atomicamente. O escopo não requer serviços remotos ou bancos separados. A arquitetura macro deve permitir roles/processos replicáveis sem alegar que isso, por si só, garanta throughput ou exactly-once.

## Decisão proposta

Organizar o sistema como um monólito modular em um repositório e uma unidade de código versionada, com arquitetura hexagonal (Ports and Adapters) e DDD tático. `financial` é o único bounded context financeiro; Wallet é aggregate root da consistência do saldo. WagerTransaction e ledger têm ciclos de vida próprios. `messaging` coordena entrega, `platform` fornece adapters técnicos e `bootstrap` compõe dependências.

PostgreSQL único será fonte de verdade de efeitos financeiros, identidade persistente e eventos pendentes. Fronteiras lógicas podem compartilhar a UoW SQL quando necessário às invariantes. Eventos externos são publicados pela outbox depois do commit. Os processos `api`, `sqs-consumer`, `reference-worker` e `outbox-publisher` são roles explícitas e replicáveis do mesmo codebase.

## Alternativas consideradas

| Alternativa | Vantagem | Custo/razão para não escolher |
|---|---|---|
| Monólito sem boundaries | Simplicidade inicial. | Aumenta acoplamento e reduz testabilidade das regras/integrações; dificulta proteger direção de dependências. |
| Microsserviços com bancos separados | Isolamento e deploy independente por serviço. | Exige coordenação/distribuição para atomicidade financeira e foge do escopo; não é necessário para as roles do desafio. |
| Monólito modular multiprocesso | Combina boundaries explícitos, replicação de processos e transação SQL comum. | Exige disciplina de boundaries e aceita PostgreSQL/schema como dependência operacional compartilhada. Escolhido. |
| Event Sourcing ou CQRS distribuído | Poderia ampliar trilha de eventos ou separar leitura/escrita. | Não necessário: ledger append-only e auditável não equivalem a Event Sourcing; saldo materializado e estado da transação podem persistir atomicamente. Separação de command/query handlers basta. |

## Consequências

### Positivas

- Efeitos de wallet, estado da transação, ledger e registros inbox/outbox aplicáveis podem compartilhar atomicidade SQL.
- Adapters de transporte e persistência ficam fora das regras de domínio e dos casos de uso.
- Roles podem escalar em processos independentes sem introduzir chamadas HTTP/RPC entre módulos.

### Custos e limitações

- Acoplamento operacional a PostgreSQL, schema e versões compartilhadas.
- Contenção em hot wallet continua possível; escalar processos não garante throughput.
- A arquitetura depende de disciplina de boundaries e proteção automatizada futura.
- Entrega at-least-once admite redelivery; não se promete exactly-once.
- ORM, locks, isolamento, retry, broker/emulador e compatibilidade do ambiente permanecem abertos.
- Sem autenticação implementada neste timebox, serviço não está apto a exposição pública.

## Critérios de revisão

Revisar esta ADR se os requisitos passarem a exigir isolamento/deploy realmente independente, se uma validação autorizada demonstrar inviabilidade da UoW PostgreSQL no ambiente, ou se evidência de medição mostrar que os limites operacionais impedem os critérios aprovados. A revisão exige decisão registrada pelo Tech Lead e revisão do proprietário; não é autorizada por preferência de implementação nem por benchmark inexistente.

## Estado e referências

Esta ADR é proposta e não declara aprovação final. Torna-se vigente somente após aprovação/revisão e integração pelo proprietário. Consulte [ARCHITECTURE.md](../../ARCHITECTURE.md) para responsabilidades, diagramas, fluxos, rastreabilidade e decisões futuras. A fonte da missão é a [Issue #9](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/9); requisitos e questões permanecem em [REQUIREMENTS.md](../REQUIREMENTS.md), [DOMAIN-RULES.md](../DOMAIN-RULES.md) e [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md).
