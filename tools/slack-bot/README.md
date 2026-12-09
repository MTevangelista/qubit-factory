# qubit-slack-bot (spike)

Um "teammate" no Slack para a software factory `/qubit`. Você marca o bot com a descrição do que construir, ele roda `/qubit <descrição>` neste repo, narra as fases na thread e, no fim, mostra os botões **Aprovar** e **Rework**.

```
Slack (@bot descrição) -> Bolt Socket Mode -> Claude Agent SDK (cwd = repo) -> /qubit
        ^                                                                       |
        +-- thread: fases lidas de factory/jobs/<id>/job.json (polling) <-------+
        +-- botões: /qubit approve <id>  |  modal -> /qubit rework <id> <nota>
```

> **Precisa rodar num Mac com Xcode.** O perfil da fábrica é `ios` (build e testes via `xcodebuild` e simulador). Não dá para rodar na nuvem nem em Linux. O bot é um processo na sua máquina; Socket Mode não precisa de URL pública.

## O que o spike faz

- `app_mention` com uma descrição inicia um job e responde **na thread**.
- Enquanto roda, faz `tail` de `factory/jobs/<id>/events.jsonl` (log de eventos da fábrica, formato em `factory/README.md`) e posta cada evento na thread: preparação, spec, build, gates, cada revisor, aprovação, MR. Lê só o que foi acrescentado (offset em bytes) e ignora linha incompleta ou fora do contrato. **Fallback:** job sem esse arquivo (anterior ao log) cai no polling de `job.json` a cada 5 s (fase, rodada, agente, linha do gate). O `job.json` continua sendo lido para o estado final e para decidir quando mostrar os botões.
- Ao terminar, posta o resultado. Se o job está em `approving` ou `needs-human`, mostra **Aprovar** (roda `/qubit approve <id>`, que abre o MR; o merge segue sendo seu) e **Rework** (modal pede a nota e roda `/qubit rework <id> <nota>`).
- Um job por vez: a fábrica usa o simulador. Uma segunda menção durante um job recebe "já tem um job rodando".

Fora do spike: cancelar job, fila, mostrar `/qubit status`, continuar de verdade um job cortado por um restart. A motivação do log de eventos está em [`FACTORY-EVENTS.md`](FACTORY-EVENTS.md).

## Requisitos

- macOS com Xcode e o perfil `ios` funcionando (`bash plugins/qubit/scripts/factory-gates.sh info .`).
- **Node 22.19 ou mais novo** (`.nvmrc` pede 22). O `@slack/bolt` 5 usa `undici` 8, que não carrega em Node 23.4 e anteriores à 22.19. Se `node -v` mostra 23.x antigo, instale o 22 LTS: `brew install node@22` ou `nvm install 22`.
- Claude Code autenticado na máquina (`claude` já logado) ou `ANTHROPIC_API_KEY` no ambiente. O Agent SDK usa a mesma autenticação.
- `gh` (ou `glab`) autenticado e remoto `origin`, que a fábrica precisa para publicar a branch e abrir o MR.

## 1. Criar o app no Slack

Num Slack corporativo, criar app pode exigir aprovação de um admin do workspace. Peça cedo.

1. Abra <https://api.slack.com/apps> > **Create New App** > **From scratch**. Dê o nome (ex.: `qubit`) e escolha o workspace.
2. **Socket Mode** (menu lateral): ligue **Enable Socket Mode**. O Slack pede para gerar um **App-Level Token**: nome `socket`, scope `connections:write`. Copie o token `xapp-...` (será o `SLACK_APP_TOKEN`).
3. **OAuth & Permissions** > **Bot Token Scopes**, adicione:
   - `app_mentions:read` (receber as menções)
   - `chat:write` (postar e editar as próprias mensagens, inclusive as efêmeras)
4. **Event Subscriptions**: ligue **Enable Events** e, em **Subscribe to bot events**, adicione `app_mention`. (Em Socket Mode não há Request URL.)
5. **Interactivity & Shortcuts**: ligue **Interactivity** (botões e modal). Também sem URL em Socket Mode.
6. **App Home** (opcional): dê um nome de exibição ao bot.
7. **Install App** > **Install to Workspace** (ou peça ao admin). Copie o **Bot User OAuth Token** `xoxb-...` (será o `SLACK_BOT_TOKEN`).
8. No canal onde o bot vai trabalhar: `/invite @qubit`. Funciona em canal público ou privado, mas o bot só ouve onde foi convidado.

Se você mudar scopes ou eventos depois, reinstale o app (**Install App** > **Reinstall**).

## 2. Descobrir os IDs para a allowlist

- **User ID**: clique no perfil da pessoa > **⋯** > **Copiar ID do membro** (`U...`).
- **Channel ID**: abra o canal > nome do canal no topo > rodapé da janela de detalhes (`C...`).

## 3. Configurar e rodar

```bash
cd tools/slack-bot
cp .env.example .env     # edite o .env: tokens e allowlists
npm install
npm test                 # parser, allowlist e leitura de jobs (não usa Slack)
npm run typecheck
npm start
```

`.env` (o `.env` está no `.gitignore`; o `.env.example` não tem valores):

| Variável | Obrigatória | Para quê |
|---|---|---|
| `SLACK_BOT_TOKEN` | sim | `xoxb-...` |
| `SLACK_APP_TOKEN` | sim | `xapp-...` (Socket Mode) |
| `ALLOWED_USER_IDS` | sim | quem pode pedir jobs. Vazio: o bot **não sobe** |
| `ALLOWED_CHANNEL_IDS` | sim | onde o bot responde. Vazio: o bot **não sobe** |
| `APPROVER_USER_IDS` | não | quem pode clicar Aprovar/Rework. Vazio: os mesmos de `ALLOWED_USER_IDS` |
| `FACTORY_REPO` | não | raiz do repo com `factory/`. Padrão: dois níveis acima do bot |
| `QUBIT_MODEL` | não | modelo do orquestrador. Padrão `claude-sonnet-5-5` (o que `factory/README.md` recomenda) |
| `QUBIT_PLUGIN_DIR` | não | pasta(s) do plugin da fábrica, separadas por vírgula, quando ela não está em `plugins/qubit` do repo (ex.: instalada como plugin). Carregada no SDK e liberada para leitura e scripts |
| `QUBIT_EXTRA_TOOLS` | não | ferramentas extras liberadas por nome exato, separadas por vírgula (ex.: as do Atlassian MCP para mover o card do Jira) |
| `POLL_INTERVAL_SECONDS` | não | intervalo de leitura do estado do job (padrão 5) |
| `STATE_FILE` | não | onde guardar as execuções em andamento (padrão `.state/runs.json`) |

Use a checkout **principal** do repo em `FACTORY_REPO` (onde `factory/config.sh` e `factory/jobs/` vivem), não um worktree do Claude. O `factory/config.sh` precisa estar commitado e com `FACTORY_SCHEME` preenchido, como em qualquer job da fábrica.

Teste: no canal permitido, `@qubit --bug o login crasha com senha vazia`. O bot responde na thread. Prefixos aceitos no início: `--bug`, `--refactor`, `--feature` e uma chave de card (`ABC-123`).

## Segurança

- **Allowlist fail-closed**: pedir job exige usuário **e** canal da lista. Quem não está na lista não recebe resposta (só um `warn` no log). Os botões e o modal checam de novo, a cada clique, o usuário e o canal.
- **Texto do Slack é não confiável**: o parser (`src/mention.ts`) remove menções e `<!channel>`, decodifica e limpa entidades, tira caracteres de controle e invisíveis, junta tudo numa linha e limita o tamanho. Rejeita texto que começa com `/`, flags que não sejam `--bug|--refactor|--feature` e as palavras `approve`, `rework`, `cleanup`, `init`, `next`, `status` no início, para o texto não virar outro comando da skill. Isso reduz o risco, não elimina: a descrição vira instrução para um agente. Por isso a camada abaixo importa.
- **Aprovar e Rework** só aceitam `job-id` no formato da fábrica (`NNN-slug`) que existe em `factory/jobs/` e está num estado compatível. O `job-id` nunca vem do texto livre do usuário.
- **Política de permissão própria (`src/policy.ts`)**: o Agent SDK roda em `permissionMode: "default"` com `canUseTool`, sem `bypassPermissions`. Nenhuma chamada é aprovada por prompt (não há quem responda); cada uma passa pela política, que olha a **estrutura** do comando, não prefixos:
  - **Arquivos**: ler e escrever só dentro do repo e da pasta de worktrees (`<repo>-factory`), mais leitura do plugin da fábrica. Escrita nunca em `.git/`, `.claude/`, `plugins/qubit/` nem, dentro de um worktree de job, em `CLAUDE.md`, `factory/config.sh`, `factory/profiles/`, `factory/lessons.md`. Segredos (`.env`, `*.pem`, `id_rsa`, `.netrc`...) não são lidos.
  - **Bash**: um parser de shell (`src/shell.ts`) quebra o comando em comandos simples, entra em `$(...)`, resolve as atribuições do próprio comando e confere cada um contra uma lista fechada de programas. Negado sem análise: crase, `<(`, `$((`, subshell, heredoc com expansão, aspas abertas, variável desconhecida onde o valor importa (programa, script, caminho de escrita, branch).
  - **git**: sem `-c`, `reset`, `clean`, `rebase`, `stash`, apagar branch nem `config` de escrita. `git push` só com remoto e branch explícitos, **só `feat|fix|refactor/<job-id>`**, nunca force, delete, `--all`, `--mirror`, tags nem a base.
  - **bash**: só `factory-*.sh` das pastas `scripts/` do plugin, sem opções (nada de `-c`). Sem `python3`, `node`, `curl`, `wget`, `sudo`, `ssh`. `gh` e `glab` só para criar e ler PR/MR, nunca merge.
  - **Negado volta ao agente com o motivo** (ex.: "use o caminho absoluto literal"), e aparece na thread como "N ação(ões) negada(s)".
  - **Por que não `dontAsk` com lista de prefixos**: o primeiro comando da skill (`FACTORY_HOME="$(...)"; bash "$FACTORY_HOME/..."`) não casa com nenhum prefixo, e liberar `bash:*` não restringe nada. **Por que não o modo `auto`**: é um classificador de modelo, não determinístico, não testável e dependente do plano. **Por que não só ajustar a skill**: ela foi ajustada (caminhos literais, que também é o certo, já que cada chamada Bash é um shell novo), mas o modelo compõe comandos como quiser; a política é a barreira.
- **Guarda da fábrica**: o SDK carrega `.claude/settings.json` (`settingSources: ["project","local"]`), então o hook `guard.sh` continua valendo.
- **Tokens**: só no `.env`, que está ignorado pelo git. Nada é logado.
- **Mensagens**: tudo que vem do agente ou de arquivo é escapado antes de entrar no mrkdwn, sem menções nem links forjados.

### Limitações que você precisa saber

1. **A política é heurística, não um sandbox.** Ela barra o que consegue entender e nega o resto, mas `swift test` e `xcodebuild test` executam código do projeto, e um agente pode escrever código no worktree e rodá-lo por aí. A guarda da fábrica (`guard.sh`) e a allowlist de quem chama continuam sendo camadas necessárias; para isolamento de verdade, rode o bot num usuário sem acesso a segredos.
2. **`.claude/settings.json` nega `Bash(git push:*)` ao agente.** Uma regra de `deny` vence qualquer `allow`, mesmo no bot, e o spike não altera `.claude/`. O efeito é menor do que parece: o orquestrador publica com `git -C "$WT" push ...`, que essa regra não pega (ela casa pelo prefixo `git push`); quem esbarra nela é o `builder`, que faz `git push origin "$BRANCH"`. Para não depender disso, **o próprio bot publica a branch do job** (`src/push.ts`): a cada leitura do estado, se o worktree do job tem commits que o remoto não tem, ele roda `git push origin refs/heads/<branch>:refs/heads/<branch>` e avisa na thread. Garantias iguais às da guarda da fábrica: só a branch `feat|fix|refactor/<job-id>` conferida contra o job, só avanço (nunca force; remoto divergente vira erro no log), nunca a base, sem shell. Na subida o bot também avisa se achar a regra de deny nos settings. Para o builder publicar sozinho, uma pessoa pode remover o `deny` de `git push` do `.claude/settings.json` (a `guard.sh` já bloqueia force push e push na base).
3. **Reinício no meio de um job.** As execuções em andamento ficam em `.state/runs.json` (ignorado pelo git; caminho em `STATE_FILE`). Quando o bot sobe, ele volta a cada thread pendente e diz em que pé o job está: se terminou esperando você (`approving`/`needs-human`), reposta os botões; se já abriu o MR, mostra o link; se foi cortado no meio de uma fase, avisa que a execução foi interrompida (o processo do agente morre junto com o bot e a fábrica não tem comando de "continuar"). Os botões de mensagens antigas continuam funcionando depois do restart, porque o estado vem do `job.json` e não da memória do bot. Quem for reiniciar o bot com um job rodando perde esse job, então espere terminar.
4. Jobs de horas ocupam o processo todo, e o bot atende um por vez.

## Estrutura

```
src/index.ts      sobe o app (dotenv + Socket Mode)
src/app.ts        handlers: app_mention, botões, modal; um job por vez; watcher de fase
src/config.ts     env, allowlists, contexto da política
src/policy.ts     política de permissão do agente (canUseTool)
src/shell.ts      parser de shell usado pela política
src/allowlist.ts  isAllowed / isApprover (fail-closed)
src/mention.ts    parser e saneamento do texto, validação de job-id, prompts
src/push.ts       publica a branch do job (só avanço, só a branch do job)
src/state.ts      RunStore: execuções em andamento em disco
src/recovery.ts   retoma as threads pendentes na subida
src/preflight.ts  avisa se o projeto nega git push ao agente
src/events.ts     leitura incremental de events.jsonl (offset em bytes)
src/jobs.ts       leitura de factory/jobs/<id>/job.json e descrição das mudanças
src/runner.ts     Claude Agent SDK query() em modo restrito
src/messages.ts   blocos do Slack (botões, modal) e escape
test/             node:test, sem Slack
```

## O que foi testado, e o que não

Testado (`npm test`, `npm run typecheck`, `npm run build`): parser da menção (flags, links, `<!channel>`, controles, tamanho, palavras reservadas), validação de `job-id`, allowlist (fail-closed, aprovadores), `loadConfig` (recusa subir sem allowlist ou com token no formato errado), leitura e descrição do estado do job a partir de arquivos de exemplo, push da branch do job contra um remoto git real (publica, não repete, recusa a base e branch errada, não força), `RunStore` e a mensagem de retomada por estado do job.

**Validado fora do Slack, com o `runQubit` do bot e a mesma política:** um job `/qubit` trivial num projeto Swift de rascunho, até o veredito do approver (`approving`): spec, build, gates, 3 revisores e approver, ~6 min e ~US$ 1,80. A política negou 12 chamadas durante o job (loops `for`, caminhos relativos depois de `cd`, `sed -i`, `rm` fora do repo, `git worktree remove --force`) e o agente seguiu com comandos aceitáveis a partir do motivo devolvido. Um bug apareceu e foi corrigido: argumentos do script (`--force` do contador de agentes) eram tratados como opções do `bash`.

**Não testado** (precisa de Slack real, Claude autenticado e um job de verdade):

- conexão Socket Mode, recebimento de `app_mention`, posts na thread;
- botões, `chat.update`, modal e `views.open`/submissão;
- a chamada real ao Agent SDK a partir de uma mensagem do Slack (o `runQubit` foi validado sem Slack, acima);
- o formato real do `job.json` em jobs longos e o impacto do polling;
- `createApp` na máquina em que foi escrito: o teste foi **pulado** porque lá o Node é 23.4 (abaixo de 22.19, exigido pelo undici do Bolt). Rode `npm test` no Node 22+ para ele executar.
