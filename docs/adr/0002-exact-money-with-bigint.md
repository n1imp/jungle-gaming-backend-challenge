# ADR 0002: Representação monetária exata com bigint

- **Estado:** proposta da Issue [#11 (ARC-002)](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/11), sujeita à revisão técnica e do proprietário; não está vigente até aprovação e integração.
- **Data:** 2026-11-27.
- **Decisão relacionada:** modelo e contratos em [DOMAIN-MODEL.md](../DOMAIN-MODEL.md).
- **Requisitos:** FIN-01/02/04, SCP-01, ELIM-01; regras [BR-01–03](../DOMAIN-RULES.md).

## Contexto

O desafio requer valores de entrada e saída em string decimal de escala fixa 2, aritmética exata, moeda explícita, rejeição de sintaxe inválida e ausência de `number`, float ou double no caminho monetário. Wallet e cada `Money` têm magnitude máxima `999999999999999999.99`; reconciliação ainda precisa somar lançamentos intermediários cujo total pode superar esse limite sem truncar. A modelagem também precisa ser independente do ORM e serializável sem perda.

O requisito determina exatidão e contrato, mas não obriga uma biblioteca ou tipo físico. A presente escolha é proposta de modelagem; não declara implementação, mapeamento ORM, tipo de coluna compatível ou validação de runtime real.

## Decisão proposta

Representar magnitude como `bigint` nativo em unidades mínimas de escala 2 (centavos), com limite explícito por valor individual de `99999999999999999999n`, equivalente a `999999999999999999.99`. Guardar currency separadamente como código ISO-4217 maiúsculo. A classe `Money` encapsula os centavos e currency; não expõe o `bigint`. Entrada e serialização usam `MoneyProps = { amount: string; currency: string }`, sempre decimal fixo de duas casas.

Parser de entrada trabalha sobre dígitos ASCII segundo a gramática estrita BR-01, convertendo a parte inteira e fracionária por operações de dígito/integer sem passar por ponto flutuante. Não normaliza entrada inválida. `Money.from` aceita somente valores não negativos; `rehydrate` aceita representação persistida assinada canônica dentro do mesmo limite. Operações imutáveis criam novos valores, validam currency igual e lançam erro explícito se o resultado exceder a magnitude individual. Não arredonda, satura nem converte `bigint` para `number`. Zero serializa canonicamente como `0.00`.

Reconciliação usa acumulador `bigint` assinado sem limite individual por Money: soma centavos por direção e calcula diferença exata diretamente. Não converter cada parcial em Money limitado nem truncar divergência. Se a diferença resultante não couber em `Money`, sua representação de saída fica para ARC-006/Q-09, preservando o limite do value object.

`bigint` em JavaScript não equivale a SQL `BIGINT` de 64 bits: o máximo SQL assinado é `9223372036854775807`, menor que `99999999999999999999`. Tipo físico, colunas, encoding e mapping ORM pertencem à ARC-003; Q-11 exige compatibilidade real. Esta ADR não afirma que o maior valor caiba em `BIGINT` ou no ORM escolhido.

## Alternativas consideradas

| Alternativa | Vantagens | Custos e motivo da decisão |
|---|---|---|
| `bigint` em centavos | Aritmética inteira exata; escala e limite explícitos; operações simples para escala fixa 2; nenhuma dependência monetária; adequa-se a adição/subtração e não exige divisão/arredondamento no domínio atual. | Serialização e mapeamento físico devem ser explícitos; maior cuidado em parse/format; `bigint` não serializa diretamente no JSON; limite individual é menor que a faixa nativa ilimitada de bigint e precisa de validação. Escolhida para o domínio de escala fixa. |
| Decimal arbitrário (ex.: Decimal.js) | Operações decimais convenientes; flexível se escalas ou cálculos com divisão passarem a ser necessários. | Dependência/configuração de precisão e rounding/contexto; flexibilidade maior que o escopo atual; ainda requer formato/limites e serialização canônicos. Sem necessidade aprovada nesta entrega. |
| `number` / float / double | Primitivo comum e serialização JSON direta. | Erros binários de precisão quebram exatidão monetária e são proibidos pelo requisito. Eliminada. |

Não há benchmark ou comparação de desempenho executada; simplicidade é adequação ao requisito, não alegação de performance. Não adicionar biblioteca monetária na ARC-002. Se escala, divisão, FX ou fórmulas com rounding forem exigidas, reavaliar a decisão, declarar regra de arredondamento e registrar nova evidência/ADR.

## Consequências

### Positivas

- Operações monetárias de escala 2 são exatas em centavos inteiros, incluindo carry, negativo interno e limite explícito.
- Entrada pública inválida é rejeitada sem normalização; DTO e JSON preservam forma decimal fixa.
- Reconciliação pode acumular históricos acima do limite por lançamento com inteiro amplo sem limitar totais intermediários.
- Money permanece independente de ORM e de tipos de infraestrutura.

### Custos e limites

- Implementação futura precisa testar parser/formatter, sinal canônico, carry, overflow, currencies diferentes e roundtrip de persistência.
- `bigint` não é serializável diretamente por `JSON.stringify`; fronteiras convertem somente para decimal string e nunca para `number`.
- O limite de `Money` não define por si só um tipo SQL compatível. É obrigatório decidir e verificar mapping/constraints em ARC-003 e resolver Q-11; sem esse trabalho, compatibilidade e armazenamento do máximo permanecem não comprovados.
- Acumulador de reconciliação pode representar totais que não cabem em Money; o DTO para divergência extrema permanece em ARC-006/Q-09.
- Sem FX, currency é comparada por igualdade; não há conversão nem regra baseada em escala específica de ISO.

## Critérios de revisão

Revisar se o contrato mudar para escala variável, se divisão/arredondamento/FX se tornar requisito, se evidência autorizada demonstrar incompatibilidade de armazenamento que não possa ser mapeada de modo exato, ou se a implementação segura exigir dependência/contexto decimal adicional. Mudança requer decisão registrada pelo Tech Lead e revisão do proprietário; esta proposta não escolhe solução física antecipadamente.

## Rastreabilidade e referências

| Item | Cobertura |
|---|---|
| D2 da Issue #11 | Centavos bigint, escala 2, limite, gramática, currencies, signed Money interno, serialização e acumulador amplo. |
| BR-01 / FIN-01 | Sem float, string decimal exata, rejeição de sintaxe e operações com currency compatível. |
| FIN-02/03/04 | Saldo não negativo e correspondência exata de ledger; constraints físicas permanecem futuras. |
| ELIM-01 | Proibição de `number`/float/double para valores monetários. |
| Q-11 / ARC-003 | Compatibilidade de runtime/ORM e mapeamento físico ainda não verificados. |

Consulte o [modelo de domínio](../DOMAIN-MODEL.md) para responsabilidades, contratos, estados, movimentos, reversões, ledger, diagramas e casos ilustrativos. Esta ADR não altera a baseline [REQUIREMENTS.md](../REQUIREMENTS.md), as regras [DOMAIN-RULES.md](../DOMAIN-RULES.md), as questões [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md) ou a matriz [ACCEPTANCE-MATRIX.md](../ACCEPTANCE-MATRIX.md).
