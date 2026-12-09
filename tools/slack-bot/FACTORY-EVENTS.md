# Log de eventos JSONL por job

> **Implementado.** O contrato vigente está em `factory/README.md` ("Log de eventos"), o helper em `plugins/qubit/scripts/factory-event.sh` e a leitura no bot em `src/events.ts`. Este arquivo guarda a motivação e a proposta original; onde divergir, vale o `factory/README.md` (por exemplo, o helper valida `phase`/`status` e o job-id).

## Por que

Hoje o estado de um job está em `factory/jobs/<id>/`: `job.json` (status, rodada, MR, e `events`, que só registra **chamadas de agente**), mais `round-<n>/gates.md`, `review-*.md` e `decision.md`. O bot do Slack lê isso por polling e só consegue avisar mudanças de `status`/`round`, o agente mais recente e a primeira linha do `gates.md`.

O que falta:

- Sem **timestamp por fase**, nem duração. `events[].at` existe, mas só para agentes.
- Sem **veredito por revisor** (`reviewer-code: PASS`) como evento: só dá para saber lendo cada `review-*.md`.
- Sem **resumo legível** por transição, para um humano ou um painel.
- `job.json` é reescrito inteiro pelo orquestrador: quem lê pode pegar o arquivo no meio da escrita, e o histórico se perde (só fica o estado atual).

Um log **append-only** resolve os quatro, e serve igual ao Slack e a um painel visual futuro (o `dashboard.html` atual, ou um mod do Habblaud): ambos só fazem `tail` do mesmo arquivo.

## Formato

Um arquivo por job: `factory/jobs/<id>/events.jsonl`. Uma linha JSON por evento, só `append`:

```json
{"job":"003-login-biometrico","phase":"review","status":"passed","summary":"reviewer-code: PASS","ts":"2026-12-09T14:03:21Z"}
```

| Campo | Tipo | Regra |
|---|---|---|
| `job` | string | id do job (`NNN-slug`) |
| `phase` | string | um de: `init`, `spec`, `build`, `gates`, `review`, `approve`, `mr`, `learn`, `cleanup` |
| `status` | string | `started`, `passed`, `failed`, `waiting` (espera a pessoa), `done`, `error` |
| `summary` | string | uma linha, texto puro, até ~200 caracteres, **sem segredo**. Quem consome trata como não confiável |
| `ts` | string | ISO-8601 UTC, com `Z` |

Campos extras opcionais são permitidos e ignorados por quem não os conhece (`round`, `agent`, `verdict`, `mr`). O formato mínimo acima é o contrato.

`factory/jobs/*` já está no `.gitignore`, então o log fica local, como o resto do estado.

### Exemplo de um job completo

```jsonl
{"job":"003-login","phase":"init","status":"done","summary":"worktree e branch feat/003-login publicados","ts":"2026-12-09T14:00:02Z"}
{"job":"003-login","phase":"spec","status":"started","summary":"spec-writer","ts":"2026-12-09T14:00:10Z"}
{"job":"003-login","phase":"spec","status":"done","summary":"5 ACs","ts":"2026-12-09T14:02:40Z"}
{"job":"003-login","phase":"build","status":"started","summary":"rodada 1","ts":"2026-12-09T14:02:45Z"}
{"job":"003-login","phase":"gates","status":"failed","summary":"rodada 1: lint falhou","ts":"2026-12-09T14:20:11Z"}
{"job":"003-login","phase":"build","status":"started","summary":"rodada 2","ts":"2026-12-09T14:20:15Z"}
{"job":"003-login","phase":"gates","status":"passed","summary":"rodada 2","ts":"2026-12-09T14:41:00Z"}
{"job":"003-login","phase":"review","status":"passed","summary":"reviewer-tests: PASS","ts":"2026-12-09T14:50:30Z"}
{"job":"003-login","phase":"approve","status":"waiting","summary":"APPROVE; aguardando /qubit approve 003-login","ts":"2026-12-09T14:58:02Z"}
{"job":"003-login","phase":"mr","status":"done","summary":"https://github.com/org/repo/pull/12","ts":"2026-12-09T15:10:44Z"}
```

## Como emitir

O orquestrador já é o único escritor de `job.json` e atualiza o arquivo "a cada transição". A mudança é emitir uma linha junto com cada atualização.

### 1. Script novo: `plugins/qubit/scripts/factory-event.sh`

```bash
#!/usr/bin/env bash
# Uso: factory-event.sh <repo> <job-id> <phase> <status> <summary>
# Acrescenta uma linha a factory/jobs/<job-id>/events.jsonl. Nunca falha o job: erro vira aviso no stderr.
set -u
REPO="${1:?repo}"; JOB="${2:?job}"; PHASE="${3:?phase}"; STATUS="${4:?status}"; SUMMARY="${5:-}"
DIR="$REPO/factory/jobs/$JOB"
[ -d "$DIR" ] || { echo "factory-event: job $JOB não existe" >&2; exit 0; }
python3 -I - "$JOB" "$PHASE" "$STATUS" "$SUMMARY" >> "$DIR/events.jsonl" <<'PY' || echo "factory-event: falhou" >&2
import json, sys, datetime
job, phase, status, summary = sys.argv[1:5]
ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(json.dumps({"job": job, "phase": phase, "status": status, "summary": summary[:200].replace("\n", " "), "ts": ts}, ensure_ascii=False))
PY
exit 0
```

O `python3` serializa o JSON, então aspas e quebras de linha do `summary` nunca quebram o arquivo. Um `printf` à mão quebraria.

### 2. `plugins/qubit/skills/qubit/SKILL.md`

Na seção **`job.json`**, depois de "Atualize `job.json` a cada transição.", acrescentar:

> A cada transição, rode também `bash "$FACTORY_HOME/scripts/factory-event.sh" "$REPO" <id> <phase> <status> "<resumo de uma linha>"`. Falha aqui nunca muda o job. Pontos de emissão: fim do INIT (`init done`), início e fim do SPEC, início do BUILD de cada rodada, resultado de cada GATES (`passed`/`failed`), veredito de cada revisor (`review`), decisão do approver (`approve waiting` no `APPROVE`; `approve failed` no `ESCALATE`), MR aberto (`mr done` com a URL), LIMPEZA (`cleanup done`) e todo `needs-human` (`<fase> error` com o motivo).

### 3. Autoteste e permissões

- `plugins/qubit/scripts/factory-selftest.sh`: um caso que roda `factory-event.sh` num job temporário e confere que a linha é JSON válido com os 5 campos.
- `.claude/settings.json`: acrescentar `Bash(bash plugins/qubit/scripts/factory-event.sh:*)` ao `allow`, para o orquestrador não pedir permissão a cada evento.

## O que muda no bot quando aplicar

O bot (`src/jobs.ts`) passa a fazer `tail` de `events.jsonl` (guardando o offset em bytes) e posta cada linha na thread, no lugar de comparar `job.json`. O `job.json` continua sendo lido para saber `status` e decidir quando mostrar os botões. Um painel visual lê o mesmo arquivo. Nada em `job.json` muda.

## Pontos em aberto

- **Escrita concorrente:** só o orquestrador escreve, então `>>` basta. Se os subagentes passarem a emitir, `O_APPEND` com linhas curtas (< PIPE_BUF) continua atômico no macOS/Linux.
- **Retenção:** o log fica com o job (já local e ignorado pelo git). `/qubit cleanup` preserva a pasta do job, então o histórico fica.
- **Segredos:** `summary` é escrito por agente. O gate de segredos da fábrica não olha `factory/jobs/`, então vale manter resumos curtos e sem trechos de log.
