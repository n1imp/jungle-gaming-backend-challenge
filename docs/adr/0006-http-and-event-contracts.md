# ADR 0006 — Contratos HTTP e de eventos

- **Estado:** proposta documental da ARC-006, sujeita à revisão do Tech Lead e do proprietário; define wire contracts v1 no escopo da Issue #24.
- **Data:** 2026-11-28.
- **Contexto:** [Issue #24](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/24), [COMMUNICATION-CONTRACTS.md](../COMMUNICATION-CONTRACTS.md), [BR-01–10](../DOMAIN-RULES.md), [PERSISTENCE.md](../PERSISTENCE.md), [CONCURRENCY-IDEMPOTENCY.md](../CONCURRENCY-IDEMPOTENCY.md) e [MESSAGING-RECOVERY.md](../MESSAGING-RECOVERY.md).
- **Baseline:** ARC-001–005 integradas na main no SHA autorizado pela Issue. Esta ADR não seleciona framework, parser, runtime, ORM, banco ou SDK.

## Contexto

As regras BR e as decisões de arquitetura, persistência, idempotência e recuperação definem semântica de domínio e atomicidade, mas deixam em aberto a representação final dos requests, responses, cursores, erros, mensagens e eventos. Sem um contrato wire, clientes e consumidores podem divergir em parsing, dinheiro, retry e leitura de snapshots, ou confundir erro pré-aceite com resultado durável.

## Decisões

1. O contrato HTTP cobre exatamente as nove rotas oficiais. Mantém nomes e formas do README, separa IDs solicitados de IDs internos resolvidos e não cria rota de OPENING.
2. Entrada JSON é estrita e validada antes de ser materializada; Money é decimal string BRL de escala 2. IDs e chaves têm limites finitos e preservam grafia, case e bytes Unicode, sem exigir UUID. Correlation HTTP inválida/repetida gera 400 com ID transitório próprio; erros health têm shape de status próprio. Limites wire não alegam compatibilidade de índice/driver; Q-11 permanece gate.
3. POST reproduz snapshot inicial imutável, inclusive 202; GET existente mostra campos de negócio e estado corrente persistido, sem marcador de replay. INTERNAL_OPENING é lido dos campos imutáveis da transação e de seu ledger, sem snapshot externo. Cursor usa keyset estrito `wallet_version < lastVersion` nas continuações e conserva high-water/limit. 503 representa indisponibilidade ou commit incerto; não inventa estado terminal. Códigos/status seguem BR-07/08 e C7.
4. Ledger usa keyset descendente, wallet_version, high-water e cursor opaco v1 sem assinatura. COUNT e projeções de reconciliação preservam exatidão e falham explicitamente quando o inteiro JSON seguro não pode representar a contagem.
5. SQS mantém envelope oficial sem campo obrigatório novo, valida messageId/timestamp e usa consumer_name fixo `wager-transaction-requested-v1`; M3 continua hash bruto de todos os bytes do body e exclui atributos/handles do broker, enquanto C3 é projeção de negócio independente. Correlação SQS é gerada localmente, sem confiar em atributos não especificados. Validação ocorre antes de inbox/reserva; política de ack, DLQ e retry é ARC-005.
6. Os quatro eventos v1 são envelopes `IntegrationEvent<TData>` serializáveis readonly com payload discriminado por tipo, IDs/timestamp criados uma vez e persistidos na mesma UoW financeira. O produtor emite os campos v1 definidos; extensões opcionais exigem revisão compatível explícita, e evento histórico nunca é reserializado. Publicação é pós-commit, destino e dedup/retry permanecem ARC-005. OPENING interno não recebe provider/key externa fictícia.
7. Health permanece aberto e sem auth no timebox, com status 503 de readiness definido e sanitizado. Correlação é transitória à identidade/negócio, não altera snapshots nem projeção C3; bytes de qualquer campo efetivamente presente no body original continuam parte do hash M3.

## Alternativas e trade-offs

| Alternativa | Benefício | Custo / decisão |
|---|---|---|
| Parser permissivo, coerção ou aceitar chave JSON duplicada | Conveniente para integrações tolerantes | Pode mudar payload após canonicalização e identidade C3; rejeitado em favor de fronteira determinística. |
| Limites sem tamanho ou aceitar IDs somente UUID | Sem validação de tamanho / identificador padronizado | Entrada ilimitada ou restrição além do domínio; adotados limites conservadores e ID opaco sem exigir UUID. Capacidade física segue Q-11. |
| Um DTO comum para request, snapshot, GET e evento | Menos tipos | Mistura wire com domínio/persistência, expõe dados e confunde estado inicial/corrente; contratos separados. |
| Offset/timestamp ou cursor autoautorizável | Simples de consultar / sugere integridade | Instável sob concorrência ou aparência enganosa de autorização; escolhido cursor wallet-scoped sem assinatura nem semântica de credencial. |
| Somar/count e converter para number sem limite | Fácil de serializar | Perde precisão em magnitudes grandes; projeção signed ampla e COUNT exato com falha explícita fora de faixa. |
| Envelopar toda condição em um único status/erro | Menos mapeamentos | Impede cliente distinguir replay, rejeição, pendência e commit incerto; manter BR-07/08 e retryability explícitos. |
| Correlation ID dentro de C3/M3 ou snapshot | Facilita rastreamento | Mudaria identidade de negócio ou hash bruto de transporte; manter metadados transitórios fora. |
| Recalcular IDs/timestamps/eventos em retry | Implementação simples | Viola imutabilidade/outbox e cria eventos lógicos divergentes; persistir payload/ID/instante uma vez. |

## Consequências e limites

- Adaptadores HTTP/SQS precisam validar corpo, headers, path e query antes da aplicação e preservar erro pré-aceite.
- Snapshot inicial e leitura corrente são contratos diferentes; um POST replay de pendência não é uma consulta de status.
- O cursor fornece continuidade determinística em ledger append-only, mas não assinatura, autorização ou snapshot persistente entre requests.
- JSON inteiro fica limitado ao intervalo seguro interoperável; falha de representação é explícita.
- Nenhuma biblioteca/parser, DTO executável, controller, schema, migration ou compatibilidade foi validada nesta ADR.
- Q-11 continua aberta para driver/NUMERIC/COUNT/índices e stack real; Q-13 continua aberta para regra externa/timebox.
- A ADR não modifica BR-01–10, P1–P9, C1–C10, M1–M10, topologia, auth timebox nem requisitos do README.

## Revisão e rastreabilidade

Revisar se o README, requisitos, regras de domínio ou decisão vigente mudar, ou se validação autorizada demonstrar limite incompatível com a stack real. Mudança material de wire, requisito, dependência ou regra deve retornar ao Tech Lead/proprietário. Limites de bytes e gramáticas estão justificados em COMMUNICATION-CONTRACTS.md; nenhuma evidência de implementação é declarada.
