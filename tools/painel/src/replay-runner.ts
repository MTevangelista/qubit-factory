import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeEvent, parseEventLine, type FactoryEvent } from "../../factory-core/src/events.js";
import { Feed, type ActivityEvent, type AgentRunner, type RunId } from "./runner.js";

/** Status do job.json que o orquestrador da fábrica teria neste ponto da história (só para a demonstração). */
export function statusAfter(e: FactoryEvent, current: string): string {
  if (e.status === "error") return e.phase === "init" || e.phase === "spec" ? "failed" : "needs-human";
  switch (e.phase) {
    case "init": case "spec": return "spec";
    case "build": return "building";
    case "gates": return "gates";
    case "review": return "reviewing";
    case "approve": return e.status === "waiting" ? "approving" : "reviewing";
    case "mr": return e.status === "done" ? "mr-open" : current;
    default: return current;
  }
}

export interface ReplayOptions {
  /** Pasta do job de origem (com events.jsonl e job.json): um job terminado em factory/jobs/ ou o fixture. */
  sourceDir: string;
  /** Aceleração sobre os tempos originais. */
  speed?: number;
  /** Limites da espera entre dois eventos, em ms (depois da aceleração). */
  minGapMs?: number;
  maxGapMs?: number;
}

interface ReplayRun { feed: Feed; stopped: boolean; wake: (() => void) | null }

/**
 * "Runner" de demonstração: não usa provedor nenhum. Toca um job já terminado: escreve, no `cwd`, o
 * `events.jsonl` e o `job.json` aos poucos, como a fábrica faria, e emite atividade de mentira (marcada como
 * replay). `/qubit <descrição>` toca até o job esperar aprovação; `/qubit approve <id>` toca o resto (MR);
 * `/qubit rework <id> <nota>` toca uma segunda rodada curta.
 */
export class ReplayRunner implements AgentRunner {
  private readonly runs = new Map<RunId, ReplayRun>();
  /** Id do job gravado (o primeiro job tocado usa este id; os seguintes ganham número novo). */
  readonly jobId: string;
  private played = 0;
  private readonly recorded: FactoryEvent[];
  private readonly sourceJob: Record<string, unknown>;

  constructor(private readonly o: ReplayOptions) {
    this.sourceJob = JSON.parse(readFileSync(join(o.sourceDir, "job.json"), "utf8")) as Record<string, unknown>;
    const id = this.sourceJob.id;
    if (typeof id !== "string") throw new Error("job.json do replay sem id");
    this.jobId = id;
    this.recorded = readFileSync(join(o.sourceDir, "events.jsonl"), "utf8").split("\n")
      .map((l) => parseEventLine(l, id)).filter((e): e is FactoryEvent => e !== null);
    if (!this.recorded.length) throw new Error("events.jsonl do replay sem eventos válidos");
  }

  start(_papel: string, tarefa: string, cwd: string): RunId {
    const id = randomUUID();
    const run: ReplayRun = { feed: new Feed(), stopped: false, wake: null };
    this.runs.set(id, run);
    void this.play(run, tarefa, cwd);
    return id;
  }

  events(id: RunId, from = 0): AsyncIterable<ActivityEvent> {
    const run = this.runs.get(id);
    if (!run) throw new Error(`run desconhecida: ${id}`);
    return run.feed.iterate(from);
  }

  stop(id: RunId): void {
    const run = this.runs.get(id);
    if (!run) return;
    run.stopped = true;
    run.wake?.();
  }

  resume(id: RunId, mensagem: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(`run desconhecida: ${id}`);
    run.stopped = false;
    run.feed.push({ type: "text", text: `[replay] mensagem recebida: ${mensagem}` });
    run.feed.push({ type: "result", ok: true, text: "[replay] sem efeito: o replay não tem sessão." });
  }

  private wait(run: ReplayRun, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => { run.wake = null; resolve(); }, ms);
      run.wake = () => { clearTimeout(t); run.wake = null; resolve(); };
    });
  }

  private gap(prev: FactoryEvent | undefined, e: FactoryEvent): number {
    const speed = Math.max(1, this.o.speed ?? 20);
    const dt = prev && prev.ts && e.ts ? Date.parse(e.ts) - Date.parse(prev.ts) : 0;
    const ms = Number.isFinite(dt) && dt > 0 ? dt / speed : 0;
    return Math.min(this.o.maxGapMs ?? 1500, Math.max(this.o.minGapMs ?? 200, ms));
  }

  private async play(run: ReplayRun, prompt: string, cwd: string): Promise<void> {
    const approve = /^\/qubit approve /.test(prompt);
    const rework = /^\/qubit rework /.test(prompt);
    const jobId = approve || rework ? (/^\/qubit (?:approve|rework) (\S+)/.exec(prompt)?.[1] ?? this.jobId) : this.nextJobId();
    const dir = join(cwd, "factory", "jobs", jobId);
    const log = join(dir, "events.jsonl");
    const waitAt = this.recorded.findIndex((e) => e.phase === "approve" && e.status === "waiting");
    const split = waitAt < 0 ? this.recorded.length : waitAt + 1;
    const script: FactoryEvent[] = approve ? this.recorded.slice(split).map((e) => ({ ...e, job: jobId })) : rework ? this.reworkRound(jobId) : this.recorded.slice(0, split).map((e) => ({ ...e, job: jobId }));
    const say = (text: string) => run.feed.push({ type: "text", text: `[replay] ${text}` });
    try {
      mkdirSync(dir, { recursive: true });
      let status = approve || rework ? String(this.sourceJob.status ?? "approving") : "spec";
      if (!approve && !rework) { writeFileSync(log, ""); this.writeJob(dir, jobId, "spec", ""); }
      if (approve) status = "approving";
      say(approve ? "aprovando e abrindo o MR" : rework ? "segunda rodada, com a nota da pessoa" : "rodando o job gravado");
      let prev: FactoryEvent | undefined;
      let mr = "";
      for (const e of script) {
        await this.wait(run, this.gap(prev, e));
        if (run.stopped) { run.feed.push({ type: "result", ok: false, text: "Parado pela pessoa.", stopped: true }); return; }
        prev = e;
        // O orquestrador escreve a linha inteira de uma vez (O_APPEND); o ts é o do momento do replay.
        appendFileSync(log, `${JSON.stringify({ ...e, ts: new Date().toISOString().replace(/\.\d+Z$/, "Z") })}\n`);
        status = statusAfter(e, status);
        if (e.phase === "mr" && e.status === "done") mr = String(this.sourceJob.mr ?? "");
        this.writeJob(dir, jobId, status, mr);
        if (e.status === "started") run.feed.push({ type: "tool", tool: "Bash", summary: `[replay] fase ${e.phase}` });
        say(describeEvent(e));
      }
      run.feed.push({ type: "result", ok: true, text: approve ? "[replay] job aprovado e MR aberto." : `[replay] ${status === "approving" ? "o job espera a sua aprovação." : "fim do job gravado."}` });
    } catch (e) {
      run.feed.push({ type: "error", message: `replay: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  /** 1º job: o id gravado; depois, o número seguinte (a fila precisa de ids distintos para a demonstração). */
  private nextJobId(): string {
    const n = this.played++;
    if (n === 0) return this.jobId;
    const m = /^(\d+)-(.*)$/.exec(this.jobId);
    return m ? `${String(Number(m[1]) + n).padStart(m[1]!.length, "0")}-${m[2]}` : `${this.jobId}-${n}`;
  }

  private reworkRound(jobId: string): FactoryEvent[] {
    const mk = (phase: string, status: string, summary: string): FactoryEvent => ({ job: jobId, phase, status, summary, ts: "" });
    return [
      mk("build", "started", "rodada 2: ajustes pedidos pela pessoa"),
      mk("build", "passed", "rodada 2: ajustes aplicados"),
      mk("gates", "started", "rodada 2"), mk("gates", "passed", "rodada 2: GATES: PASS"),
      mk("approve", "started", "rodada 2"), mk("approve", "waiting", "rodada 2: APPROVE, aguardando a pessoa"),
    ];
  }

  private writeJob(dir: string, jobId: string, status: string, mr: string): void {
    const tmp = join(dir, "job.json.tmp");
    writeFileSync(tmp, JSON.stringify({ ...this.sourceJob, id: jobId, status, mr }, null, 2));
    // rename atômico: o leitor nunca vê o arquivo pela metade
    renameSync(tmp, join(dir, "job.json"));
  }
}
