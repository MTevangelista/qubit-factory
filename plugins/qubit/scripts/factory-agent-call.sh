#!/usr/bin/env bash
# Registra UMA chamada de agente em factory/jobs/<job-id>/job.json (campo `events`) e aplica o teto
# `max_agent_calls`. O orquestrador roda isto ANTES de cada spawn; assim o contador não depende de ele
# lembrar de editar o JSON à mão.
# Uso: factory-agent-call.sh <repo> <job-id> <agent> <round> [--force] [nota]
#   agent: nome do agente, com ou sem o prefixo do plugin (builder, qubit:builder). Modelo e effort vêm do
#          frontmatter de agents/<agent>.md, então não dá para registrar um modelo errado.
#   --force: registra mesmo no teto (só o learner, que roda com max_agent_calls atingido).
# Saída (stdout, 1 linha): `AGENT_CALLS: <n>/<max> (<agent>)` e exit 0 quando registrou.
# Exit 3: teto atingido (len(events) >= max_agent_calls), NADA foi registrado: o orquestrador para
#         (status needs-human). Exit 1: erro (job.json ilegível, agente desconhecido): mostre o erro.
# Leitura, mudança e troca do arquivo são atômicas e travadas (flock), então spawns em paralelo não se perdem.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${1:-}"; JOB="${2:-}"; AGENT="${3:-}"; ROUND="${4:-}"
shift $(( $# < 4 ? $# : 4 ))
FORCE=0; NOTE=""
for a in "$@"; do [[ "$a" == "--force" ]] && FORCE=1 || NOTE="${NOTE:+$NOTE }$a"; done
die() { echo "factory-agent-call: $*" >&2; exit 1; }
[[ -n "$REPO" && -n "$JOB" && -n "$AGENT" && -n "$ROUND" ]] || die "uso: factory-agent-call.sh <repo> <job-id> <agent> <round> [--force] [nota]"
[[ "$JOB" =~ ^[0-9]{3,}-[a-z0-9][a-z0-9-]*$ ]] || die "job-id inválido: $JOB"
[[ "$ROUND" =~ ^[0-9]+$ ]] || die "round inválido: $ROUND"
NAME="${AGENT#*:}"
[[ "$NAME" =~ ^[a-z][a-z0-9-]*$ ]] || die "agente inválido: $AGENT"
AGENT_MD="$HERE/../agents/$NAME.md"
[[ -f "$AGENT_MD" ]] || die "agente desconhecido: $NAME (sem $AGENT_MD)"
JOBJSON="$REPO/factory/jobs/$JOB/job.json"
[[ -f "$JOBJSON" ]] || die "job $JOB não existe ($JOBJSON)"
python3 -I - "$JOBJSON" "$AGENT_MD" "$NAME" "$ROUND" "$FORCE" "$NOTE" <<'PY'
import datetime, fcntl, json, os, re, sys, tempfile
path, md, name, rnd, force, note = sys.argv[1:7]
fm = {}
head = open(md, encoding="utf-8").read().split("---")
if len(head) >= 3:
    for line in head[1].splitlines():
        m = re.match(r"^(model|effort):\s*(\S+)\s*$", line)
        if m:
            fm[m.group(1)] = m.group(2)
if "model" not in fm or "effort" not in fm:
    sys.stderr.write(f"factory-agent-call: {md} sem model/effort no frontmatter\n"); sys.exit(1)
lock = open(path + ".lock", "w")
fcntl.flock(lock, fcntl.LOCK_EX)
try:
    try:
        job = json.load(open(path, encoding="utf-8"))
    except Exception as e:
        sys.stderr.write(f"factory-agent-call: job.json ilegível: {e}\n"); sys.exit(1)
    events = job.get("events")
    if not isinstance(events, list):
        events = []
    mx = job.get("max_agent_calls")
    mx = mx if isinstance(mx, int) and mx > 0 else 20
    if len(events) >= mx and force != "1":
        print(f"AGENT_CALLS: teto atingido {len(events)}/{mx} (nada registrado)")
        sys.exit(3)
    events.append({
        "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "agent": name, "model": fm["model"], "effort": fm["effort"], "round": int(rnd), "note": note[:200],
    })
    job["events"] = events
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".job.json.")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(job, f, ensure_ascii=False, indent=2); f.write("\n")
    os.replace(tmp, path)
    print(f"AGENT_CALLS: {len(events)}/{mx} ({name})")
finally:
    fcntl.flock(lock, fcntl.LOCK_UN); lock.close()
PY
