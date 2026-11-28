# ADR 0007: Estratégia de verificação e observabilidade

- **Status:** Aceito como especificação documental pela Issue [#27](https://github.com/n1imp/jungle-gaming-backend-challenge/issues/27); futura validação de runtime pendente.
- **Data:** 2026-11-28
- **Contexto:** ARC-001–006 definem domínio, persistência, concorrência, recuperação e contratos como desenho documental. A matriz mantém critérios e status futuros. É necessário especificar níveis de teste, cenários operacionais, oráculos e sinais observáveis, sem converter desenho em evidência de implementação.
- **Decisão:** Adotar a estratégia futura de verificação e observabilidade em [VERIFICATION-OBSERVABILITY.md](../VERIFICATION-OBSERVABILITY.md), com camadas separadas, integração real PostgreSQL/SQS condicionada a Q-11, oito cenários §13, falhas M2–M8, oráculo financeiro independente, contratos ARC-006, catálogo conceitual de métricas e lifecycle. Manter rastreabilidade por IDs existentes na matriz, sem novos status concorrentes.
- **Consequências:** Critérios documentais e evidências futuras ficam rastreáveis; mocks não se apresentam como prova de integração; nenhuma cobertura, compatibilidade, métrica ou execução é presumida. A decisão não escolhe ORM, versão, emulador, biblioteca/exportador, serviço de observabilidade ou limite/SLA; não implementa código ou teste executável e não fecha Q-11/Q-13.
- **Validação futura:** somente em missão separada aprovada, após decisão de Q-11/Q-13 e gates aplicáveis; preservar ARC-001–006, GOV-001/002, TLOP, AI-ENV-006/007 e autorização humana de integração.
