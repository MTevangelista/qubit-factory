#!/usr/bin/env bash
# Limpeza de um job pelo painel (botão "Limpar"), sem LLM: roda factory-cleanup.sh job e, se der DONE,
# faz o que o orquestrador faria na etapa 10 (status `merged` no job.json e evento `cleanup done`).
#
# Uso: factory-cleanup-finish.sh <repo> <job-id>
# Saída: a mesma do factory-cleanup.sh (primeira linha "CLEANUP: DONE|PENDING|CLOSED|ERRO"), também gravada em
# factory/jobs/<job-id>/cleanup.md. Código de saída: o do factory-cleanup.sh (0 DONE, 1 ERRO, 3 PENDING/CLOSED).
# Nunca passa --assume-merged: sem CLI do host, um squash merge fica PENDING (aí use /qubit cleanup <id> no Claude,
# que confere o MR pela ferramenta MCP do host).
set -u -o pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${1:-}"; ID="${2:-}"
[[ -n "$REPO" && -n "$ID" ]] || { echo "uso: $0 <repo> <job-id>" >&2; exit 2; }
[[ "$ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "CLEANUP: ERRO"; echo "- job-id inválido: $ID"; exit 1; }
JOB="$REPO/factory/jobs/$ID"
[[ -f "$JOB/job.json" ]] || { echo "CLEANUP: ERRO"; echo "- job não encontrado: $JOB"; exit 1; }

OUT="$(bash "$HERE/factory-cleanup.sh" job "$REPO" "$ID" 2>&1)"; CODE=$?
printf '%s\n' "$OUT" > "$JOB/cleanup.md"
printf '%s\n' "$OUT"
if [[ "$(head -1 <<<"$OUT")" == "CLEANUP: DONE" ]]; then
  python3 -I - "$JOB/job.json" <<'PY' || echo "- aviso: não consegui gravar status merged no job.json" >&2
import json, os, sys
p = sys.argv[1]
with open(p) as f:
    d = json.load(f)
d["status"] = "merged"
tmp = p + ".tmp"
with open(tmp, "w") as f:
    json.dump(d, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp, p)
PY
  bash "$HERE/factory-event.sh" "$REPO" "$ID" cleanup done "branch e worktree removidos (painel)"
fi
exit $CODE
