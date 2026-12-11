import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Agilista } from "./agilista/agilista.js";
import type { Initiatives } from "./agilista/initiatives.js";
import type { PlanTask } from "./coordinator/plan.js";
import { Coordinator, readMissions, type CoordinatorHost, type Mission, type PlanTaskView } from "./coordinator/coordinator.js";
import type { Planner } from "./coordinator/planner.js";
import type { AgentSpec } from "./agents.js";
import { UserError } from "./errors.js";
import { ExclusiveGroups } from "./exclusive.js";
import type { AgentRunner } from "./runner.js";
import { Painel, type Task, type TaskDetail, type TaskSummary } from "./service.js";

export type AgentStatus = "idle" | "running" | "waiting-group" | "blocked" | "disabled";

export interface AgentState {
  id: string;
  name: string;
  repo: string;
  profile: string;
  model: string;
  exclusiveGroup?: string;
  status: AgentStatus;
  /** Por que está desabilitado, esperando o grupo ou bloqueado. */
  reason?: string;
  running: number;
  queued: number;
}

export interface TeamOptions {
  agents: AgentSpec[];
  /** Um runner por agente (a política de permissão depende do repositório e das ferramentas dele). */
  runnerFor: (spec: AgentSpec) => AgentRunner;
  planner?: Planner;
  stateFile?: string;
  agilista?: Agilista;
  initiatives?: Initiatives;
  mergePollMs?: number;
  pollMs?: number;
  /** De quanto em quanto tempo reavaliar as dependências, mesmo sem mudança nos painéis (o job.json pode mudar fora deles). */
  evaluateMs?: number;
}

interface Entry { spec: AgentSpec; panel?: Painel }

/**
 * O time: um painel por agente Dev (cada um com a sua fila de um job por vez), os grupos exclusivos entre eles, o
 * coordenador que distribui iniciativas e o estado salvo de tudo num arquivo só. Um agente inválido fica
 * desabilitado (com o motivo) e não impede os outros. Os agentes só gravam o estado do job; o time, o agilista e o
 * coordenador leem esse estado: nenhum agente fala com outro.
 */
export class Team {
  readonly coordinator?: Coordinator;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(taskId: string | null) => void>();
  private saveTimer: NodeJS.Timeout | null = null;
  private evalTimer: NodeJS.Timeout | null = null;
  private constructor(private readonly o: Pick<TeamOptions, "stateFile" | "agilista" | "initiatives" | "evaluateMs">, readonly groups: ExclusiveGroups, entries: Entry[], private readonly managed: boolean, planner?: Planner, missions: Mission[] = []) {
    for (const e of entries) this.entries.set(e.spec.id, e);
    if (planner) {
      this.coordinator = new Coordinator(this.host(), planner, missions);
      this.coordinator.onChange = () => this.emit(null);
    }
    if (this.coordinator && managed) {
      this.evalTimer = setInterval(() => this.coordinator?.evaluate(), o.evaluateMs ?? 3000);
      this.evalTimer.unref();
    }
    for (const e of this.entries.values()) {
      e.panel?.subscribe((id) => { this.coordinator?.evaluate(); this.emit(id); });
    }
    const ini = o.initiatives;
    if (ini && managed) { // com o painel único (`single`), quem liga isto é o próprio painel
      ini.onChange = () => this.emit(null);
      ini.enqueueTask = (agentId, text) => this.panelFor(agentId).createTask(text, true).id;
    }
  }

  static create(o: TeamOptions): Team {
    const saved = readSaved(o.stateFile);
    const groups = new ExclusiveGroups();
    let team: Team | undefined;
    const entries: Entry[] = o.agents.map((spec) => {
      if (spec.disabledReason) return { spec };
      const panel = new Painel({
        repo: spec.repo, model: spec.model, runner: o.runnerFor(spec), agentId: spec.id,
        ...(spec.exclusiveGroup ? { exclusiveGroup: spec.exclusiveGroup, groups } : {}),
        initialTasks: saved.tasksOf(spec.id),
        onPersist: () => team?.scheduleSave(),
        ...(o.agilista ? { agilista: o.agilista, mergePollMs: o.mergePollMs ?? 60_000 } : {}),
        ...(o.pollMs ? { pollMs: o.pollMs } : {}),
      });
      return { spec, panel };
    });
    team = new Team(o, groups, entries, true, o.planner, saved.missions);
    return team;
  }

  /** Um agente só, com o painel já pronto (as fases 1 a 3 e os testes): o painel cuida do próprio estado. */
  static single(panel: Painel, spec: Pick<AgentSpec, "name"> = { name: "Dev iOS" }): Team {
    const full: AgentSpec = { id: panel.agentId, name: spec.name, repo: panel.repo, model: "", pluginDirs: [], extraTools: [], profile: "" };
    return new Team({ ...(panel.agilistaRef ? { agilista: panel.agilistaRef } : {}), ...(panel.initiativesRef ? { initiatives: panel.initiativesRef } : {}) }, new ExclusiveGroups(), [{ spec: full, panel }], false);
  }

  // ---------- consulta ----------

  get agilista(): Agilista | undefined { return this.o.agilista; }
  get initiatives(): Initiatives | undefined { return this.o.initiatives; }
  get defaultAgentId(): string { return ([...this.entries.values()].find((e) => e.panel) ?? [...this.entries.values()][0])?.spec.id ?? ""; }

  /** Painel de um agente; lança UserError se não existe ou está desabilitado (com o motivo). */
  panelFor(agentId: string): Painel {
    const e = this.entries.get(agentId);
    if (!e) throw new UserError(`Agente desconhecido: ${agentId}.`);
    if (!e.panel) throw new UserError(`O agente ${e.spec.name} está desabilitado: ${e.spec.disabledReason ?? "indisponível"}.`);
    return e.panel;
  }

  /** Painel que tem a tarefa (os ids são UUIDs, únicos entre os agentes). */
  panelOfTask(taskId: string): Painel | null {
    for (const e of this.entries.values()) if (e.panel?.taskById(taskId)) return e.panel;
    return null;
  }

  agents(): AgentState[] {
    const blocked = new Map<string, string>();
    for (const b of this.coordinator?.board() ?? []) {
      if (b.task.state === "blocked" && !blocked.has(b.task.agent)) blocked.set(b.task.agent, `${b.task.id}: ${b.task.reason}`);
    }
    return [...this.entries.values()].map(({ spec, panel }): AgentState => {
      const base = {
        id: spec.id, name: spec.name, repo: spec.repo, profile: spec.profile, model: spec.model,
        ...(spec.exclusiveGroup ? { exclusiveGroup: spec.exclusiveGroup } : {}),
      };
      if (!panel) return { ...base, status: "disabled", reason: spec.disabledReason ?? "indisponível", running: 0, queued: 0 };
      const l = panel.list();
      const w = panel.waitingForGroup();
      let status: AgentStatus = "idle";
      let reason: string | undefined;
      if (l.running.length) status = "running";
      else if (w) { status = "waiting-group"; reason = `esperando o grupo exclusivo "${w.group}"${w.holder ? ` (${w.holder} está rodando)` : ""}`; }
      else if (!l.queued.length && blocked.has(spec.id)) { status = "blocked"; reason = blocked.get(spec.id)!; }
      return { ...base, status, ...(reason ? { reason } : {}), running: l.running.length, queued: l.queued.length };
    });
  }

  list(agentId: string): { running: TaskSummary[]; queued: TaskSummary[]; done: TaskSummary[] } {
    const e = this.entries.get(agentId);
    return e?.panel?.list() ?? { running: [], queued: [], done: [] };
  }

  detail(taskId: string): (TaskDetail & { agentId: string }) | null {
    const p = this.panelOfTask(taskId);
    const d = p?.detail(taskId);
    return p && d ? { ...d, agentId: p.agentId } : null;
  }

  /** Quadro do time: tarefas de todos os agentes por estado (as do coordenador e as avulsas). */
  board(): { columns: BoardColumn[] } {
    const cols = new Map<string, BoardCard[]>(COLUMNS.map(([k]) => [k, []]));
    const planned = new Set<string>();
    for (const b of this.coordinator?.board() ?? []) {
      if (b.task.panelTaskId) planned.add(b.task.panelTaskId);
      cols.get(columnOfPlanned(b.task))!.push({
        key: `${b.missionId}/${b.task.id}`, title: b.task.title, agentId: b.task.agent, agentName: b.task.agentName,
        ...(b.task.panelTaskId ? { taskId: b.task.panelTaskId } : {}), missionId: b.missionId, missionTitle: b.missionTitle,
        ...(b.task.reason ? { reason: b.task.reason } : {}), ...(b.task.jiraKey ? { jiraKey: b.task.jiraKey } : {}),
        ...(b.task.mr ? { mr: b.task.mr } : {}),
      });
    }
    for (const { spec, panel } of this.entries.values()) {
      if (!panel) continue;
      const l = panel.list();
      const card = (t: TaskSummary, col: string, reason?: string) => {
        if (planned.has(t.id)) return;
        cols.get(col)!.push({ key: t.id, title: t.title, agentId: spec.id, agentName: spec.name, taskId: t.id, ...(reason ? { reason } : {}) });
      };
      for (const t of l.running) card(t, "running");
      for (const t of l.queued) card(t, t.waitingGroup ? "waiting-group" : "queued", t.waitingGroup ? "esperando o grupo exclusivo" : `posição ${t.position}`);
      for (const t of l.done) {
        if (t.jobStatus === "mr-open" || t.jobStatus === "merged") card(t, "mr-open");
        else if (t.outcome === "failed" || t.outcome === "stopped" || t.jobStatus === "failed") card(t, "failed", t.jobStatus === "needs-human" ? "escalada" : undefined);
        else if (t.jobStatus === "approving" || t.jobStatus === "needs-human") card(t, "awaiting-person");
      }
    }
    return { columns: COLUMNS.map(([key, label]) => ({ key, label, cards: cols.get(key)! })) };
  }

  // ---------- comandos ----------

  createTask(agentId: string, description: string): Task { return this.panelFor(agentId || this.defaultAgentId).createTask(description); }
  approve(taskId: string): void { this.must(taskId).approve(taskId); }
  rework(taskId: string, note: string): void { this.must(taskId).rework(taskId, note); }
  stop(taskId: string): void { this.must(taskId).stop(taskId); }

  /** Cria uma iniciativa no coordenador (opcionalmente com as Sub-Tasks de uma proposta da fase 3 como base). */
  createMission(description: string, source?: { groupId: string; proposalId: string }): Mission {
    return this.needCoordinator().create(description, source);
  }

  needCoordinator(): Coordinator {
    if (!this.coordinator) throw new UserError("O coordenador não está configurado.");
    return this.coordinator;
  }

  setAgilistaEnabled(v: boolean): void {
    if (!this.o.agilista) throw new UserError("O agilista não está configurado.");
    this.o.agilista.setEnabled(v);
    this.emit(null);
  }

  agilistaInfo(): { available: boolean; enabled: boolean; mode: string; creation: boolean; coordinator: boolean } {
    const a = this.o.agilista;
    return { available: !!a, enabled: a?.isEnabled ?? false, mode: a?.mode ?? "", creation: !!this.o.initiatives, coordinator: !!this.coordinator };
  }

  subscribe(fn: (taskId: string | null) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Algo fora dos painéis mudou o que vai para o arquivo de estado (ex.: o registro do agilista). */
  changed(): void { this.scheduleSave(); }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.evalTimer) clearInterval(this.evalTimer);
    this.saveTimer = null;
    for (const e of this.entries.values()) e.panel?.flush();
    this.save();
  }

  // ---------- internos ----------

  private must(taskId: string): Painel {
    const p = this.panelOfTask(taskId);
    if (!p) throw new UserError("Tarefa não encontrada.");
    return p;
  }

  private emit(taskId: string | null): void {
    for (const l of this.listeners) l(taskId);
    this.scheduleSave();
  }

  private host(): CoordinatorHost {
    return {
      agents: () => [...this.entries.values()].map(({ spec, panel }) => ({ id: spec.id, name: spec.name, repo: spec.repo, profile: spec.profile, enabled: !!panel })),
      enqueue: (agentId, text, origin) => this.panelFor(agentId).createTask(text, false, origin).id,
      taskStatus: (agentId, taskId) => this.entries.get(agentId)?.panel?.taskStatus(taskId) ?? null,
      recent: (agentId, taskId, n) => (this.entries.get(agentId)?.panel?.taskById(taskId)?.messages ?? []).filter((m) => m.kind !== "tool").slice(-n),
      baseFor: (groupId, proposalId) => this.baseFor(groupId, proposalId),
      markQueued: (g, p, slot, taskId) => this.o.initiatives?.markQueued(g, p, slot, taskId),
    };
  }

  /** Sub-Tasks já criadas e aprovadas de uma proposta da fase 3, como base do plano. */
  private baseFor(groupId: string, proposalId: string): PlanTask[] {
    const ini = this.o.initiatives;
    if (!ini) throw new UserError("A criação de cards (fase 3) não está configurada.");
    const g = ini.detail(groupId);
    const p = g?.proposals.find((x) => x.id === proposalId);
    if (!g || !p) throw new UserError("Proposta não encontrada.");
    if (p.status !== "created" || !p.approved) throw new UserError("Os cards desta proposta ainda não foram todos criados.");
    if (Object.keys(p.queued).length) throw new UserError("Parte das Sub-Tasks desta proposta já foi para a fila pela oferta da fase 3; não dá para distribuir de novo.");
    const off = p.approved.content.subtasks.filter((s) => !this.entries.get(s.agent)?.panel);
    if (off.length) throw new UserError(`Sub-Task(s) com dono indisponível: ${off.map((s) => `${s.id} (${s.agent})`).join(", ")}.`);
    return p.approved.content.subtasks.map((s) => ({
      id: `t${s.id.slice(1)}`, agent: s.agent, title: s.title, description: s.description, dependsOn: [],
      ...(p.created.subtasks[s.id] ? { jiraKey: p.created.subtasks[s.id]! } : {}),
    }));
  }

  // ---------- persistência ----------

  private scheduleSave(): void {
    if (!this.o.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save(); }, 500);
    this.saveTimer.unref();
  }

  private save(): void {
    const file = this.o.stateFile;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      const agents = Object.fromEntries([...this.entries].filter(([, e]) => e.panel).map(([id, e]) => [id, e.panel!.allTasks()]));
      writeFileSync(tmp, JSON.stringify({
        agents,
        ...(this.o.agilista ? { agilista: { enabled: this.o.agilista.isEnabled, processed: this.o.agilista.snapshot() } } : {}),
        ...(this.o.initiatives ? { initiatives: this.o.initiatives.snapshot() } : {}),
        ...(this.coordinator ? { missions: this.coordinator.snapshot() } : {}),
      }), { mode: 0o600 });
      renameSync(tmp, file); // atômico
    } catch (e) {
      console.error("[state]", e);
    }
  }
}

export interface BoardCard {
  key: string; title: string; agentId: string; agentName: string; taskId?: string;
  missionId?: string; missionTitle?: string; reason?: string; jiraKey?: string; mr?: string;
}
export interface BoardColumn { key: string; label: string; cards: BoardCard[] }

const COLUMNS: Array<[string, string]> = [
  ["waiting-deps", "Esperando dependência"], ["blocked", "Bloqueada"], ["waiting-group", "Esperando grupo exclusivo"],
  ["queued", "Na fila"], ["running", "Fazendo"], ["awaiting-person", "Esperando você"], ["mr-open", "MR aberto"], ["failed", "Falhou ou cancelada"],
];

function columnOfPlanned(t: PlanTaskView): string {
  return t.state === "cancelled" ? "failed" : t.state;
}

/** Estado salvo, nos dois formatos: `agents: { id: tarefas[] }` (fase 4) e `tasks: []` (fases 1 a 3, do agente `devIos`). */
function readSaved(stateFile: string | undefined): { tasksOf: (id: string) => Task[] | undefined; missions: Mission[] } {
  type Saved = { agents?: unknown; tasks?: unknown; missions?: unknown };
  let parsed = null as Saved | null;
  if (stateFile) { try { parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Saved; } catch { parsed = null; } }
  const agents = typeof parsed?.agents === "object" && parsed.agents !== null && !Array.isArray(parsed.agents) ? (parsed.agents as Record<string, unknown>) : {};
  return {
    tasksOf: (id) => {
      const v = agents[id] ?? (id === "devIos" ? parsed?.tasks : undefined);
      return Array.isArray(v) ? (v as Task[]) : [];
    },
    missions: readMissions(parsed?.missions),
  };
}

