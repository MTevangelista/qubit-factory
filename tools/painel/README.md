# Painel de agentes (fases 1 e 2)

Painel local, parecido com um chat de equipe, que **só lê e comanda a fábrica `/qubit`**: não reescreve nada dela.
Na fase 1 existe um único agente, o **Dev iOS**, que recebe uma tarefa e roda `/qubit <descrição>` no repositório
iOS configurado. Na **fase 2** entra o **agilista**, que move e comenta cards do Jira reagindo aos eventos da fábrica
(seção [Agilista](#agilista-fase-2)). Coordenador, criação de cards, outros Devs e outros provedores ficam para as próximas fases.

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

Agente que **só mexe no Jira**: não tem acesso a código nem a git. Reage ao `events.jsonl` e ao `job.json`; **não cria nem
edita cards** (fase 3). Falha no Jira vira aviso na conversa e nunca trava o Dev.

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

## Como é feito

```
public/            interface web (HTML + JS puro, sem build), conversa, fila e linha do tempo
src/runner.ts      interface AgentRunner: start(papel, tarefa, cwd, modelo), events(id), stop(id), resume(id, msg)
src/claude-code-runner.ts   adaptador do Claude Agent SDK (único provedor real)
src/replay-runner.ts        adaptador de demonstração
src/queue.ts       fila de um por vez        src/actions.ts   máquina de estados dos botões
src/timeline.ts    linha do tempo + fallback src/service.ts   tarefas, conversa, vigia do job, persistência
src/server.ts      HTTP + SSE em 127.0.0.1
src/agilista/      decide.ts (evento→ação, puro), boards.ts (mapa de colunas), executor.ts (idempotente), agilista.ts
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

## Pendências para uma pessoa

Nenhuma mudança em `plugins/qubit/`, `factory/`, `.claude/` ou `CLAUDE.md` foi feita (agentes não podem). Para a fase 2:

1. **Acrescentar o campo `jira` na linha do `events.jsonl`** (em `factory-event.sh`). Hoje o painel lê a chave do
   `job.json.jira`, o que basta, mas o campo na linha deixaria o log autossuficiente.
2. **Deixar `FACTORY_JIRA_MR_STATUS` vazio em `factory/config.sh` quando o agilista estiver ligado**: hoje o próprio qubit
   move o card para "PP Code Review" quando o MR abre, e o card ficaria com dois donos.
3. Confirmar o formato do evento de escalação: a fábrica emite `approve error "ESCALATE"` (não `approve waiting`); o agilista
   trata os dois.

Sugestão opcional: acrescentar
`tools/painel` à seção "Comandos" do `CLAUDE.md` (`cd tools/painel && npm test`), pois agentes não podem editar esse arquivo.
