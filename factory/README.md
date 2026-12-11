# Software factory (independente de linguagem)

Uma skill orquestradora, 9 subagentes e arquivos markdown como estado. Você pede uma feature, um bug ou um refactor; os agentes escrevem o spec, constroem em uma branch própria, passam por gates determinísticos, são revisados e então aprovados (a fábrica abre o MR; o merge é seu, no remoto) ou escalados para você.

A stack vem de um **perfil** (`FACTORY_PROFILE` em `factory/config.sh`): `ios`, `android`, `web`, `python` ou `generic`. O perfil define os comandos padrão dos gates e as convenções e checklists dos agentes. Veja [`profiles/README.md`](profiles/README.md) para criar um novo.

## Uso

```
/qubit <descrição>                   # tipo inferido
/qubit ABC-123 [descrição]           # job ligado a um card do Jira (sem descrição, o card vira a descrição)
/qubit --bug <descrição>             # bug: teste de regressão obrigatório
/qubit --refactor <descrição>        # refactor: sem mudar comportamento nem testes existentes
/qubit next                          # primeiro item não marcado de factory/backlog.md
/qubit status
/qubit approve <job-id>              # sua aprovação para abrir o MR de um job em approving (APPROVE do approver) ou needs-human (não faz merge)
/qubit rework <job-id> <nota>        # devolve ao builder com a sua nota
/qubit cleanup [job-id]              # limpa jobs com MR mergeado (worktree, branches, caches)
```

Dashboard: `python3 plugins/qubit/scripts/factory-serve.py` e abra http://localhost:8000/dashboard.html. Sem ações, só leitura: `python3 -m http.server -d factory 8000`.
Com o [painel de agentes](../tools/painel/README.md), as mesmas páginas ficam em `http://127.0.0.1:4777/f/<agente>/dashboard.html` e as ações entram na fila do agente (um servidor só).
Limpar: nos jobs em `mr-open`, depois do merge no remoto, **Já mergeei: limpar** roda `factory-cleanup-finish.sh` (sem Claude): confere o merge e só então apaga worktree e branches, grava `status: merged` e o evento `cleanup done`. Sem merge confirmado, nada é apagado.
Esperando por você: no dashboard (no topo) e no escritório (na lateral), o painel lista os jobs em `approving`, `needs-human` e `failed` (e os MRs abertos), com o motivo do `decision.md`. **Aprovar** roda `claude -p "/qubit approve <id>"` (pede confirmação, porque abre o MR) e **Ajustar** abre uma caixa para a nota e roda `claude -p "/qubit rework <id> <nota>"`. O Claude roda em segundo plano na raiz do projeto, com `--permission-mode auto` (troque com `FACTORY_SERVE_CLAUDE_ARGS`; o binário com `FACTORY_CLAUDE_BIN`), e a saída fica em `factory/jobs/<id>/actions/<hora>-<ação>.log`. O servidor só escuta em 127.0.0.1, aceita uma ação por job de cada vez e confere o status no `job.json` antes de rodar. Com o `http.server` puro, os botões copiam o comando para você colar no Claude.
Escritório (planta isométrica, uma sala por fase): http://localhost:8000/office.html. Para demo sem rodar job, toque um job terminado: `office.html?replay=<job-id>&speed=20` (esperas longas são encurtadas; `speed` padrão 20). Os dois leem os mesmos dados via `factory-data.js` e mostram o mesmo painel via `factory-inbox.js` (cópias do template, como o `dashboard.html`).

## O loop

```
INIT (worktree + push da branch + baseline) -> SPEC -> BUILD -> GATES --FAIL--> BUILD
                                                 |
                                               PASS
                                                 v
                      REVIEW (paralelo) --CHANGES--> BUILD   (até max_rounds)
                                                 |
                                               PASS
                                                 v
                 APPROVE -> gates de novo -> approving (espera /qubit approve)   |  ESCALATE -> needs-human
                                                 |
                                 /qubit approve (pessoa) -> MR (mr-open) + card do Jira
                                                 |
                                   merge no remoto (pessoa)
                                                 v
                                LIMPEZA (/qubit cleanup ou início do próximo job) -> merged
```

## Branch, push e MR

- **Branch do job:** `<type>/<job-id>`, no padrão conventional commits: `feat/` (feature), `fix/` (bug) ou `refactor/`. Ex.: `feat/003-login-biometrico`.
- **Push:** logo depois de criar a branch (`-u origin <branch>`) e depois de cada commit do builder. Nunca force push, nunca push na branch base.
- **MR:** só com `/qubit approve <job-id>` (depois de um `APPROVE`, o job fica em `approving` esperando você). O orquestrador abre o MR da branch do job para a branch base com `gh` (GitHub) ou `glab` (GitLab). Título `type(escopo): resumo` em inglês; descrição a partir de `decision.md`. O link fica em `job.json.mr` e o status vira `mr-open`.
- **Jira:** se o pedido trouxer a chave do card (`/qubit ABC-123 ...`), o card vai para `FACTORY_JIRA_MR_STATUS` quando o MR abre (Atlassian MCP). Falha no Jira só gera aviso.
- **Merge:** é de uma pessoa, no remoto. A fábrica nunca faz merge na branch base.
- **Limpeza:** `plugins/qubit/scripts/factory-cleanup.sh` confirma o merge (CLI do host ou `git`) e apaga worktree, branch local, branch remota e caches do perfil (no `ios`, o DerivedData do worktree). Roda no `/qubit cleanup` e no começo de cada job novo; o job vira `merged`.

## Agentes

| Agente | Modelo / effort | Papel | Escreve |
|---|---|---|---|
| orquestrador (`/qubit`) | **o da sessão**: use Sonnet 5.5 ou Haiku 5.5 | dispara agentes, lê primeiras linhas, atualiza `job.json` | `job.json` |
| `spec-writer` | Opus 5.5 (`claude-opus-5-5`) / high | spec com ACs verificáveis | `spec.md` |
| `builder` | Opus 5.5 (`claude-opus-5-5`) / high | implementa com testes, no worktree; push depois de cada commit | commits + `build.md` |
| `reviewer-tests` | Opus 5.5 (`claude-opus-5-5`) / high | verifica ACs e testes **sem ler `build.md`** | `review-tests.md` |
| `reviewer-code` | Sonnet 5.5 (`claude-sonnet-5-5`) / medium | correção, concorrência, performance | `review-code.md` |
| `reviewer-security` | Opus 5.5 (`claude-opus-5-5`) / high | segredos, armazenamento, rede, entrada, privacidade (conforme o perfil) | `review-security.md` |
| `reviewer-ui` | Sonnet 5.5 (`claude-sonnet-5-5`) / medium | fonte escalável, tema, layout, acessibilidade técnica (só se `UI: yes`) | `review-ui.md` |
| `reviewer-ux` | Sonnet 5.5 (`claude-sonnet-5-5`) / medium | fluxo, estados, guias da plataforma (só se `UI: yes` e não for refactor) | `review-ux.md` |
| `approver` | Opus 5.5 (`claude-opus-5-5`) / high | confere cada AC; `APPROVE` ou `ESCALATE` | `decision.md` |
| `learner` | Sonnet 5.5 (`claude-sonnet-5-5`) / low | propõe lições comparando com jobs anteriores (só leitura) | nada; o orquestrador grava `lessons.md` |

**Antes de rodar `/qubit`, troque o modelo da sessão para Sonnet 5.5 ou Haiku 5.5.** O orquestrador roda no modelo da sessão e acompanha o job inteiro; os agentes têm `model` (ID exato, não alias) e `effort` fixos no frontmatter, então o custo deles não depende da sessão. Num fluxo equivalente, com a geração anterior de modelos, a diferença medida foi de US$ 2,65 (Haiku) para US$ 43,68 (Opus).

## Garantias e controles

- **Gates sem LLM** (`plugins/qubit/scripts/factory-gates.sh`): segredos no diff, preparação, lint/formato/tipos, build e testes, com os comandos do perfil ou da config. Falha de gate volta ao builder **sem gastar revisores**. Sem comando de teste, os gates falham de propósito.
- **Revisores de UI/UX por perfil:** `factory-gates.sh ui <wt>` responde `UI: yes|no` a partir das regex do perfil; o orquestrador não adivinha quais arquivos são interface.
- **Baseline:** o estado antes do job é registrado; o builder só responde pelo que piorou.
- **Revisores independentes:** não leem `build.md`; rodam o código e conferem o diff.
- **Tipos de job:** bug exige teste que falha antes e passa depois; refactor exige caracterização antes e proíbe alterar testes existentes.
- **Custo:** `max_rounds` e `max_agent_calls` por job (`factory/config.sh`). Cada chamada de agente é registrada em `job.json` (`events`) pelo helper `plugins/qubit/scripts/factory-agent-call.sh`, que o orquestrador roda antes de todo spawn: ele lê modelo e effort do frontmatter do agente, grava o item de forma atômica (com `flock`) e **recusa a chamada (exit 3) quando o teto foi atingido**, então o limite não depende de o orquestrador lembrar de contar. Só o `learner` passa do teto (`--force`).
- **Guarda** (`plugins/qubit/hooks/guard.sh` + `guard_push.py`): bloqueia force push, push na branch base, `rm -rf` amplo e edição de gates/hooks/config/perfis dentro de worktrees.
- **Resiliência:** revisor sem arquivo válido roda de novo uma vez, depois escala; push que falha tem uma nova tentativa; conflito com a branch base tem uma tentativa de integração pelo builder (merge de `origin/<base>`, nunca rebase), depois escala.
- **Contexto do orquestrador:** cada agente termina com um bloco `RELATÓRIO` de até 15 linhas; o orquestrador decide por ele e pela primeira linha dos arquivos, sem ler spec, build, reviews nem decision inteiros. Ele também não manda mensagens de "já acabou?" para agentes em andamento.
- **Saída de build fora do contexto:** agentes com `Bash` usam `factory-gates.sh` (que resume) ou redirecionam build e teste para `factory/jobs/<id>/logs/` e leem só com `rg`, usando o padrão da seção `## Logs` do perfil.
- **Memória:** achados repetidos em 2+ jobs viram linha em `lessons.md` (o `learner` propõe, o orquestrador grava).
- **Autoteste:** `bash plugins/qubit/scripts/factory-selftest.sh` valida agentes, perfis, formatos de veredito, hook e gates sem gastar nenhuma chamada de LLM. Rode depois de mexer em qualquer prompt.
- **Estado:** `factory/jobs/` é local e ignorado pelo git; worktrees ficam em `../<repo>-factory/`.
- **Log de eventos:** cada job grava `factory/jobs/<id>/events.jsonl`, um JSON por linha, só append, escrito pelo orquestrador via `plugins/qubit/scripts/factory-event.sh` a cada transição (init, spec, build, gates, cada revisor, approver, MR, aprendizado, limpeza, falhas e escalações; fases longas têm `started` e fim). Veja [Log de eventos](#log-de-eventos).
- **Plugin:** o código da fábrica fica em `plugins/qubit/`; o projeto guarda só `factory/` e a seção do `CLAUDE.md`. Para outro projeto: instale o plugin e rode `/qubit init` (detalhes no `README.md` da raiz).

## Log de eventos

`factory/jobs/<id>/events.jsonl` é o histórico do job para quem acompanha de fora (o bot do Slack em `tools/slack-bot/`, um painel). `job.json` guarda só o estado atual; o log guarda a sequência.

```json
{"job":"003-login","phase":"gates","status":"failed","summary":"rodada 1: GATES: FAIL","ts":"2026-12-09T14:20:11Z"}
```

| Campo | Valores |
|---|---|
| `job` | id do job (`NNN-slug`) |
| `phase` | `init`, `spec`, `build`, `gates`, `review`, `approve`, `mr`, `learn`, `cleanup` |
| `status` | `started`, `passed`, `failed`, `waiting` (espera a pessoa), `done`, `error` |
| `summary` | uma linha, texto puro, até 200 caracteres, sem segredos. Texto de agente: quem consome o trata como não confiável |
| `ts` | ISO-8601 UTC, com `Z` |

- Quem escreve: só o orquestrador, com `bash plugins/qubit/scripts/factory-event.sh <repo> <job-id> <phase> <status> "<resumo>"`. O helper valida `phase` e `status`, tira quebras de linha e grava a linha numa única escrita `O_APPEND`. Nunca falha o job: erro vira aviso no stderr.
- Quem lê: faz `tail` do arquivo (guarde o offset em bytes). Jobs anteriores ao log não têm o arquivo; leia `job.json` para eles.
- O arquivo fica com o job (local e ignorado pelo git) e sobrevive ao `/qubit cleanup`.
- O dashboard (`python3 -m http.server -d factory 8000`) lê o log: a seção **Agora** mostra os jobs ativos com agente, modelo e chamadas, e cada card ganha a linha do tempo das fases. Job sem `events.jsonl` cai no `job.json`.
- Fases com início e fim: `init` (`started`, `done`/`error`), `spec` (`started`, `done`/`error`), `build` (`started`, `passed`/`failed` por rodada), `gates` (`started`, `passed`/`failed`), `review` (`started`, um `passed`/`failed` por revisor), `approve` (`started`, depois `waiting` no `APPROVE` ou `error` no `ESCALATE`), `mr`, `learn`, `cleanup`.
- Não é chamada de agente: não entra em `events` do `job.json` nem em `max_agent_calls`.

## Limites conhecidos

- Os revisores têm `Bash` e `Write` (precisam rodar testes e gravar a revisão). "Não editar código" é regra de prompt, não barreira técnica; o hook só protege gates, hooks e config.
- A fábrica não espera o CI remoto: o gate local faz esse papel antes do MR. Se houver CI, exija-o no MR (proteção de branch no host).
- Antes de usar de verdade, escolha o perfil e preencha `factory/config.sh` e o `CLAUDE.md` quando o projeto existir.
