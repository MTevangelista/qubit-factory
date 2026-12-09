import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { eventLogSize, hasEventLog, readNewEvents, type FactoryEvent } from "../../factory-core/src/events.js";
import { listJobIds, readJob, statusLabel, type JobState } from "../../factory-core/src/jobs.js";
import {
  buildApprovePrompt, buildJobPrompt, buildReworkPrompt, isValidJobId, parseMention, parseNote,
} from "../../factory-core/src/mention.js";
import type { Agilista } from "./agilista/agilista.js";
import type { Initiatives } from "./agilista/initiatives.js";
import { UserError } from "./errors.js";
import { availableActions, type Actions, type TaskActivity } from "./actions.js";
import { RunQueue } from "./queue.js";
import { isTerminal, type ActivityEvent, type AgentRunner } from "./runner.js";
import { buildTimeline, type Timeline } from "./timeline.js";

export const ROLE = "dev-ios";
const MAX_MESSAGES = 1000;
const MAX_EVENTS = 500;

export type RunKind = "job" | "approve" | "rework";
export type RunStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface RunRecord {
  id: string;
  kind: RunKind;
  prompt: string;
  status: RunStatus;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
}

export interface ChatMessage {
  n: number;
  at: string;
  from: "pessoa" | "agente" | "agilista";
  /** `jira` e `warning` são do agilista: ação no card e aviso de falha. */
  kind: "text" | "tool" | "status" | "result" | "error" | "jira" | "warning";
  text: string;
  tool?: string;
}

export interface Task {
  id: string;
  title: string;
  createdAt: string;
  jobId?: string;
  runs: RunRecord[];
  messages: ChatMessage[];
  /** Eventos do events.jsonl lidos até agora (o log é a fonte; isto é o cache para a linha do tempo). */
  events: FactoryEvent[];
}

export { UserError };

export interface TaskSummary {
  id: string;
  title: string;
  createdAt: string;
  jobId?: string;
  section: "running" | "queued" | "done";
  /** Posição na fila (1 = próxima) quando `queued`. */
  position?: number;
  outcome?: RunStatus;
  jobStatus?: string;
}

export interface TaskDetail {
  task: Task;
  activity: TaskActivity;
  job: JobState | null;
  jobLabel: string;
  mr: string;
  timeline: Timeline;
  actions: Actions;
}

export interface PainelOptions {
  repo: string;
  model: string;
  runner: AgentRunner;
  /** Arquivo de estado (JSON). Sem ele, tudo fica só na memória. */
  stateFile?: string;
  pollMs?: number;
  /** Agilista (Jira). Sem ele, o painel é só o Dev iOS. */
  agilista?: Agilista;
  /** De quanto em quanto tempo conferir o MR dos jobs em mr-open. */
  mergePollMs?: number;
  /** Criação de cards pelo agilista (fase 3). */
  initiatives?: Initiatives;
  /** Id do agente que a fila do painel atende (hoje só o Dev iOS). */
  agentId?: string;
}

const nowIso = () => new Date().toISOString();

/** Painel de um agente (Dev iOS): tarefas, fila de um por vez, atividade ao vivo e leitura do estado da fábrica. */
export class Painel {
  private readonly tasks = new Map<string, Task>();
  private readonly queue: RunQueue<{ id: string; taskId: string }>;
  private readonly listeners = new Set<(taskId: string | null) => void>();
  private readonly active = new Map<string, { runnerId: string }>(); // runId -> runner
  private saveTimer: NodeJS.Timeout | null = null;
  private mergeTimer: NodeJS.Timeout | null = null;
  private readonly pollMs: number;

  constructor(private readonly o: PainelOptions) {
    this.pollMs = o.pollMs ?? 1500;
    this.queue = new RunQueue((item) => void this.execute(item.taskId, item.id));
    this.load();
    const ini = o.initiatives;
    if (ini) {
      ini.onChange = () => this.emit(null);
      ini.enqueueTask = (agentId, text) => {
        if (agentId !== (o.agentId ?? "devIos")) throw new UserError("Este agente não tem fila no painel.");
        return this.createTask(text, true).id;
      };
    }
    const ag = o.agilista;
    if (ag) {
      ag.onLine = (jobId, line) => {
        const task = [...this.tasks.values()].find((t) => t.jobId === jobId);
        if (!task) return;
        this.say(task, "agilista", line.level === "warning" ? "warning" : "jira", line.text);
        this.emit(task.id);
      };
      this.mergeTimer = setInterval(() => void this.checkMerges(), o.mergePollMs ?? 60_000);
      this.mergeTimer.unref();
    }
  }

  // ---------- agilista ----------

  agilistaInfo(): { available: boolean; enabled: boolean; mode: string; creation: boolean } {
    const a = this.o.agilista;
    return { available: !!a, enabled: a?.isEnabled ?? false, mode: a?.mode ?? "", creation: !!this.o.initiatives };
  }

  /** Criação de cards (fase 3); lança se não estiver configurada. */
  get initiatives(): Initiatives {
    if (!this.o.initiatives) throw new UserError("A criação de cards não está configurada (agents.agilista.creation).");
    return this.o.initiatives;
  }

  initiativesList(): ReturnType<Initiatives["list"]> { return this.o.initiatives?.list() ?? []; }

  setAgilistaEnabled(v: boolean): void {
    if (!this.o.agilista) throw new UserError("O agilista não está configurado.");
    this.o.agilista.setEnabled(v);
    this.emit(null);
  }

  /** Confere o MR dos jobs do painel que estão em mr-open (o merge só chega ao job.json no cleanup). */
  async checkMerges(): Promise<void> {
    const a = this.o.agilista;
    if (!a || !a.isEnabled) return;
    for (const t of [...this.tasks.values()]) {
      if (t.jobId) await a.checkMerge(t.jobId);
    }
  }

  // ---------- consulta ----------

  subscribe(fn: (taskId: string | null) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(taskId: string | null): void {
    for (const l of this.listeners) l(taskId);
    this.scheduleSave();
  }

  private activityOf(t: Task): TaskActivity {
    if (t.runs.some((r) => r.status === "running")) return "running";
    if (t.runs.some((r) => r.status === "queued")) return "queued";
    return "idle";
  }

  list(): { running: TaskSummary[]; queued: TaskSummary[]; done: TaskSummary[] } {
    const summary = (t: Task, section: TaskSummary["section"], position?: number): TaskSummary => {
      const last = t.runs[t.runs.length - 1];
      const job = t.jobId ? readJob(this.o.repo, t.jobId) : null;
      return {
        id: t.id, title: t.title, createdAt: t.createdAt, section,
        ...(t.jobId ? { jobId: t.jobId } : {}),
        ...(position ? { position } : {}),
        ...(section === "done" && last ? { outcome: last.status } : {}),
        ...(job?.status ? { jobStatus: job.status } : {}),
      };
    };
    const byRun = (runId: string) => [...this.tasks.values()].find((t) => t.runs.some((r) => r.id === runId));
    const running: TaskSummary[] = [];
    const cur = this.queue.running;
    const curTask = cur && byRun(cur.id);
    if (curTask) running.push(summary(curTask, "running"));
    const queued: TaskSummary[] = [];
    this.queue.pending.forEach((p, i) => {
      const t = byRun(p.id);
      if (t) queued.push(summary(t, "queued", i + 1));
    });
    const busy = new Set([...running, ...queued].map((s) => s.id));
    const done = [...this.tasks.values()]
      .filter((t) => !busy.has(t.id))
      .sort((a, b) => lastEnd(b).localeCompare(lastEnd(a)))
      .map((t) => summary(t, "done"));
    return { running, queued, done };
  }

  detail(taskId: string): TaskDetail | null {
    const task = this.tasks.get(taskId);
    if (!task) return null;
    const job = task.jobId ? readJob(this.o.repo, task.jobId) : null;
    const activity = this.activityOf(task);
    return {
      task, activity, job,
      jobLabel: job ? statusLabel(job.status) : "",
      mr: job && /^https?:\/\//i.test(job.mr) ? job.mr : "",
      timeline: buildTimeline(task.events, job),
      actions: availableActions(job?.status ?? null, activity),
    };
  }

  // ---------- comandos ----------

  createTask(description: string, fromCard = false): Task {
    const p = parseMention(description);
    if (p.kind === "empty") throw new UserError("Descreva a tarefa.");
    if (p.kind === "invalid") throw new UserError(p.reason);
    const task: Task = { id: randomUUID(), title: p.description, createdAt: nowIso(), runs: [], messages: [], events: [] };
    this.tasks.set(task.id, task);
    this.say(task, "pessoa", "text", p.description);
    if (fromCard) this.say(task, "agilista", "jira", "Tarefa vinda de um card criado pelo agilista: a chave vai no `/qubit`, e a fase 2 move o card sozinha.");
    this.enqueueRun(task, "job", buildJobPrompt(p.description));
    return task;
  }

  approve(taskId: string): void {
    const { task, jobId } = this.actionable(taskId, "approve");
    this.say(task, "pessoa", "text", "Aprovar");
    this.enqueueRun(task, "approve", buildApprovePrompt(jobId));
  }

  rework(taskId: string, noteRaw: string): void {
    const { task, jobId } = this.actionable(taskId, "rework");
    const note = parseNote(noteRaw);
    if (!note.ok) throw new UserError(note.reason);
    this.say(task, "pessoa", "text", `Pedir ajuste: ${note.note}`);
    this.enqueueRun(task, "rework", buildReworkPrompt(jobId, note.note));
  }

  /** Para a execução em andamento ou tira da fila a que ainda espera. */
  stop(taskId: string): void {
    const task = this.must(taskId);
    for (const run of task.runs) {
      if (run.status === "queued") {
        if (this.queue.cancel(run.id)) {
          run.status = "stopped";
          run.endedAt = nowIso();
          this.say(task, "agente", "status", "Tirada da fila.");
        }
      } else if (run.status === "running") {
        const a = this.active.get(run.id);
        if (a) this.o.runner.stop(a.runnerId);
      }
    }
    this.emit(taskId);
  }

  /** Algo fora do painel mudou o que vai para o arquivo de estado (ex.: o registro do agilista). */
  changed(): void { this.scheduleSave(); }

  /** Salva já (desligamento). */
  flush(): void {
    if (this.mergeTimer) clearInterval(this.mergeTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
  }

  // ---------- internos ----------

  private must(taskId: string): Task {
    const t = this.tasks.get(taskId);
    if (!t) throw new UserError("Tarefa não encontrada.");
    return t;
  }

  private actionable(taskId: string, what: "approve" | "rework"): { task: Task; jobId: string } {
    const task = this.must(taskId);
    const job = task.jobId ? readJob(this.o.repo, task.jobId) : null;
    const actions = availableActions(job?.status ?? null, this.activityOf(task));
    if (!actions[what] || !task.jobId || !isValidJobId(task.jobId)) {
      throw new UserError(what === "approve" ? "Esse job não está esperando aprovação." : "Esse job não aceita pedido de ajuste agora.");
    }
    return { task, jobId: task.jobId };
  }

  private say(task: Task, from: ChatMessage["from"], kind: ChatMessage["kind"], text: string, tool?: string): void {
    const n = (task.messages[task.messages.length - 1]?.n ?? 0) + 1;
    task.messages.push({ n, at: nowIso(), from, kind, text, ...(tool ? { tool } : {}) });
    if (task.messages.length > MAX_MESSAGES) task.messages.splice(1, task.messages.length - MAX_MESSAGES);
  }

  private enqueueRun(task: Task, kind: RunKind, prompt: string): void {
    const run: RunRecord = { id: randomUUID(), kind, prompt, status: "queued", queuedAt: nowIso() };
    task.runs.push(run);
    const pos = this.queue.enqueue({ id: run.id, taskId: task.id });
    if (pos > 0) this.say(task, "agente", "status", `Na fila (posição ${pos}): um job por vez, o simulador é compartilhado.`);
    this.emit(task.id);
  }

  /** Roda um item da fila (chamado pela fila quando a vaga abre). Nunca lança. */
  private async execute(taskId: string, runId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    const run = task?.runs.find((r) => r.id === runId);
    if (!task || !run) { this.queue.finish(runId); return; }
    run.status = "running";
    run.startedAt = nowIso();
    const before = new Set(listJobIds(this.o.repo));
    let offset = task.jobId ? eventLogSize(this.o.repo, task.jobId) : 0;
    let busy = false;
    const tick = (): void => {
      if (busy) return;
      busy = true;
      try {
        if (!task.jobId) {
          const found = listJobIds(this.o.repo).find((id) => !before.has(id));
          if (found) { task.jobId = found; offset = 0; this.say(task, "agente", "status", `Job criado: ${found}`); this.emit(task.id); }
        }
        if (task.jobId && hasEventLog(this.o.repo, task.jobId)) {
          const r = readNewEvents(this.o.repo, task.jobId, offset);
          offset = r.offset;
          if (r.events.length) {
            task.events.push(...r.events);
            for (const ev of r.events) void this.o.agilista?.onEvent(ev);
            if (task.events.length > MAX_EVENTS) task.events.splice(0, task.events.length - MAX_EVENTS);
          }
        }
        this.emit(task.id); // job.json pode ter mudado mesmo sem evento novo
      } catch (e) {
        console.error("[watch]", e);
      } finally {
        busy = false;
      }
    };
    this.emit(taskId);
    const timer = setInterval(tick, this.pollMs);
    timer.unref();
    let outcome: RunStatus = "failed";
    try {
      const runnerId = this.o.runner.start(ROLE, run.prompt, this.o.repo, this.o.model);
      this.active.set(run.id, { runnerId });
      let ended = false;
      for await (const ev of this.o.runner.events(runnerId)) {
        this.record(task, ev);
        if (isTerminal(ev)) {
          ended = true;
          outcome = ev.type === "result" && ev.stopped ? "stopped" : ev.type === "result" && ev.ok ? "done" : "failed";
        }
        this.emit(taskId);
      }
      if (!ended) this.say(task, "agente", "error", "O agente terminou sem resultado.");
    } catch (e) {
      this.say(task, "agente", "error", `Erro ao rodar o agente: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearInterval(timer);
      tick();
      this.active.delete(run.id);
      run.status = outcome;
      run.endedAt = nowIso();
      this.emit(taskId);
      this.queue.finish(run.id);
    }
  }

  private record(task: Task, ev: ActivityEvent): void {
    switch (ev.type) {
      case "text": this.say(task, "agente", "text", ev.text); break;
      case "tool": this.say(task, "agente", "tool", ev.summary, ev.tool); break;
      case "status": this.say(task, "agente", "status", ev.text); break;
      case "result": this.say(task, "agente", "result", ev.text); break;
      case "error": this.say(task, "agente", "error", ev.message); break;
    }
  }

  // ---------- persistência ----------

  private load(): void {
    if (!this.o.stateFile) return;
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.o.stateFile, "utf8")); } catch { return; }
    const list = (parsed as { tasks?: unknown } | null)?.tasks;
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const t = raw as Task;
      if (typeof t?.id !== "string" || !Array.isArray(t.runs) || !Array.isArray(t.messages)) continue;
      if (!Array.isArray(t.events)) t.events = [];
      for (const r of t.runs) {
        // O processo anterior morreu no meio: a execução não existe mais. As que ainda esperavam voltam para a fila.
        if (r.status === "running") {
          r.status = "failed"; r.endedAt = nowIso();
          this.say(t, "agente", "error", "O painel foi reiniciado durante a execução; ela foi interrompida.");
        }
      }
      this.tasks.set(t.id, t);
    }
    for (const t of this.tasks.values()) {
      for (const r of t.runs) if (r.status === "queued") this.queue.enqueue({ id: r.id, taskId: t.id });
    }
  }

  private scheduleSave(): void {
    if (!this.o.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save(); }, 500);
    this.saveTimer.unref();
  }

  private save(): void {
    if (!this.o.stateFile) return;
    try {
      mkdirSync(dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ tasks: [...this.tasks.values()], ...(this.o.agilista ? { agilista: { enabled: this.o.agilista.isEnabled, processed: this.o.agilista.snapshot() } } : {}), ...(this.o.initiatives ? { initiatives: this.o.initiatives.snapshot() } : {}) }), { mode: 0o600 });
      renameSync(tmp, this.o.stateFile); // atômico
    } catch (e) {
      console.error("[state]", e);
    }
  }
}

function lastEnd(t: Task): string {
  return t.runs[t.runs.length - 1]?.endedAt ?? t.createdAt;
}
