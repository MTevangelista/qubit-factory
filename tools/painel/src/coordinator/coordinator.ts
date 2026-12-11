import { randomUUID, randomBytes } from "node:crypto";
import { sanitizeLine } from "../../../factory-core/src/mention.js";
import { UserError } from "../errors.js";
import type { TaskActivity } from "../actions.js";
import type { ChatMessage, RunStatus, TaskOrigin } from "../service.js";
import type { JobState } from "../../../factory-core/src/jobs.js";
import { validatePlanEdit, type PlanContent, type PlanTask } from "./plan.js";
import type { PlanAgentRef, Planner } from "./planner.js";
import { finishPlan } from "./planner.js";

const MAX_INITIATIVE = 3000;
const MAX_NOTE = 1000;
const MAX_MESSAGES = 300;

export type PlanStatus = "draft" | "approved" | "discarded" | "superseded";

/** O que o coordenador guarda de cada tarefa depois da aprovação. O estado em si é derivado do que o agente faz. */
export interface TaskExec {
  /** Id da tarefa na fila do agente dono (só existe depois de liberada). */
  panelTaskId?: string;
  /** A pessoa decidiu liberar mesmo com dependência falha ou escalada. */
  forced?: boolean;
  cancelled?: boolean;
}

export interface Plan {
  id: string;
  version: number;
  createdAt: string;
  status: PlanStatus;
  /** O que a pessoa vê e edita (enquanto `draft`). */
  content: PlanContent;
  note?: string;
  /** Preenchido na aprovação: é a ÚNICA fonte do que entra em fila. */
  approved?: { content: PlanContent; at: string };
  exec: Record<string, TaskExec>;
}

export interface Mission {
  id: string;
  title: string;
  createdAt: string;
  initiative: string;
  /** Proposta da fase 3 usada como base (Sub-Tasks com dono). */
  source?: { groupId: string; proposalId: string };
  messages: ChatMessage[];
  plans: Plan[];
  drafting: boolean;
}

export type TaskState =
  | "waiting-deps" | "blocked" | "queued" | "waiting-group" | "running"
  | "awaiting-person" | "mr-open" | "failed" | "cancelled";

export interface PlanTaskView extends PlanTask {
  agentName: string;
  state: TaskState;
  /** Por que está esperando ou bloqueada. */
  reason: string;
  panelTaskId?: string;
  jobStatus?: string;
  mr?: string;
  /** Últimas mensagens do agente nesta tarefa (a atividade ao vivo do grupo). */
  recent: Array<Pick<ChatMessage, "from" | "kind" | "text">>;
}

export interface Scoreboard { total: number; mrOpen: number; running: number; blocked: number; failed: number }

export interface PlanView extends Omit<Plan, "exec"> {
  tasks: PlanTaskView[];
  score: Scoreboard;
}

export interface MissionDetail extends Omit<Mission, "plans"> { plans: PlanView[] }

export interface MissionSummary { id: string; title: string; createdAt: string; pending: boolean; score?: Scoreboard }

/** O que o coordenador precisa do resto do painel. */
export interface CoordinatorHost {
  /** Agentes que existem (habilitados ou não). */
  agents(): Array<PlanAgentRef & { enabled: boolean }>;
  /** Põe a tarefa na fila do agente (lança UserError se não der) e devolve o id. */
  enqueue(agentId: string, text: string, origin: TaskOrigin): string;
  /** Estado da tarefa no painel do agente. */
  taskStatus(agentId: string, taskId: string): { activity: TaskActivity; last: RunStatus | null; job: JobState | null; waitingGroup: boolean } | null;
  recent(agentId: string, taskId: string, n: number): ChatMessage[];
  /** Sub-Tasks já criadas e aprovadas de uma proposta da fase 3, como tarefas-base. Lança UserError se não der. */
  baseFor(groupId: string, proposalId: string): PlanTask[];
  /** A tarefa-base foi para a fila: a oferta da fase 3 não deve colocá-la de novo. */
  markQueued(groupId: string, proposalId: string, slot: string, taskId: string): void;
}

const nowIso = () => new Date().toISOString();
const BAD: ReadonlySet<TaskState> = new Set<TaskState>(["failed", "cancelled", "blocked"]);

/**
 * Coordenador: distribui uma iniciativa entre os agentes Dev. O redator propõe um plano; a pessoa edita e aprova;
 * só então as tarefas entram nas filas dos donos. Uma tarefa com `dependsOn` só entra na fila quando cada
 * dependência chega a `mr-open`; se uma falhar ou for escalada, as dependentes ficam bloqueadas, com o motivo
 * visível, até a pessoa decidir (liberar mesmo assim ou cancelar). Nenhum agente fala com outro: o coordenador só
 * lê o estado do job de cada um.
 */
export class Coordinator {
  private readonly missions = new Map<string, Mission>();
  private readonly pending = new Set<Promise<void>>();
  private evaluating = false;
  private again = false;
  /** O painel liga isto para atualizar a interface e salvar o estado. */
  onChange: () => void = () => {};

  constructor(private readonly host: CoordinatorHost, private readonly planner: Planner, initial: Mission[] = []) {
    for (const m of initial) {
      if (typeof m?.id !== "string" || !Array.isArray(m.plans) || !Array.isArray(m.messages)) continue;
      m.drafting = false;
      this.missions.set(m.id, m);
    }
  }

  snapshot(): Mission[] { return [...this.missions.values()]; }
  async idle(): Promise<void> { while (this.pending.size) await Promise.all([...this.pending]); }

  list(): MissionSummary[] {
    return [...this.missions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((m) => {
      const ap = approvedPlan(m);
      return {
        id: m.id, title: m.title, createdAt: m.createdAt,
        pending: m.drafting || m.plans.some((p) => p.status === "draft"),
        ...(ap ? { score: this.scoreOf(ap) } : {}),
      };
    });
  }

  detail(id: string): MissionDetail | null {
    const m = this.missions.get(id);
    if (!m) return null;
    return { ...m, plans: m.plans.map((p) => this.view(p)) };
  }

  /** Placar de um plano aprovado: "2 de 3 MRs abertos". Tarefas canceladas não contam. */
  scoreOf(p: Plan): Scoreboard {
    return scoreOf(this.states(p).map((s) => s.state));
  }

  /** Tarefas do plano aprovado de cada iniciativa, por agente (para o quadro Time e o estado "bloqueado" do agente). */
  board(): Array<{ missionId: string; missionTitle: string; planId: string; task: PlanTaskView }> {
    const out: Array<{ missionId: string; missionTitle: string; planId: string; task: PlanTaskView }> = [];
    for (const m of this.missions.values()) {
      const ap = approvedPlan(m);
      if (ap) for (const task of this.view(ap).tasks) out.push({ missionId: m.id, missionTitle: m.title, planId: ap.id, task });
    }
    return out;
  }

  // ---------- comandos ----------

  /** A pessoa pede uma iniciativa ao coordenador. `source`: proposta da fase 3 cujas Sub-Tasks viram a base. */
  create(description: string, source?: { groupId: string; proposalId: string }): Mission {
    const text = description.replace(/\r\n?/g, "\n").trim();
    if (!text) throw new UserError("Descreva a iniciativa.");
    if (text.length > MAX_INITIATIVE) throw new UserError(`Descrição longa demais (máx. ${MAX_INITIATIVE} caracteres).`);
    const base = source ? this.host.baseFor(source.groupId, source.proposalId) : undefined;
    const m: Mission = {
      id: randomUUID(), title: sanitizeLine(text).slice(0, 100), createdAt: nowIso(), initiative: text,
      ...(source ? { source } : {}), messages: [], plans: [], drafting: false,
    };
    this.missions.set(m.id, m);
    this.say(m, "pessoa", "text", text);
    if (base) this.say(m, "coordenador", "text", `Usando as ${base.length} Sub-Task(s) da proposta aprovada como base: não vou inventar outra divisão, só propor a ordem (dependências).`);
    this.startDraft(m, {}, base);
    return m;
  }

  edit(missionId: string, planId: string, raw: unknown): PlanView {
    const { p } = this.draftOf(missionId, planId);
    this.applyEdit(p, raw);
    this.onChange();
    return this.view(p);
  }

  /** Aprovar: congela o plano (com as edições) e libera as tarefas sem dependência. Sem este clique, nada entra em fila. */
  approve(missionId: string, planId: string, raw?: unknown): void {
    const { m, p } = this.draftOf(missionId, planId);
    if (m.plans.some((x) => x.status === "approved")) throw new UserError("Esta iniciativa já tem um plano aprovado.");
    if (raw !== undefined) this.applyEdit(p, raw);
    // Agentes que sumiram ou foram desabilitados desde a redação: recusa na hora, antes de enfileirar qualquer coisa.
    const enabled = new Set(this.host.agents().filter((a) => a.enabled).map((a) => a.id));
    const off = p.content.tasks.filter((t) => !enabled.has(t.agent));
    if (off.length) throw new UserError(`Agente indisponível para: ${off.map((t) => `${t.id} (${t.agent})`).join(", ")}. Peça outra versão do plano.`);
    p.status = "approved";
    p.approved = { content: structuredClone(p.content), at: nowIso() };
    p.exec = Object.fromEntries(p.content.tasks.map((t) => [t.id, {}]));
    this.say(m, "pessoa", "text", `Aprovar o plano v${p.version}`);
    this.say(m, "coordenador", "text", `Plano aprovado: ${p.content.tasks.length} tarefa(s). As sem dependência entram na fila agora; as demais esperam o MR das dependências.`);
    this.onChange();
    this.evaluate();
  }

  discard(missionId: string, planId: string): void {
    const { m, p } = this.draftOf(missionId, planId);
    p.status = "discarded";
    this.say(m, "pessoa", "text", `Descartar o plano ${p.id}`);
    this.say(m, "coordenador", "text", "Plano descartado. Nada entrou em fila.");
    this.onChange();
  }

  requestAnother(missionId: string, planId: string, noteRaw: string, raw?: unknown): void {
    const { m, p } = this.draftOf(missionId, planId);
    const note = sanitizeLine(noteRaw);
    if (!note) throw new UserError("Escreva a nota para a nova versão.");
    if (note.length > MAX_NOTE) throw new UserError(`Nota longa demais (máx. ${MAX_NOTE} caracteres).`);
    if (raw !== undefined) this.applyEdit(p, raw);
    p.status = "superseded";
    this.say(m, "pessoa", "text", `Pedir outra versão: ${note}`);
    this.startDraft(m, { note, previous: p.content, version: p.version + 1 }, m.source ? this.host.baseFor(m.source.groupId, m.source.proposalId) : undefined);
  }

  /** Decisão da pessoa: libera uma tarefa bloqueada mesmo com a dependência falha ou escalada. */
  release(missionId: string, planId: string, taskId: string): void {
    const { m, p, ex } = this.execOf(missionId, planId, taskId);
    if (ex.panelTaskId || ex.cancelled) throw new UserError("Esta tarefa já foi liberada ou cancelada.");
    ex.forced = true;
    this.say(m, "pessoa", "text", `Liberar ${taskId} mesmo com dependência pendente`);
    void p;
    this.onChange();
    this.evaluate();
  }

  /** Decisão da pessoa: cancela uma tarefa que ainda não entrou em fila. As dependentes ficam bloqueadas até decidir. */
  cancel(missionId: string, planId: string, taskId: string): void {
    const { m, ex } = this.execOf(missionId, planId, taskId);
    if (ex.panelTaskId) throw new UserError("Esta tarefa já está na fila do agente: pare-a no painel dele.");
    ex.cancelled = true;
    this.say(m, "pessoa", "text", `Cancelar ${taskId}`);
    this.onChange();
    this.evaluate();
  }

  // ---------- execução ----------

  /**
   * Enfileira as tarefas aprovadas cujas dependências já abriram o MR (ou que a pessoa liberou). Idempotente: o
   * `panelTaskId` guardado impede enfileirar duas vezes. Chamada a cada mudança nos painéis dos agentes.
   */
  evaluate(): void {
    if (this.evaluating) { this.again = true; return; }
    this.evaluating = true;
    try {
      do {
        this.again = false;
        for (const m of this.missions.values()) {
          const p = approvedPlan(m);
          if (!p?.approved) continue;
          for (const t of p.approved.content.tasks) {
            const ex = p.exec[t.id] ?? (p.exec[t.id] = {});
            if (ex.panelTaskId || ex.cancelled) continue;
            const states = this.states(p);
            const dep = (id: string) => states.find((s) => s.task.id === id)!.state;
            if (!ex.forced && !t.dependsOn.every((d) => dep(d) === "mr-open")) continue;
            const text = sanitizeLine(`${t.jiraKey ? `${t.jiraKey} ` : ""}${t.title}. ${t.description}`).slice(0, 1500);
            try {
              ex.panelTaskId = this.host.enqueue(t.agent, text, { missionId: m.id, planId: p.id, taskId: t.id });
              this.say(m, "coordenador", "text", `${t.id} foi para a fila de ${this.nameOf(t.agent)}.`);
              if (m.source && /^t\d{1,2}$/.test(t.id)) {
                try { this.host.markQueued(m.source.groupId, m.source.proposalId, `s${t.id.slice(1)}`, ex.panelTaskId); } catch { /* a oferta da fase 3 é só informativa */ }
              }
            } catch (e) {
              // Falha num agente (ex.: desabilitado) não trava os outros: a tarefa fica bloqueada com o motivo.
              ex.cancelled = true;
              this.say(m, "coordenador", "warning", `Não consegui enfileirar ${t.id} para ${this.nameOf(t.agent)}: ${e instanceof Error ? e.message : String(e)}. A tarefa foi cancelada; decida sobre as dependentes.`);
            }
            this.onChange();
          }
        }
      } while (this.again);
    } finally {
      this.evaluating = false;
    }
  }

  // ---------- estado derivado ----------

  private nameOf(agentId: string): string { return this.host.agents().find((a) => a.id === agentId)?.name ?? agentId; }

  /** Estado de cada tarefa do plano aprovado, derivado do que os agentes fazem (nada é guardado além do `panelTaskId`). */
  private states(p: Plan): Array<{ task: PlanTask; state: TaskState; reason: string }> {
    const tasks = (p.approved?.content ?? p.content).tasks;
    const memo = new Map<string, { state: TaskState; reason: string }>();
    const resolve = (t: PlanTask): { state: TaskState; reason: string } => {
      const hit = memo.get(t.id);
      if (hit) return hit;
      const r = this.stateOf(p, t, (id) => resolve(tasks.find((x) => x.id === id)!));
      memo.set(t.id, r);
      return r;
    };
    return tasks.map((task) => ({ task, ...resolve(task) }));
  }

  private stateOf(p: Plan, t: PlanTask, dep: (id: string) => { state: TaskState; reason: string }): { state: TaskState; reason: string } {
    const ex = p.exec[t.id] ?? {};
    if (ex.cancelled) return { state: "cancelled", reason: "cancelada pela pessoa" };
    if (ex.panelTaskId) {
      const st = this.host.taskStatus(t.agent, ex.panelTaskId);
      if (!st) return { state: "failed", reason: "a tarefa sumiu da fila do agente" };
      const js = st.job?.status ?? "";
      if (js === "mr-open" || js === "merged") return { state: "mr-open", reason: "" };
      if (st.activity === "running") return { state: "running", reason: "" };
      if (st.activity === "queued") return st.waitingGroup ? { state: "waiting-group", reason: "esperando o grupo exclusivo" } : { state: "queued", reason: "na fila do agente" };
      if (js === "failed") return { state: "failed", reason: "o job falhou" };
      if (js === "needs-human") return { state: "failed", reason: "o job foi escalado para uma pessoa" };
      if (js === "approving") return { state: "awaiting-person", reason: "aprovado pela fábrica; falta a sua aprovação para abrir o MR" };
      if (st.last === "failed") return { state: "failed", reason: "a execução do agente falhou" };
      if (st.last === "stopped") return { state: "failed", reason: "a execução foi parada" };
      return { state: "awaiting-person", reason: "terminou sem abrir o MR" };
    }
    // Ainda não entrou na fila: espera as dependências (ou está bloqueada por uma que não vai chegar).
    for (const d of t.dependsOn) {
      const s = dep(d);
      if (BAD.has(s.state)) {
        const why = s.state === "blocked" ? "está bloqueada" : s.state === "cancelled" ? "foi cancelada" : s.reason || "falhou";
        return { state: "blocked", reason: `${d} ${why}. Decida: liberar mesmo assim ou cancelar.` };
      }
    }
    const open = t.dependsOn.filter((d) => dep(d).state !== "mr-open");
    return { state: "waiting-deps", reason: open.length ? `esperando o MR de ${open.join(", ")}` : "pronta para entrar na fila" };
  }

  private view(p: Plan): PlanView {
    const { exec, ...rest } = p;
    void exec;
    const states = p.status === "approved" ? this.states(p) : p.content.tasks.map((task) => ({ task, state: "waiting-deps" as TaskState, reason: "" }));
    const tasks = states.map(({ task, state, reason }): PlanTaskView => {
      const pid = p.exec[task.id]?.panelTaskId;
      const st = pid ? this.host.taskStatus(task.agent, pid) : null;
      const mr = st?.job?.mr && /^https?:\/\//i.test(st.job.mr) ? st.job.mr : "";
      return {
        ...task, agentName: this.nameOf(task.agent),
        state: p.status === "approved" ? state : "waiting-deps",
        reason: p.status === "approved" ? reason : "",
        ...(pid ? { panelTaskId: pid } : {}),
        ...(st?.job?.status ? { jobStatus: st.job.status } : {}),
        ...(mr ? { mr } : {}),
        recent: pid ? this.host.recent(task.agent, pid, 3).map(({ from, kind, text }) => ({ from, kind, text })) : [],
      };
    });
    return { ...rest, tasks, score: scoreOf(p.status === "approved" ? states.map((s) => s.state) : []) };
  }

  // ---------- internos ----------

  private applyEdit(p: Plan, raw: unknown): void {
    const enabled = this.host.agents().filter((a) => a.enabled).map((a) => a.id);
    const r = validatePlanEdit(raw, p.content, enabled);
    if (!r.ok) throw new UserError(`Edição inválida: ${r.error}`);
    p.content = r.value;
  }

  private draftOf(missionId: string, planId: string): { m: Mission; p: Plan } {
    const m = this.missions.get(missionId);
    const p = m?.plans.find((x) => x.id === planId);
    if (!m || !p) throw new UserError("Plano não encontrado.");
    if (p.status !== "draft") throw new UserError("Este plano não está mais aberto para decisão.");
    return { m, p };
  }

  private execOf(missionId: string, planId: string, taskId: string): { m: Mission; p: Plan; ex: TaskExec } {
    const m = this.missions.get(missionId);
    const p = m?.plans.find((x) => x.id === planId);
    if (!m || !p || p.status !== "approved") throw new UserError("Plano aprovado não encontrado.");
    const ex = p.exec[taskId];
    if (!ex) throw new UserError("Tarefa desconhecida.");
    return { m, p, ex };
  }

  private say(m: Mission, from: ChatMessage["from"], kind: ChatMessage["kind"], text: string): void {
    const n = (m.messages[m.messages.length - 1]?.n ?? 0) + 1;
    m.messages.push({ n, at: nowIso(), from, kind, text });
    if (m.messages.length > MAX_MESSAGES) m.messages.splice(1, m.messages.length - MAX_MESSAGES);
  }

  private startDraft(m: Mission, o: { note?: string; previous?: PlanContent; version?: number }, base?: PlanTask[]): void {
    m.drafting = true;
    this.say(m, "coordenador", "text", o.note ? "Redigindo outra versão do plano…" : "Redigindo o plano de distribuição…");
    this.onChange();
    const work = (async () => {
      try {
        const agents = this.host.agents().filter((a) => a.enabled).map(({ id, name, repo, profile }) => ({ id, name, repo, profile }));
        if (!agents.length) { this.say(m, "coordenador", "warning", "Nenhum agente habilitado: não há para quem distribuir."); return; }
        const req = { initiative: m.initiative, agents, ...(o.note ? { note: o.note } : {}), ...(o.previous ? { previous: o.previous } : {}), ...(base ? { base } : {}) };
        const raw = await this.planner.plan(req);
        const r = raw.ok ? finishPlan(raw.value, req) : raw; // revalida: o redator é só mais uma fonte não confiável
        if (!r.ok) { this.say(m, "coordenador", "warning", `Plano recusado: ${r.error}. Nada entrou em fila; tente de novo ou reescreva a iniciativa.`); return; }
        const p: Plan = { id: randomBytes(4).toString("hex"), version: o.version ?? 1, createdAt: nowIso(), status: "draft", content: r.value, ...(o.note ? { note: o.note } : {}), exec: {} };
        m.plans.push(p);
        this.say(m, "coordenador", "text", `Plano v${p.version} pronto: revise, edite se quiser e escolha Aprovar, Pedir outra versão ou Descartar. Nada entra em fila antes do seu clique.`);
      } catch (e) {
        this.say(m, "coordenador", "warning", `Não consegui redigir o plano: ${e instanceof Error ? e.message : String(e)}.`);
      } finally {
        m.drafting = false;
        this.onChange();
      }
    })();
    const t = work.catch((e) => { console.error("[coordenador]", e); }).finally(() => { this.pending.delete(t); });
    this.pending.add(t);
  }
}

const approvedPlan = (m: Mission): Plan | undefined => m.plans.find((p) => p.status === "approved");

function scoreOf(states: TaskState[]): Scoreboard {
  const live = states.filter((s) => s !== "cancelled");
  return {
    total: live.length,
    mrOpen: live.filter((s) => s === "mr-open").length,
    running: live.filter((s) => s === "running").length,
    blocked: live.filter((s) => s === "blocked").length,
    failed: live.filter((s) => s === "failed").length,
  };
}

/** Valida o estado salvo (tolerante: descarta o que não tiver a forma esperada). */
export function readMissions(raw: unknown): Mission[] {
  return Array.isArray(raw) ? raw.filter((m): m is Mission => typeof m === "object" && m !== null && typeof (m as Mission).id === "string") : [];
}
