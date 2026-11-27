# Como contribuir

O fluxo do projeto é **Issue → branch → implementação → PR → revisão → integração**. O GitHub mantém o registro oficial de requisitos, decisões, dúvidas e evidências.

## Issue e escopo

Abra ou use uma Issue para cada entrega delimitada. Ela deve registrar contexto, objetivo, escopo, restrições, critérios de aceitação, testes ou validações e dependências. Antes de trabalhar, leia a Issue e seus comentários, confirme as decisões vigentes e registre nela qualquer dúvida ou bloqueio. Mudanças de arquitetura, requisitos ou escopo precisam de decisão do Tech Lead; não as decida silenciosamente.

## Branches e commits

Use `main` como base e trabalhe na branch definida para a tarefa. Nunca faça push diretamente em `main`. Escreva mensagens de commit em inglês seguindo Conventional Commits, por exemplo `docs: add project governance`.

## Pull requests e revisão

Abra o PR contra `main`, inclua `Refs #N` e preencha o template. Descreva o resumo, arquivos alterados, verificações realmente executadas, limitações e decisões ou desvios. Não declare testes que não foram executados. Aguarde revisão do Tech Lead e decisão do proprietário; o executor não faz merge nem fecha a Issue. Quando a aprovação formal pelo mesmo autor não estiver disponível, a revisão pode ser registrada em comentário.

## Comunicação e limites

Use comentários da Issue para perguntas, bloqueios e decisões pendentes; use o PR para evidências da entrega e revisão. Mantenha documentação de governança e discussões em português. Use inglês para identificadores de código, mensagens de commit e instruções voltadas a máquinas. A autorização é limitada ao escopo da Issue e às ações expressamente aprovadas. Não altere permissões ou proteções, não instale dependências nem amplie escopo sem autorização. Não armazene credenciais ou dados sensíveis e siga as regras do processo seletivo sobre uso de IA.
