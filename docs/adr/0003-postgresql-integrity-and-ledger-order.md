# ADR 0003 — Integridade PostgreSQL e ordem do ledger

- **Status:** proposta ARC-003, sujeita à revisão do Tech Lead e do proprietário; não aprovada para DDL/implementação definitiva.
- **Contexto:** [Issue #13 — ARC-003](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/13).
- **Requisitos:** FIN-01–04, TX-01–07, CON-01/02, IDE-01/02, API-01/04, MSG-02/04/05, EVT-01/02, TST-02–05, STK-02, DOC-01; BR-01–10; Q-09.
- **Detalhamento:** [PERSISTENCE.md](../PERSISTENCE.md).

## Decisão proposta

1. Centavos em PostgreSQL `NUMERIC` sem typmod, com `NOT NULL` e CHECK de limite/integralidade; currency `TEXT` com check estrutural. Mapping usa decimal string exata na ida e numeric string na volta; nenhum float/number monetário. Compatibilidade real de driver/ORM é gate Q-11.
2. Cinco tabelas nucleares (`wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages`, `outbox_messages`) com PK, UNIQUE/FK compostas, checks locais e parciais descritos em [PERSISTENCE.md](../PERSISTENCE.md). IDs solicitados da wallet e jogador distintos do vínculo real; rejeição auditável pode não ter FK real. Sem cascade.
3. Constraints protegem invariantes locais e chaves. Ledger é protegido por runtime não-owner sem UPDATE/DELETE/TRUNCATE e trigger que rejeita mutação; role de migration é separada. Cross-row depende da UoW protegida/testes, não CHECK com subquery.
4. `wallet_version` é ordem monotônica local do efeito e única por wallet; cursor keyset descendente usa high-water da primeira página. Default 50, min 1, max 100; limite inválido rejeitado. Envelope/encoding ARC-006.
5. Reconciliação lê saldo e soma em transação curta `REPEATABLE READ READ ONLY`, no mesmo snapshot. Acumulador/diferença signed amplos serializados como decimal string; somente leitura, sem reparo.
6. Migrations são versionadas fora do runtime, com ordem/down de banco descartável descritos em PERSISTENCE. Esta proposta não fixa ORM/versão nem inclui migração executável.

Q-09 fica decidida no nível de desenho — sequência e cursor, high-water/limites, snapshot consistente e enforcement planejado de ledger — condicionada à revisão e integração de ARC-003. Encoding/envelope dependem de ARC-006; Q-11 requer prova real antes de DDL/mapper definitivo.

## Fundamento e semântica

`NUMERIC` sem precisão/escala declarada não coage valores a escala; fração de centavo persiste até o CHECK e é rejeitada. `NUMERIC(20,0)` arredondaria antes da verificação. `NUMERIC` exato suporta faixa necessária; SQL `BIGINT` termina em 9223372036854775807, menor que 99999999999999999999 cents. Intervalo finito rejeita `NaN` (ordenado pelo PostgreSQL acima de não-NaN) e infinidades; `CHECK` aceita NULL/UNKNOWN, exigindo NOT NULL independente. Fontes: [PostgreSQL Numeric Types](https://www.postgresql.org/docs/18/datatype-numeric.html) e [PostgreSQL Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html).

UNIQUE/FK/checks locais garantem unicidade e correspondência de chaves dentro do limite das constraints. PostgreSQL não oferece CHECK cross-row confiável; saldo versus ledger, exatamente um efeito, status/movimento e atomicidade de inbox/outbox dependem da UoW concorrente, testes e reconciliação. Privilégio de owner não é removível por grants; runtime não pode ser proprietário do ledger. Fontes: [PostgreSQL Constraints](https://www.postgresql.org/docs/18/ddl-constraints.html) e [Privileges](https://www.postgresql.org/docs/18/ddl-priv.html).

Versão do efeito fornece ordem financeira sem empate. Watermark exclui efeitos posteriores à página inicial; ledger imutável permite chamadas sem snapshot persistente entre elas. Duas leituras de reconciliação em READ COMMITTED poderiam observar snapshots diferentes; RR read-only mantém o snapshot entre statements. Isso não define isolamento das escritas Q-07. Fonte: [PostgreSQL Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html). A documentação embasa semântica, não comprova execução/runtime pinado.

## Alternativas e trade-offs

| Alternativa | Benefício | Custo / decisão |
|---|---|---|
| `NUMERIC` sem typmod com centavos inteiros | Exato, faixa ampla, não arredonda em atribuição; CHECK rejeita fração. | Mais custo/armazenamento que inteiro e exige driver exato; selecionado, Q-11 verifica mapping. |
| SQL `BIGINT` para cents | Compacto e inteiro por tipo. | Range insuficiente para Money; rejeitado. |
| `NUMERIC(20,0)` | Escala declarada. | Arredondamento antes do CHECK; rejeitado. |
| Float/double ou `money` | Tipos/formatos convenientes. | Aproximação binária ou semântica incompatível; rejeitado para valores. |
| Cursor timestamp/ID ou OFFSET | Simples. | Empate temporal, UUID sem ordenação financeira, OFFSET deriva; rejeitados. |
| Snapshot DB mantido entre páginas | Visão histórica fixa. | Exige manter/expor snapshot e recursos entre requests; watermark não exige isso. Não selecionado. |
| READ COMMITTED em duas queries para reconciliação | Isolamento padrão por statement. | Snapshots podem divergir durante commit concorrente; selecionado RR read-only para duas leituras. Uma query única seria válida, mas não escolhida. |
| CHECK/subquery para saldo = ledger | Parece centralizar regra. | Não confiável cross-row e pode quebrar dump/restore; rejeitado. |
| Só grants para append-only | Menos mecanismo. | Erro de grant futuro habilita alteração; trigger é segunda barreira. Owner continua privilegiado. |

## Consequências

### Positivas

- Faixa máxima de cents e rejeição de fração preservam exatidão sem arredondamento implícito.
- Constraints dão garantias físicas explícitas para chaves, integridade local, equação do lançamento e versões.
- Rejeições de identidade permanecem auditáveis sem wallet inventada; ledger mantém vínculos obrigatórios.
- Paginação tem ordem financeira única e reconciliação usa snapshot coerente.
- Ledger tem barreira por privilégios e trigger; sem reparo silencioso.

### Custos e limites

- DDL final, transições de triggers, locking/retry, classificação de conflitos, reserva idempotente e extensão inbox/outbox dependem ARC-004/005 e Q-02/03/07/08/12.
- Driver/ORM pode não mapear ou pode retornar `number`; Q-11 exige spike/teste antes de fixar stack/mapping. Nenhuma compatibilidade foi testada.
- `TEXT` exige validar tamanho/collation em runtime real. Cross-row exige UoW/testes; triggers não protegem contra owner/superuser deliberado.
- Cursor, projeção de diferença e limite de contagem precisam de envelope em ARC-006.
- Migration down pode destruir dados; ambiente com dados requer autorização e backup.

## Critério de revisão

Revisar se precisão/magnitude do contrato mudar, evidência Q-11 demonstrar mapping não exato na stack aprovada, ou prova de concorrência/volume apontar que ordem, cursor, isolamento ou constraints não preservam invariantes. Mudança de requisito/arquitetura volta ao Tech Lead e proprietário; nada é inferido por esta ADR.

## Rastreabilidade

| Requisitos | Decisão | Prova futura |
|---|---|---|
| FIN-01–04, BR-01/03 | Numeric, checks, mapping e ledger append-only | Roundtrip e tentativas de violação reais. |
| TX-01–07, BR-02/04/05/06/07/09 | Origem/resolução, OPENING, referências, estados e índice parcial | Testes de UoW/constraints. |
| CON-01/02, IDE-01/02, BR-10 | Unicidade local; concorrência/reserva ARC-004 | Multiprocesso, replay e falhas. |
| API-01/04, TST-05 | Keyset/high-water, snapshot RR | Paginação concorrente e reconciliação. |
| MSG-02/04/05, EVT-01/02 | Inbox/outbox e UoW | ARC-005/007. |
| STK-02, DOC-01, Q-11 | Candidato ORM e migrations | Spike e ciclo up/down/up autorizado. |

Q-09: decidida no desenho, sujeita à revisão/integração; compatibilidade e implementação não foram verificadas. Q-02/03/07/08/11/12/13 seguem abertas em [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md). Consulte [PERSISTENCE.md](../PERSISTENCE.md) para o dicionário e exemplos completos.
