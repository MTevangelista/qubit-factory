# factory-core

Código TypeScript sem dependências externas, compartilhado por `tools/slack-bot` e `tools/painel`:
leitura do `events.jsonl` e do `job.json`, saneamento de texto de entrada, validação de job-id e a política de
permissão do agente (`policy.ts`/`shell.ts`). Não é um pacote npm: os dois consumidores importam por caminho
relativo (`../../factory-core/src/...`) e o `tsx` compila na hora. Os testes ficam com cada consumidor.
