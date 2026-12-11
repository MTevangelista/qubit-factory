# Painel de agentes (fases 1 a 4)

Painel local, parecido com um chat de equipe, que **só lê e comanda a fábrica `/qubit`**: não reescreve nada dela.
Na fase 1 existe um único agente, o **Dev iOS**, que recebe uma tarefa e roda `/qubit <descrição>` no repositório
iOS configurado. Na **fase 2** entra o **agilista**, que move e comenta cards do Jira reagindo aos eventos da fábrica
(seção [Agilista](#agilista-fase-2)). Na **fase 3** o agilista também **cria cards a partir da conversa, sempre com aprovação**
(seção [Criação de cards](#criação-de-cards-fase-3)). Na **fase 4** o painel passa a ter **vários agentes Dev**, cada um no
seu repositório, e um **coordenador** que distribui uma iniciativa entre eles (seção
[Vários agentes e coordenador](#vários-agentes-e-coordenador-fase-4)). Outros provedores ficam para a fase 5.

## O que tem

- **Grupo por tarefa**: uma conversa por tarefa, com a mensagem da pessoa e a atividade do agente ao vivo
  (comando rodando, arquivo sendo editado, texto), mais o botão **Parar**.
- **Fila de cada agente**: *Rodando*, *Na fila* e *Concluídas*. **Um job por vez por agente**: tarefa nova entra no fim
  da fila dele. Aprovar e Pedir ajuste também passam pela fila. Agentes diferentes rodam em paralelo (exceto num grupo exclusivo).
- **Linha do tempo** lida de `factory/jobs/<id>/events.jsonl` (leitura incremental por offset, ignora linha
  incompleta e linha fora do contrato). Sem o arquivo, cai no `job.json`.
- **Aprovar** (`/qubit approve <id>`) e **Pedir ajuste** (pede uma nota e roda `/qubit rework <id> <nota>`),
  mostrados só quando o job está em `approving` ou `needs-human` e a tarefa não tem execução em andamento.
- **Link do MR** quando o `job.json` tem `mr` (só `http(s)`).
- **Modo replay**: demonstração sem rodar job real.

## Vários agentes e coordenador (fase 4)

### Agentes Dev configuráveis

O `devIos` fixo virou uma **lista de agentes** em `agents.devs`. Cada agente é um repositório com a fábrica `/qubit` instalada;
a stack **não é fixada no código**: o perfil (`ios`, `android`, `python`…) é lido do `factory/config.sh` do próprio repositório
(`FACTORY_PROFILE=`, lido como texto, sem executar o arquivo) e só é exibido; quem o aplica é a fábrica.

```json
"agents": {
  "devs": [
    { "id": "backend", "name": "Dev Backend", "repo": "/abs/api", "model": "claude-sonnet-5-5" },
    { "id": "android", "name": "Dev Android", "repo": "/abs/android", "exclusiveGroup": "emulador" },
    { "id": "ios", "name": "Dev iOS", "repo": "/abs/ios", "exclusiveGroup": "ios-simulator", "pluginDirs": [], "extraTools": [] }
  ],
  "coordinator": { "model": "claude-haiku-5-5" }
}
```

| Campo | Significado |
|---|---|
| `id` | obrigatório e único (letras, números, `-` e `_`; até 32). É a identidade do agente nas filas, nos planos e no registro do agilista |
| `name` | nome mostrado na interface (padrão: o `id`) |
| `repo` | obrigatório, caminho absoluto |
| `model`, `pluginDirs`, `extraTools` | como eram no `devIos` (padrão do modelo: `claude-sonnet-5-5`); cada agente tem a **sua** política de permissão |
| `exclusiveGroup` | opcional: agentes com o mesmo grupo nunca rodam juntos (ver abaixo) |
| `coordinator.model` | modelo barato que redige o plano de distribuição (padrão `claude-haiku-5-5`) |

**Como adicionar um agente:** (1) instale a fábrica no repositório (`/qubit init <perfil>` nele); (2) acrescente um item em `agents.devs`
com `id`, `repo` e, se ele compartilhar um recurso (simulador, emulador, porta) com outro agente, o mesmo `exclusiveGroup`; (3)
reinicie o painel. Ele aparece na barra lateral com o estado.

**Config antiga.** Um config só com `agents.devIos` continua funcionando: é migrado na leitura para um agente de id `devIos` e nome
"Dev iOS" (o id `devIos` mantém as chaves antigas do estado salvo e do registro do agilista). Usar `devs` e `devIos` juntos é erro.

**Validação na inicialização.** Para cada agente o painel confere que o repositório existe e tem `factory/config.sh`. Um agente
inválido sobe **desabilitado, com o motivo** na barra lateral (não aceita tarefa), e os outros sobem normalmente.

### Filas e concorrência

- Cada agente tem **a própria fila, com um job por vez**.
- Agentes diferentes rodam **em paralelo**, a não ser que estejam no **mesmo grupo exclusivo** (`src/exclusive.ts`): aí um espera o outro
  (estado *esperando grupo exclusivo*). A vaga do grupo é entregue **na ordem em que foi pedida (FIFO)**; quem termina e já tem outro
  job volta para o **fim** da fila do grupo, então ninguém fica para trás para sempre (sem starvation). Dois grupos diferentes não se afetam.
- Parar ou falhar num agente não afeta os outros: a vaga do grupo é devolvida e passa ao próximo. Parar quem espera o grupo
  desiste do pedido sem segurar a vaga de ninguém.
- O perfil `ios` usa o simulador: é por isso que os agentes que o usam devem estar no mesmo grupo (o painel não adivinha isso por perfil).

### Coordenador

O coordenador distribui uma **iniciativa** entre os agentes, **sempre com a sua aprovação**:

1. Na barra lateral, *Pedir plano ao coordenador* (ou, num grupo do agilista com os cards já criados, *Distribuir entre os agentes*).
2. Um modelo barato, **sem nenhuma ferramenta**, recebe a lista dos agentes (id, nome, perfil, repositório) e redige o plano. A saída é
   **validada contra um schema estrito** (`src/coordinator/plan.ts`): agente inexistente ou desabilitado, **tarefa sem dono**, **ciclo de
   dependência**, dependência desconhecida, id repetido ou campo extra são **recusados com o erro visível na conversa** (nada é corrigido
   ou adivinhado, nada entra em fila). O texto da iniciativa é tratado como dado, nunca como instrução.
3. O plano aparece como **cartão editável** (mesmo padrão da proposta da fase 3): título, descrição e dependências (`dependsOn`) editáveis,
   tarefas removíveis; dono e chave do Jira não mudam; o servidor revalida toda edição. Botões **Aprovar e enfileirar**, **Pedir outra
   versão** e **Descartar**. **Nada entra em fila sem Aprovar.**
4. Depois de aprovado, cada tarefa entra na fila do seu agente dono (`/qubit [CHAVE] <título>. <descrição>`). Uma tarefa com `dependsOn`
   **só entra na fila quando cada dependência chega a `mr-open`** (o MR foi aberto; `approving` ainda não basta, falta a sua aprovação
   no agente dono). Se uma dependência **falha** ou é **escalada** (`failed`/`needs-human`, ou a execução falhou ou foi parada), as dependentes
   ficam **bloqueadas, com o motivo visível**, até a pessoa decidir: **Liberar mesmo assim**, **Cancelar** (as dependentes dela ficam
   bloqueadas até decidir também), ou resolver a dependência (por exemplo com *Pedir ajuste*): quando ela chegar a `mr-open`, as dependentes saem do bloqueio sozinhas.
5. O coordenador **não comanda os agentes**: ele só enfileira tarefas aprovadas e lê o estado do job de cada um (`job.json`), como o
   painel e o agilista. Nenhum agente fala com outro.

**Com as Sub-Tasks da fase 3 como base.** Quando a proposta do agilista já tem Sub-Tasks com dono e os cards foram criados, *Distribuir*
usa **essas Sub-Tasks como as tarefas** (mesmos donos, títulos, descrições e chaves do Jira, que vão no `/qubit`). O redator só propõe as
dependências; se ele inventar outra divisão ou trocar um dono, o plano é recusado. Tarefas distribuídas assim ficam marcadas como
"já na fila" na oferta da fase 3, e vice-versa (a distribuição é recusada se parte das Sub-Tasks já foi para a fila pela oferta).

### Interface

- **Barra lateral:** cada agente com o seu estado: *ocioso*, *fazendo*, *esperando grupo exclusivo*, *bloqueado* (tem tarefa do plano bloqueada
  e nada na fila) ou *desabilitado* (com o motivo). Clicar num agente mostra a fila dele e a nova tarefa vai para ele.
- **Time:** quadro com as tarefas de todos os agentes por estado (esperando dependência, bloqueada, esperando grupo, na fila, fazendo, esperando
  você, MR aberto, falhou ou cancelada).
- **Iniciativa:** o grupo mostra o plano, a atividade recente de todos os agentes envolvidos e o **placar**, por exemplo *2 de 3 MRs abertos*
  (tarefas canceladas não contam).

### Agilista com vários agentes

As ações da fase 2 valem para jobs de **qualquer** agente: o painel de cada agente entrega os eventos com o repositório certo para ler o
`job.json`, a conversa certa para a linha do agilista e uma **chave de registro com o id do agente** (`<agente>:<job>`), porque o mesmo id de
job (`001-…`) pode existir em repositórios diferentes. A oferta da fase 3 *Colocar na fila* põe cada Sub-Task na fila do **agente dono**.

## Dashboard e escritório no painel

O painel também serve o **dashboard** e o **escritório** da fábrica de cada agente, em `/f/<id-do-agente>/dashboard.html` e
`/f/<id-do-agente>/office.html` (links embaixo de cada agente na barra lateral). Não é preciso subir o `factory-serve.py` nem o
`http.server`: um servidor só, uma fila só.

- As páginas vêm dos templates do plugin (`plugins/qubit/templates/`, sempre a versão atual) e os dados, do
  `factory/jobs/` do repositório do agente (só leitura; só `.json`, `.jsonl`, `.md`, `.log` e `.txt`, sem sair da pasta).
- No painel **Esperando por você**, **Aprovar** e **Ajustar** entram na **fila do agente**, como os botões da conversa: um job por
  vez, sem aprovar duas vezes. Um job que começou fora do painel (no terminal) ganha uma tarefa na hora, com a linha do tempo que
  já existia, e o link **ver no painel** abre a conversa dela.
- **Limpar** aparece nos jobs em `mr-open`: depois que você faz o merge no remoto, ele roda `plugins/qubit/scripts/factory-cleanup-finish.sh`
  (sem Claude). O script confere o merge e só então apaga o worktree, a branch local e a remota; grava `status: merged`, o evento
  `cleanup done` e a saída em `factory/jobs/<id>/cleanup.md`. Se o merge não for confirmado (MR aberto, ou squash merge sem a CLI do
  host), nada é apagado: aí use `/qubit cleanup <id>` no Claude, que confere o MR pela ferramenta MCP do host.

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
- Só um projeto por instância (`creation.project`); a Sub-Task vai para a fila do agente dono (fase 4). Não preenche responsável, prioridade, sprint nem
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
    "devs": [
      { "id": "ios", "name": "Dev iOS", "repo": "/caminho/absoluto/do/repositorio-ios", "model": "claude-sonnet-5-5", "pluginDirs": [], "extraTools": [] }
    ]
  }
}
```

| Campo | Significado |
|---|---|
| `port` | porta local (o painel escuta só em `127.0.0.1`) |
| `stateFile` | onde fila e conversas ficam salvas (relativo ao arquivo de config) |
| `agents.devs[]` | lista de agentes Dev: `id`, `repo` (obrigatórios), `name`, `model`, `pluginDirs`, `extraTools`, `exclusiveGroup` ([detalhes](#vários-agentes-e-coordenador-fase-4)) |
| `agents.coordinator.model` | modelo do redator do plano (padrão `claude-haiku-5-5`) |
| `agents.devIos` | **formato antigo** (fases 1 a 3), ainda aceito: vira um agente `devIos` |

`PAINEL_CONFIG=/outro/caminho.json` aponta para outro arquivo de config.

## Subir o painel

```bash
npm start            # http://127.0.0.1:4777, roda o Claude Code de verdade
```

O dashboard e o escritório de cada agente ficam no mesmo endereço, em `/f/<id>/dashboard.html` e `/f/<id>/office.html`.

### Demonstração (replay), sem job real

```bash
npm run replay                         # toca o fixture fixtures/jobs/001-exemplo-login
npm run replay -- 003-login            # toca um job terminado de <repo>/factory/jobs/003-login (se o repo estiver na config)
npm run replay -- --speed 50           # mais rápido (padrão 20x sobre os tempos originais)
```

O replay não usa Claude nem o repositório real: grava o `events.jsonl` e o `job.json` aos poucos numa pasta
temporária, como a fábrica faria, e o painel os lê pelo mesmo caminho do modo real. Na fase 4 o replay sobe **três agentes simulados** (Dev Backend, Dev Android e Dev iOS, com Android e iOS no grupo exclusivo
`emulador`), cada um num repositório temporário com um `factory/config.sh` de mentira (de onde sai o perfil). Para ver o coordenador:
*Pedir plano ao coordenador* com uma descrição; o redator de demonstração (sem modelo) propõe backend e Android em paralelo e o iOS
dependendo do backend (`t3` depende de `t1`). Aprove o plano: backend e Android começam juntos e o iOS espera; quando cada job
chega a *aguardando você*, clique **Aprovar** no agente dono; assim que o MR do backend abre (`mr-open`), o iOS entra na fila (e, se o
Android ainda estiver rodando, espera o grupo `emulador`). O placar mostra *N de 3 MRs abertos*. Envie uma tarefa avulsa; o job toca até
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
Fase 4: migração do config antigo, agente inválido desabilitado sem derrubar os outros, paralelismo entre agentes e exclusão no grupo
(inclusive justiça e parar/falhar sem afetar os demais), schema do plano (agente inexistente, ciclo, tarefa sem dono), nada em fila sem
aprovação, `dependsOn` liberando em `mr-open` e bloqueando quando a dependência falha ou é escalada, Sub-Tasks da fase 3 como base, placar,
agilista com vários agentes (ids de job iguais), estado salvo (formato antigo e novo) e rotas HTTP.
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
src/exclusive.ts   grupos exclusivos (FIFO)   src/agents.ts    validação dos agentes (repo + fábrica instalada)
src/team.ts        time: um painel por agente, grupos, coordenador, estado salvo, quadro Time
src/coordinator/   plan.ts (schema, ciclos, base), planner.ts (redator sem ferramentas), coordinator.ts (plano, aprovação, dependências, placar)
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
- Um provedor só (Claude Code; outros ficam para a fase 5). Sem autenticação: quem acessa `127.0.0.1` na máquina manda no painel.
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
- **Fase 4, não verificado com agentes reais:** só foi exercitado com runners simulados e o replay (três agentes, um grupo, uma dependência);
  nenhum job real rodou em vários repositórios, e o redator do plano real (modelo barato sem ferramentas) não foi chamado.
- Grupos exclusivos são **declarados no config**; o painel não os deduz do perfil (dois agentes `ios` no mesmo simulador sem `exclusiveGroup` rodariam juntos).
- A exclusão vale **dentro do painel**: jobs iniciados fora dele (CLI, Slack) ou por outra instância do painel não participam da fila nem do grupo.
- `dependsOn` mede o `mr-open` lendo o `job.json` do agente dono (a cada mudança nos painéis e a cada 3 s). Mudança no `job.json`
  fora do painel (por exemplo um `/qubit approve` na CLI) é percebida na próxima reavaliação.
- Um plano aprovado não pode ser reeditado: para mudar a divisão depois, cancele as tarefas ainda não enfileiradas e peça outra iniciativa.
  Tarefa já na fila de um agente só é parada no painel dele. Um plano por iniciativa pode estar aprovado.
- O coordenador não atualiza cards quando o spec muda (fora do escopo) nem cria cards: só usa os que o agilista já criou.
- Com o agente `devIos`, o registro do agilista mantém as chaves antigas (`<job>`); os demais usam `<agente>:<job>`. Renomear o `id` de um
  agente perde o histórico dele no registro (o agilista pode repetir um comentário) e as tarefas salvas ficam sob o id antigo.
- Estado e conversas em `.state/painel.json` (texto de agente, sem criptografia; ignorado pelo git).

## Pendências para uma pessoa (fase 4)

Nada em `plugins/qubit/`, `factory/config.sh`, `factory/profiles/`, `factory/lessons.md`, `.claude/` ou `CLAUDE.md` foi alterado. Para a fase 4:

1. **Instalar a fábrica (`/qubit init`) em cada repositório** que virar agente e conferir o `FACTORY_PROFILE` no `factory/config.sh` dele.
2. **Declarar os `exclusiveGroup`** dos agentes que compartilham simulador/emulador. O painel não detecta isso sozinho; se a fábrica
   passar a expor o recurso compartilhado de cada perfil (por exemplo `FACTORY_SHARED_RESOURCE` em `factory-gates.sh info`), o painel poderia
   derivar o grupo em vez de pedir ao config (mudança em `plugins/qubit/`, que agentes não fazem).
3. Sugestão: um modo de `factory-gates.sh info` que o painel possa chamar para validar o repositório inteiro (hoje ele só confere o
   `factory/config.sh`, de forma leve, sem executar nada).
4. Conferir o fluxo com dois repositórios reais (um com o simulador) antes de confiar nos grupos.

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
