# Painel de agentes (fases 1, 2 e 3)

Painel local, parecido com um chat de equipe, que **só lê e comanda a fábrica `/qubit`**: não reescreve nada dela.
Na fase 1 existe um único agente, o **Dev iOS**, que recebe uma tarefa e roda `/qubit <descrição>` no repositório
iOS configurado. Na **fase 2** entra o **agilista**, que move e comenta cards do Jira reagindo aos eventos da fábrica
(seção [Agilista](#agilista-fase-2)). Na **fase 3** o agilista também **cria cards a partir da conversa, sempre com aprovação**
(seção [Criação de cards](#criação-de-cards-fase-3)). Coordenador, outros Devs e outros provedores ficam para as próximas fases.

## O que tem

- **Grupo por tarefa**: uma conversa por tarefa, com a mensagem da pessoa e a atividade do agente ao vivo
  (comando rodando, arquivo sendo editado, texto), mais o botão **Parar**.
- **Fila do Dev iOS**: *Rodando*, *Na fila* e *Concluídas*. **Um job por vez** (o simulador é compartilhado):
  tarefa nova entra no fim da fila. Aprovar e Pedir ajuste também passam pela fila.
- **Linha do tempo** lida de `factory/jobs/<id>/events.jsonl` (leitura incremental por offset, ignora linha
  incompleta e linha fora do contrato). Sem o arquivo, cai no `job.json`.
- **Aprovar** (`/qubit approve <id>`) e **Pedir ajuste** (pede uma nota e roda `/qubit rework <id> <nota>`),
  mostrados só quando o job está em `approving` ou `needs-human` e a tarefa não tem execução em andamento.
- **Link do MR** quando o `job.json` tem `mr` (só `http(s)`).
- **Modo replay**: demonstração sem rodar job real.

## Agilista (fase 2)

Agente que **só mexe no Jira**: não tem acesso a código nem a git. Reage ao `events.jsonl` e ao `job.json`. Mover e comentar são automáticos; criar cards é a fase 3 e **sempre
exige o ok de uma pessoa**. Falha no Jira vira aviso na conversa e nunca trava o Dev.

**Mapa evento → ação** (código puro e sem E/S em `src/agilista/decide.ts`; a chave do card vem de `job.json.jira`, e job sem chave não gera nada):

| Gatilho | Ação |
|---|---|
| `spec started` | card para a etapa `andamento` |
| `mr done` | card para `review` + comentário `MR aberto: <link>` (o link vem do `job.json.mr`; o painel espera até 3 s por ele) |
| `approve error` (a fábrica emite `approve error "ESCALATE"`) ou `approve waiting` com ESCALATE / job em `needs-human` | comentário com o motivo; o card fica onde está |
| MR mergeado (job em `mr-open`) | card para `concluido` |

`approve waiting` de um APPROVE normal (esperando a pessoa) não gera ação.

**Configuração** (`agents.agilista` no `painel.config.json`; sem a seção, o agilista não existe e a chave some da interface):

```json
"agilista": {
  "enabled": false,
  "client": "mcp",
  "model": "claude-haiku-5-5",
  "cloudId": "",
  "mergePollMs": 60000,
  "boards": {
    "PP": { "andamento": "Em andamento", "review": "PP Code Review", "concluido": "Concluído" },
    "*":  { "andamento": "In Progress", "review": "In Review", "concluido": "Done" }
  }
}
```

| Campo | Significado |
|---|---|
| `enabled` | estado inicial da chave liga/desliga. A escolha feita na interface é salva em `stateFile` e **vence** o config |
| `client` | `mcp` (Atlassian MCP pelo runner do Claude Code) ou `fake` (Jira em memória, só demonstração) |
| `model` | modelo do agilista; padrão `claude-haiku-5-5` (barato: ele só transporta chamadas) |
| `cloudId` | site do Jira; vazio = o agente descobre com `getAccessibleAtlassianResources` |
| `mcpServers` | opcional: servidores MCP a passar ao agilista, se o Atlassian MCP não vier da sua conta/config do Claude Code |
| `mergePollMs` | intervalo da conferência do MR (mínimo 5000, padrão 60000) |
| `creation` | criação de cards da fase 3 (veja a seção própria) |
| `boards` | **mapa de colunas por board**: chave do projeto (`PP`, vista no prefixo `PP-123`) ou `*` (padrão) → nome da transição **ou** do status para cada etapa lógica (`andamento`, `review`, `concluido`). Nenhum nome de coluna está no código |

**Como executa.** Tudo passa pela interface `JiraClient` (`getStatus`, `listTransitions`, `transition`, `comment`).
- `FakeJiraClient`: em memória, usado nos testes e no replay (o replay **nunca** toca o Jira real).
- `McpJiraClient`: cada operação é um turno curto de um agente barato do Claude Code **só com as cinco ferramentas do
  Atlassian MCP** (`getJiraIssue`, `getTransitionsForJiraIssue`, `transitionJiraIssue`, `addCommentToJiraIssue`,
  `getAccessibleAtlassianResources`), sem ferramentas nativas (`tools: []`), sem arquivos de config, skills ou plugins.
  Como o conteúdo do card é texto não confiável, um guard (`guardJiraTool`) confere **cada chamada**: ferramenta da
  lista, só o card da operação, só os campos esperados, só o id de transição e o texto de comentário que o painel pediu.
  O agente só transporta a chamada; a operação também falha se ele não chamar a ferramenta.
- **Por que MCP e não REST:** o login do Jira já está no Atlassian MCP do Claude Code, então não há token novo para
  guardar nem variável de ambiente para o painel. Se esse caminho não servir na sua máquina, o `JiraClient` permite
  trocar por uma versão REST (token em variável de ambiente, nunca no repo); ela **não foi implementada** nesta fase.

**Idempotência.**
1. Antes de mover, lê o status atual; se já estiver no destino, não faz nada (linha "já está em …").
2. Cada evento processado fica registrado por job em `stateFile` (`agilista.processed`). Reiniciar o painel ou reler o log
   não repete ação nem comentário. O registro é feito **antes** de executar: no máximo uma vez. Uma falha vira aviso e
   **não é repetida** (repita à mão no Jira); a única exceção é o merge, que tenta de novo no próximo ciclo se o Jira falhar.

**Merge.** A cada `mergePollMs`, para cada tarefa do painel cujo job está em `mr-open`, o painel consulta o MR com a CLI do
host, já autenticada na máquina: `gh pr view <url> --json state` (GitHub) ou `glab api projects/<projeto>/merge_requests/<n>`
(GitLab). Só `merged` dispara o card para concluído; CLI ausente, sem login ou resposta estranha contam como "não sei" e
nada acontece. O `/qubit cleanup` **não** é rodado.

**Na interface.** Chave **Agilista (Jira)** na lateral. Cada ação vira uma linha tracejada "Agilista …" no grupo da
tarefa (card e transição, ou o comentário); falha vira "Agilista · aviso …".

**Replay.** `npm run replay` liga o agilista com Jira simulado e um mapa de colunas de demonstração (`*`), a menos que o
config tenha um. O fixture tem `jira: "DEMO-1"`; ao aprovar, o card vai a "Code Review" com o comentário do MR e, uns
4 s depois, a "Concluído" (MR simulado como mergeado).

## Criação de cards (fase 3)

O agilista **propõe** cards no grupo e **só cria depois que uma pessoa clica Criar**. Nada vai ao Jira antes disso. Ele continua
sem acesso a código e a git, e uma falha no Jira vira aviso (nunca trava o Dev).

**Fluxo**

1. **Proposta.** Na lateral, em *Iniciativas*, a pessoa descreve a iniciativa e clica *Pedir proposta ao agilista*. Abre-se um
   grupo e um modelo barato (`creation.draftModel`, padrão Haiku) redige, **pelo runner e sem ferramentas** (nem nativas nem MCP:
   toda chamada é recusada), uma Story (título, descrição, critérios de aceite) e Sub-Tasks, uma por agente (hoje só `devIos`; o
   modelo de dados e o schema aceitam vários). A saída é **validada contra um schema estrito** (`src/agilista/proposal.ts`): campo
   desconhecido, tipo errado, critério ausente, agente desconhecido ou limite estourado viram **erro visível** no grupo ("Não consegui
   redigir uma proposta válida: …"), sem correção automática.
2. **Aprovação.** A proposta aparece como **cartão editável**: títulos, descrições, critérios e *Remover* Sub-Task (não dá para
   acrescentar Sub-Task nem trocar o agente). O bloco *O que será enviado ao Jira (exato)* é gerado pela mesma função que cria os
   cards (`planIssues`) e atualiza a cada edição. Botões:
   - **Criar**: congela o conteúdo do cartão e cria;
   - **Pedir outra versão**: pede uma nota; o redator recebe a versão anterior (com as suas edições) e a nota, a antiga fica
     "substituída";
   - **Descartar**: fecha a proposta, nada é criado.
3. **Criação.** Só depois de Criar e só com o conteúdo aprovado (`approved`, uma cópia congelada): (a) confere os tipos de issue do
   projeto; (b) busca os cards com o marcador da proposta; (c) cria a **Story**; (d) cria as **Sub-Tasks** com a Story como `parent`.
4. **Fila do Dev.** Com a Sub-Task criada, o botão *Colocar na fila* põe a tarefa na fila do agente dono como
   `/qubit <CHAVE> <título>. <descrição>` (a chave vai no `job.json.jira`, e a fase 2 move o card sozinha). Uma vez por Sub-Task.

**Configuração** (`agents.agilista.creation`; sem ela o agilista não cria cards e a caixa de iniciativas some):

```json
"creation": {
  "project": "PP",
  "draftModel": "claude-haiku-5-5",
  "boards": {
    "PP": { "storyType": "Story", "subtaskType": "Sub-task" }
  }
}
```

| Campo | Significado |
|---|---|
| `project` | chave do projeto onde criar (o **único** em que o guard deixa criar) |
| `boards` | por board (chave do projeto, ou `*`), o nome dos tipos de issue (`storyType`, `subtaskType`). O Jira de cada time nomeia diferente (ex.: `História`/`Subtarefa`); nada está no código |
| `draftModel` | modelo do redator (padrão `claude-haiku-5-5`) |

**Sem duplicar.** Cada proposta tem um id (8 hex); todo card criado leva os labels `qubit-p-<id>` e `qubit-p-<id>-<story|sN>`.
A cada criação ou retomada o painel **busca por `labels = "qubit-p-<id>"`**, junta com o estado local e cria só o que falta. Cobre
falha no meio, reinício do painel e resposta perdida depois de o Jira aceitar. Se a busca falhar, **nada é criado** (sem saber o que
existe, poderia duplicar). O estado por proposta (`created`, `status`, `queued`) fica em `stateFile`; ao reiniciar, uma criação
interrompida vira *criação parada* e o botão **Retomar criação** completa o que falta. O agente também não pode criar duas vezes
na mesma operação (o guard recusa a 2ª chamada).

**Cards parecidos.** Ao redigir, uma busca de `summary ~` (por palavras dos títulos, projeto inteiro, não concluídos) lista no
cartão os cards com título parecido (Jaccard >= 0,5). É aviso: **não bloqueia** a criação. Falha nessa busca vira aviso.

**JiraClient e guard.** O `JiraClient` ganhou `searchIssues(jql)`, `createIssue(input)` e `getIssueTypes(projeto)` (fake e MCP).
O `McpJiraClient` libera só `searchJiraIssuesUsingJql`, `createJiraIssue` e `getJiraProjectIssueTypesMetadata` além das cinco da
fase 2, e o `guardJiraTool` confere cada chamada: na **criação**, `projectKey` = projeto configurado, tipo, título, descrição,
`parent` e `additional_fields` (só `labels`) iguais aos aprovados, nenhum campo a mais; na **busca**, o JQL exato; nos **tipos**,
só o projeto pedido. Ferramenta, campo ou valor fora disso é negado.

**Replay.** `npm run replay` cobre o caminho inteiro com o Jira fake (projeto `DEMO`) e um redator de demonstração: descreva uma
iniciativa, veja a proposta, edite, clique Criar (Story `DEMO-101`, Sub-Task `DEMO-102`) e *Colocar na fila* para a tarefa entrar
na fila do Dev iOS. Nunca toca o Jira real.

**Limitações da fase 3**
- O Jira real **não foi chamado**; os nomes exatos dos parâmetros de `createJiraIssue` (`parent`, `additional_fields`,
  `contentFormat: "markdown"`), de `searchJiraIssuesUsingJql` e `getJiraProjectIssueTypesMetadata` seguem a documentação do Atlassian MCP,
  mas não foram verificados contra a sua conta (o guard nega campo desconhecido, então um nome diferente aparece como erro, não
  como criação errada). Vale testar primeiro em um projeto de sandbox.
- A busca do Jira pode demorar a indexar um card recém-criado; numa retomada imediata, o estado local (`created`) cobre o caso comum,
  e só uma resposta perdida somada a uma retomada instantânea pode, em tese, duplicar.
- A criação não depende da chave liga/desliga do agilista (mover e comentar dependem; criar é sempre uma ação explícita da pessoa).
- Só um projeto por instância (`creation.project`); só o agente `devIos` tem fila. Não preenche responsável, prioridade, sprint nem
  campos obrigatórios próprios do seu projeto (se o Jira exigir um, a criação falha com o erro e a proposta fica em *criação parada*).
- Não atualiza cards quando o spec muda, não há coordenador, outros Devs nem outros provedores (fora do escopo).
- Cada card criado e cada consulta custam um turno do modelo barato (Story + 2 Sub-Tasks = tipos, busca e 3 criações).

## Requisitos

- Node >= 22.19 (ver `.nvmrc`) e `npm`.
- Para rodar jobs de verdade: Claude Code autenticado na máquina (o Agent SDK usa o login do `claude`), o repositório
  iOS com a fábrica instalada (`/qubit init`) e Xcode/simulador, como o perfil `ios` exige.

## Configuração

```bash
cd tools/painel
npm ci
cp painel.config.example.json painel.config.json   # o arquivo real é ignorado pelo git
```

```json
{
  "port": 4777,
  "stateFile": ".state/painel.json",
  "agents": {
    "devIos": {
      "repo": "/caminho/absoluto/do/repositorio-ios",
      "model": "claude-sonnet-5-5",
      "pluginDirs": [],
      "extraTools": []
    }
  }
}
```

| Campo | Significado |
|---|---|
| `port` | porta local (o painel escuta só em `127.0.0.1`) |
| `stateFile` | onde fila e conversas ficam salvas (relativo ao arquivo de config) |
| `agents.devIos.repo` | **obrigatório**, caminho absoluto do repositório onde o `/qubit` roda |
| `agents.devIos.model` | modelo do orquestrador (padrão `claude-sonnet-5-5`, o recomendado pela fábrica) |
| `agents.devIos.pluginDirs` | pastas do plugin `qubit`, se ele não estiver instalado/em `plugins/qubit` do repo |
| `agents.devIos.extraTools` | ferramentas extras (ex.: MCP do Jira) liberadas por nome exato |

`PAINEL_CONFIG=/outro/caminho.json` aponta para outro arquivo de config.

## Subir o painel

```bash
npm start            # http://127.0.0.1:4777, roda o Claude Code de verdade
```

### Demonstração (replay), sem job real

```bash
npm run replay                         # toca o fixture fixtures/jobs/001-exemplo-login
npm run replay -- 003-login            # toca um job terminado de <repo>/factory/jobs/003-login (se o repo estiver na config)
npm run replay -- --speed 50           # mais rápido (padrão 20x sobre os tempos originais)
```

O replay não usa Claude nem o repositório real: grava o `events.jsonl` e o `job.json` aos poucos numa pasta
temporária, como a fábrica faria, e o painel os lê pelo mesmo caminho do modo real. Envie uma tarefa; o job toca até
`approving`, aí aparecem **Aprovar** e **Pedir ajuste** (que toca uma 2ª rodada curta). Aprovar toca o resto e mostra o
link do MR. Várias tarefas mostram a fila; cada uma toca o job com número seguinte (`002-…`).

## Testes

```bash
npm test             # node:test, um comando só (~5 s)
npm run typecheck
```

Cobrem: parser e tail do log (linha incompleta, lixo, outro job, log recriado), fila (um por vez, ordem, cancelar),
máquina de estados dos botões, linha do tempo e fallback, serviço (fila entre tarefas, descoberta do job, Aprovar/
Ajustar/Parar, persistência), adaptador do Claude Code com o SDK simulado (stream, stop, resume, política), replay
ponta a ponta, config e as defesas do servidor HTTP. Agilista: mapa evento→ação, idempotência (mesmo evento duas vezes e
reinício com o estado salvo), card já no destino, job sem chave, falha do Jira virando aviso, detecção de merge com a CLI
simulada, guard do MCP, runner isolado e replay ponta a ponta com o Jira fake.
Fase 3: schema da proposta (válida e inválida), nada criado sem Criar, criação com o conteúdo editado, Story antes das Sub-Tasks com
o pai certo, retomada sem duplicar (falha no meio, resposta perdida, reinício), guard recusando campo, projeto e ferramenta fora do
aprovado, Descartar, Pedir outra versão, tarefa na fila com a chave, rotas HTTP e config.

## Como é feito

```
public/            interface web (HTML + JS puro, sem build), conversa, fila e linha do tempo
src/runner.ts      interface AgentRunner: start(papel, tarefa, cwd, modelo), events(id), stop(id), resume(id, msg)
src/claude-code-runner.ts   adaptador do Claude Agent SDK (único provedor real)
src/replay-runner.ts        adaptador de demonstração
src/queue.ts       fila de um por vez        src/actions.ts   máquina de estados dos botões
src/timeline.ts    linha do tempo + fallback src/service.ts   tarefas, conversa, vigia do job, persistência
src/server.ts      HTTP + SSE em 127.0.0.1
src/agilista/      proposal.ts (schema, plano de criação, parecidos), drafter.ts (redator sem ferramentas), creation.ts
                   (criação retomável), initiatives.ts (grupos, aprovação), decide.ts (evento→ação, puro), boards.ts (mapa de colunas), executor.ts (idempotente), agilista.ts
                   (registro de eventos, merge), merge.ts (gh/glab), jira-client.ts (interface + fake), mcp-jira-client.ts
../factory-core/   código compartilhado com o slack-bot (ver abaixo)
```

- **Código compartilhado.** `events.ts` (parser e tail do log), `jobs.ts`, `mention.ts` (saneamento e job-id) e a política
  de permissão (`policy.ts`, `shell.ts`) foram movidos para `tools/factory-core/` e o slack-bot os reexporta por arquivos
  de uma linha: nada mudou para ele (seus testes continuam passando). O runner **não** foi compartilhado: o do slack-bot
  devolve um resultado único; o do painel precisa de stream, parar e retomar.
- **Permissões do agente** são as do slack-bot: `permissionMode: "default"` + `canUseTool` com a política estrutural (arquivos só
  no repo e nos worktrees da fábrica, `git push` só da branch do job, etc.). Nunca há `bypassPermissions`.
- **Aprovar e Pedir ajuste** abrem uma sessão nova com `/qubit approve|rework …` (o estado está no `job.json`, não na
  sessão), como o slack-bot. `resume` existe na interface e no adaptador (testado), mas a interface web ainda não o usa.
- **Segurança do servidor local**: só `127.0.0.1`; os POSTs exigem Host local, Origin igual (se houver) e `application/json`
  (contra páginas de terceiros e DNS rebinding); CSP restritiva; todo texto de agente/evento entra no DOM por `textContent`;
  a descrição passa pelo mesmo saneamento do slack-bot (sem `/` inicial, sem flag desconhecida, sem `approve`/`rework`).

## Dependências

Nenhuma nova em relação ao `tools/slack-bot` (mesmas versões fixadas):

| Pacote | Por quê |
|---|---|
| `@anthropic-ai/claude-agent-sdk` | roda o Claude Code como agente (adaptador do runner) |
| `typescript`, `tsx`, `@types/node` (dev) | checagem de tipos e execução direta de `.ts`, o mesmo padrão do slack-bot |

Sem framework web (`node:http` + SSE), sem biblioteca de testes (`node:test`), sem `dotenv` (config em JSON).

## Limitações

- **Não foi rodado um job real** contra um repositório iOS: o adaptador do Claude Code foi testado com o SDK simulado e o
  fluxo completo, com o replay. A primeira execução real pode revelar ajustes (permissões, modelo, tempo).
- Um agente só (Dev iOS) e um provedor só (Claude Code). Sem autenticação: quem acessa `127.0.0.1` na máquina manda no painel.
- O painel **não publica a branch do job** (o slack-bot faz `git push` por ele em `push.ts`). Se o `.claude/settings.json`
  do repo negar push ao agente, a branch fica só local até uma pessoa publicar, ou até essa lógica ser movida para o
  `factory-core`.
- Reiniciar o painel interrompe a execução em curso (marcada como falha); as pendentes voltam para a fila. O job da fábrica
  não é desfeito: veja o estado pelo `job.json` e use `/qubit status`.
- O vigia lê o log a cada 1,5 s; o fallback para `job.json` mostra só o estado atual (uma linha), não a história.
- **Agilista, não verificado:** o Jira real **não foi chamado** nesta fase; o `McpJiraClient` foi testado com o SDK e o
  runner simulados. Dúvidas abertas para a primeira execução real: se o Atlassian MCP da sua conta aparece para um agente
  com `settingSources: []` (senão, informe-o em `mcpServers`), os nomes exatos dos parâmetros das ferramentas (o guard
  nega campos desconhecidos) e o formato das transições do seu board.
- O `McpJiraClient` usa um turno de modelo por operação (mover = status + transições + transição = 3 turnos), com custo e
  latência de segundos por ação; o modelo barato mitiga.
- O agilista só vê eventos que o painel leu **enquanto estava ligado e no ar**. Eventos que acontecem com o painel
  desligado ou fora do ar não são recuperados depois (ligar a chave não reprocessa o passado).
- A conferência de merge cobre só tarefas do painel; jobs iniciados fora dele (CLI, Slack) não são acompanhados.
- Um comentário pode ser duplicado só se o painel cair entre o Jira aceitar a chamada e o registro (o registro vem antes).
- Só um job por vez, mesmo com tarefas de repositórios diferentes (só há um repositório na fase 1).
- Estado e conversas em `.state/painel.json` (texto de agente, sem criptografia; ignorado pelo git).

## Pendências para uma pessoa (fase 3)

Nada em `plugins/qubit/`, `factory/`, `.claude/` ou `CLAUDE.md` foi alterado. Para a fase 3:

1. **Conferir no seu Jira** os tipos de issue (`Story`/`Sub-task` ou os nomes em português), campos obrigatórios do projeto e a
   permissão de criar issues para o usuário do Atlassian MCP, e informar `creation` no `painel.config.json`.
2. **Provar com um projeto de sandbox** o `createJiraIssue` com `parent` e `additional_fields.labels` (ver Limitações).

## Pendências para uma pessoa (fase 2)

Nenhuma mudança em `plugins/qubit/`, `factory/`, `.claude/` ou `CLAUDE.md` foi feita (agentes não podem). Para a fase 2:

1. **Acrescentar o campo `jira` na linha do `events.jsonl`** (em `factory-event.sh`). Hoje o painel lê a chave do
   `job.json.jira`, o que basta, mas o campo na linha deixaria o log autossuficiente.
2. **Deixar `FACTORY_JIRA_MR_STATUS` vazio em `factory/config.sh` quando o agilista estiver ligado**: hoje o próprio qubit
   move o card para "PP Code Review" quando o MR abre, e o card ficaria com dois donos.
3. Confirmar o formato do evento de escalação: a fábrica emite `approve error "ESCALATE"` (não `approve waiting`); o agilista
   trata os dois.

Sugestão opcional: acrescentar
`tools/painel` à seção "Comandos" do `CLAUDE.md` (`cd tools/painel && npm test`), pois agentes não podem editar esse arquivo.
