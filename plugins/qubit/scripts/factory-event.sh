#!/usr/bin/env bash
# Acrescenta um evento a factory/jobs/<job-id>/events.jsonl (um JSON por linha, só append).
# Uso: factory-event.sh <repo> <job-id> <phase> <status> [summary]
#   phase:  init | spec | build | gates | review | approve | mr | learn | cleanup
#   status: started | passed | failed | waiting | done | error
# Formato da linha: {"job","phase","status","summary","ts"} (ts ISO-8601 UTC). Quem lê (bot do Slack,
# dashboard) só faz tail do arquivo. Este script NUNCA falha o job: qualquer problema vira aviso no
# stderr e sai 0. O summary é texto de agente: uma linha, até 200 caracteres, sem segredos.
set -u
REPO="${1:-}"; JOB="${2:-}"; PHASE="${3:-}"; STATUS="${4:-}"; SUMMARY="${5:-}"
warn() { echo "factory-event: $*" >&2; exit 0; }
[[ -n "$REPO" && -n "$JOB" && -n "$PHASE" && -n "$STATUS" ]] || warn "uso: factory-event.sh <repo> <job-id> <phase> <status> [summary]"
[[ "$JOB" =~ ^[0-9]{3,}-[a-z0-9][a-z0-9-]*$ ]] || warn "job-id inválido: $JOB"
DIR="$REPO/factory/jobs/$JOB"
[[ -d "$DIR" ]] || warn "job $JOB não existe em $REPO/factory/jobs"
python3 -I - "$DIR/events.jsonl" "$JOB" "$PHASE" "$STATUS" "$SUMMARY" <<'PY' || warn "não consegui gravar o evento"
import datetime, json, os, re, sys
path, job, phase, status, summary = sys.argv[1:6]
PHASES = {"init", "spec", "build", "gates", "review", "approve", "mr", "learn", "cleanup"}
STATUSES = {"started", "passed", "failed", "waiting", "done", "error"}
if phase not in PHASES or status not in STATUSES:
    sys.stderr.write(f"factory-event: phase/status inválido ({phase}/{status})\n")
    sys.exit(0)
summary = re.sub(r"[\x00-\x1f\x7f  ]+", " ", summary).strip()[:200]
ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
line = json.dumps({"job": job, "phase": phase, "status": status, "summary": summary, "ts": ts}, ensure_ascii=False) + "\n"
fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
try:
    os.write(fd, line.encode("utf-8"))  # uma escrita só: linhas curtas em O_APPEND não se misturam
finally:
    os.close(fd)
PY
exit 0
