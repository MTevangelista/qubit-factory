# Painel de agentes (fase 1)

Painel local, parecido com um chat de equipe, que **só lê e comanda a fábrica `/qubit`**: não reescreve nada dela.
Na fase 1 existe um único agente, o **Dev iOS**, que recebe uma tarefa e roda `/qubit <descrição>` no repositório
iOS configurado. Jira/agilista, coordenador, outros Devs e outros provedores ficam para as próximas fases.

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
ponta a ponta, config e as defesas do servidor HTTP.

## Como é feito

```
public/            interface web (HTML + JS puro, sem build), conversa, fila e linha do tempo
src/runner.ts      interface AgentRunner: start(papel, tarefa, cwd, modelo), events(id), stop(id), resume(id, msg)
src/claude-code-runner.ts   adaptador do Claude Agent SDK (único provedor real)
src/replay-runner.ts        adaptador de demonstração
src/queue.ts       fila de um por vez        src/actions.ts   máquina de estados dos botões
src/timeline.ts    linha do tempo + fallback src/service.ts   tarefas, conversa, vigia do job, persistência
src/server.ts      HTTP + SSE em 127.0.0.1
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
- Só um job por vez, mesmo com tarefas de repositórios diferentes (só há um repositório na fase 1).
- Estado e conversas em `.state/painel.json` (texto de agente, sem criptografia; ignorado pelo git).

## Pendências para uma pessoa

Nenhuma mudança em `plugins/qubit/`, `factory/`, `.claude/` ou `CLAUDE.md` foi necessária. Sugestão opcional: acrescentar
`tools/painel` à seção "Comandos" do `CLAUDE.md` (`cd tools/painel && npm test`), pois agentes não podem editar esse arquivo.
