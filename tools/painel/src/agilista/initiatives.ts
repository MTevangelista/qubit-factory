import { randomUUID } from "node:crypto";
import { sanitizeLine } from "../../../factory-core/src/mention.js";
import { UserError } from "../errors.js";
import type { ChatMessage } from "../service.js";
import { runCreation, type CreationState } from "./creation.js";
import type { AgentRef, Drafter } from "./drafter.js";
import type { JiraClient } from "./jira-client.js";
import {
  findSimilar, newProposalId, planIssues, similarJql, validateEdit,
  type ApprovedTarget, type IssuePlan, type ProposalContent, type SimilarCard,
} from "./proposal.js";

const MAX_INITIATIVE = 3000;
const MAX_NOTE = 1000;
const MAX_MESSAGES = 300;

export type ProposalStatus = "draft" | "creating" | "created" | "partial" | "discarded" | "superseded";

export interface Proposal {
  /** Id da proposta: vira o marcador (label) dos cards no Jira. */
  id: string;
  version: number;
  createdAt: string;
  status: ProposalStatus;
  /** O que a pessoa vê e edita (enquanto `draft`). */
  content: ProposalContent;
  similar: SimilarCard[];
  /** Nota do "Pedir outra versão" que originou esta. */
  note?: string;
  /** Preenchido na aprovação: é a ÚNICA fonte da criação. */
  approved?: { content: ProposalContent; target: ApprovedTarget; at: string };
  created: CreationState;
  /** Sub-Task (slot) -> id da tarefa na fila do agente dono. */
  queued: Record<string, string>;
  error?: string;
}

export interface Group {
  id: string;
  title: string;
  createdAt: string;
  initiative: string;
  messages: ChatMessage[];
  proposals: Proposal[];
  /** Redigindo uma proposta agora (não persistido como verdade: ao reiniciar, volta a false). */
  drafting: boolean;
}

export interface GroupSummary { id: string; title: string; createdAt: string; pending: boolean }

export interface ProposalView extends Proposal {
  /** Exatamente o que será (ou foi) enviado ao Jira. */
  preview: Array<Pick<IssuePlan, "slot" | "issueType" | "summary" | "description" | "labels" | "parentRef" | "project">>;
}

export interface GroupDetail extends Omit<Group, "proposals"> { proposals: ProposalView[] }

export interface InitiativesOptions {
  client: JiraClient;
  drafter: Drafter;
  agents: AgentRef[];
  /** Projeto e tipos de issue, da config (nunca fixos no código). */
  target: ApprovedTarget;
  initial?: Group[];
}

const nowIso = () => new Date().toISOString();

/**
 * Criação de cards pelo agilista, sempre com aprovação: o redator propõe; a pessoa edita e clica Criar; só então
 * o painel cria a Story e as Sub-Tasks, só com o que foi aprovado. Cada proposta tem um id que marca os cards.
 */
export class Initiatives {
  private readonly groups = new Map<string, Group>();
  private readonly busy = new Set<string>(); // proposalId com criação em andamento
  private readonly pending = new Set<Promise<void>>();
  /** O painel liga isto para atualizar a interface e salvar o estado. */
  onChange: () => void = () => {};
  /** O painel liga isto: põe o texto na fila do agente dono e devolve o id da tarefa. */
  enqueueTask: (agentId: string, text: string) => string = () => { throw new UserError("Sem fila para este agente."); };

  constructor(private readonly o: InitiativesOptions) {
    for (const g of o.initial ?? []) {
      if (typeof g?.id !== "string" || !Array.isArray(g.proposals) || !Array.isArray(g.messages)) continue;
      g.drafting = false;
      for (const p of g.proposals) {
        if (p.status === "creating") {
          p.status = "partial";
          p.error = "O painel foi reiniciado durante a criação. Use Retomar: o que já foi criado não é duplicado.";
        }
      }
      this.groups.set(g.id, g);
    }
  }

  get agentIds(): string[] { return this.o.agents.map((a) => a.id); }
  snapshot(): Group[] { return [...this.groups.values()]; }
  /** Espera o trabalho em segundo plano (testes e desligamento). */
  async idle(): Promise<void> { while (this.pending.size) await Promise.all([...this.pending]); }

  list(): GroupSummary[] {
    return [...this.groups.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((g) => ({
      id: g.id, title: g.title, createdAt: g.createdAt,
      pending: g.drafting || g.proposals.some((p) => p.status === "draft" || p.status === "creating" || p.status === "partial"),
    }));
  }

  detail(id: string): GroupDetail | null {
    const g = this.groups.get(id);
    if (!g) return null;
    return {
      ...g,
      proposals: g.proposals.map((p) => ({
        ...p,
        preview: planIssues(p.id, (p.approved?.content ?? p.content), (p.approved?.target ?? this.o.target)).map(({ slot, issueType, summary, description, labels, parentRef, project }) => ({
          slot, issueType, summary, description, labels, project, ...(parentRef ? { parentRef } : {}),
        })),
      })),
    };
  }

  // ---------- comandos ----------

  /** A pessoa descreve a iniciativa e chama o agilista: abre o grupo e começa a redigir. */
  create(description: string): Group {
    const text = description.replace(/\r\n?/g, "\n").trim();
    if (!text) throw new UserError("Descreva a iniciativa.");
    if (text.length > MAX_INITIATIVE) throw new UserError(`Descrição longa demais (máx. ${MAX_INITIATIVE} caracteres).`);
    const g: Group = { id: randomUUID(), title: sanitizeLine(text).slice(0, 100), createdAt: nowIso(), initiative: text, messages: [], proposals: [], drafting: false };
    this.groups.set(g.id, g);
    this.say(g, "pessoa", "text", text);
    this.startDraft(g, {});
    return g;
  }

  /** Salva a edição (títulos, descrições, Sub-Tasks removidas) e devolve o que seria enviado. */
  edit(groupId: string, proposalId: string, raw: unknown): ProposalView {
    const { g, p } = this.draftOf(groupId, proposalId);
    const r = validateEdit(raw, p.content, this.agentIds);
    if (!r.ok) throw new UserError(`Edição inválida: ${r.error}`);
    p.content = r.value;
    this.onChange();
    return this.detail(g.id)!.proposals.find((x) => x.id === p.id)!;
  }

  /** Criar: congela o que está no cartão (com as edições) e cria no Jira. Sem este clique, nada é criado. */
  approve(groupId: string, proposalId: string, raw?: unknown): void {
    const { g, p } = this.draftOf(groupId, proposalId);
    if (raw !== undefined) {
      const r = validateEdit(raw, p.content, this.agentIds);
      if (!r.ok) throw new UserError(`Edição inválida: ${r.error}`);
      p.content = r.value;
    }
    p.approved = { content: structuredClone(p.content), target: { ...this.o.target }, at: nowIso() };
    this.say(g, "pessoa", "text", `Criar (proposta ${p.id}, v${p.version})`);
    this.startCreation(g, p);
  }

  /** Retoma uma criação que parou no meio (ou foi interrompida por reinício). */
  retry(groupId: string, proposalId: string): void {
    const { g, p } = this.find(groupId, proposalId);
    if (p.status !== "partial" || !p.approved) throw new UserError("Esta proposta não tem criação para retomar.");
    this.say(g, "pessoa", "text", "Retomar a criação");
    this.startCreation(g, p);
  }

  /** Descarta a proposta: nada é criado. */
  discard(groupId: string, proposalId: string): void {
    const { g, p } = this.draftOf(groupId, proposalId);
    p.status = "discarded";
    this.say(g, "pessoa", "text", `Descartar a proposta ${p.id}`);
    this.say(g, "agilista", "text", "Proposta descartada. Nada foi criado no Jira.");
    this.onChange();
  }

  /** Pede outra versão: a anterior (com as edições) e a nota vão ao redator; a anterior fica como substituída. */
  requestAnother(groupId: string, proposalId: string, noteRaw: string, raw?: unknown): void {
    const { g, p } = this.draftOf(groupId, proposalId);
    const note = sanitizeLine(noteRaw);
    if (!note) throw new UserError("Escreva a nota para a nova versão.");
    if (note.length > MAX_NOTE) throw new UserError(`Nota longa demais (máx. ${MAX_NOTE} caracteres).`);
    if (raw !== undefined) {
      const r = validateEdit(raw, p.content, this.agentIds);
      if (!r.ok) throw new UserError(`Edição inválida: ${r.error}`);
      p.content = r.value;
    }
    p.status = "superseded";
    this.say(g, "pessoa", "text", `Pedir outra versão: ${note}`);
    this.startDraft(g, { note, previous: p.content, version: p.version + 1 });
  }

  /** Coloca a Sub-Task criada na fila do agente dono: vira `/qubit <CHAVE> <descrição>`. */
  queueSubtask(groupId: string, proposalId: string, slot: string): string {
    const { g, p } = this.find(groupId, proposalId);
    if (p.status !== "created" || !p.approved) throw new UserError("Os cards desta proposta ainda não foram todos criados.");
    const key = p.created.subtasks[slot];
    const sub = p.approved.content.subtasks.find((s) => s.id === slot);
    if (!key || !sub) throw new UserError("Sub-Task desconhecida.");
    if (p.queued[slot]) throw new UserError("Esta Sub-Task já foi para a fila.");
    const taskId = this.o.agents.some((a) => a.id === sub.agent) ? this.enqueueTask(sub.agent, sanitizeLine(`${key} ${sub.title}. ${sub.description}`).slice(0, 1500)) : "";
    if (!taskId) throw new UserError("Agente sem fila.");
    p.queued[slot] = taskId;
    this.say(g, "agilista", "text", `${key} foi para a fila do agente ${sub.agent}.`);
    this.onChange();
    return taskId;
  }

  /** O coordenador (fase 4) colocou a Sub-Task na fila: a oferta daqui não deve colocá-la de novo. */
  markQueued(groupId: string, proposalId: string, slot: string, taskId: string): void {
    const { p } = this.find(groupId, proposalId);
    if (!p.queued[slot]) { p.queued[slot] = taskId; this.onChange(); }
  }

  // ---------- internos ----------

  private find(groupId: string, proposalId: string): { g: Group; p: Proposal } {
    const g = this.groups.get(groupId);
    const p = g?.proposals.find((x) => x.id === proposalId);
    if (!g || !p) throw new UserError("Proposta não encontrada.");
    return { g, p };
  }

  private draftOf(groupId: string, proposalId: string): { g: Group; p: Proposal } {
    const r = this.find(groupId, proposalId);
    if (r.p.status !== "draft") throw new UserError("Esta proposta não está mais aberta para decisão.");
    return r;
  }

  private say(g: Group, from: ChatMessage["from"], kind: ChatMessage["kind"], text: string): void {
    const n = (g.messages[g.messages.length - 1]?.n ?? 0) + 1;
    g.messages.push({ n, at: nowIso(), from, kind, text });
    if (g.messages.length > MAX_MESSAGES) g.messages.splice(1, g.messages.length - MAX_MESSAGES);
  }

  private track(work: Promise<void>): void {
    const t = work.catch((e) => { console.error("[iniciativas]", e); }).finally(() => { this.pending.delete(t); });
    this.pending.add(t);
  }

  private startDraft(g: Group, o: { note?: string; previous?: ProposalContent; version?: number }): void {
    g.drafting = true;
    this.say(g, "agilista", "text", o.note ? "Redigindo outra versão da proposta…" : "Redigindo a proposta…");
    this.onChange();
    this.track((async () => {
      try {
        const r = await this.o.drafter.draft({ initiative: g.initiative, ...(o.note ? { note: o.note } : {}), ...(o.previous ? { previous: o.previous } : {}) });
        if (!r.ok) { this.say(g, "agilista", "warning", `Não consegui redigir uma proposta válida: ${r.error}. Nada foi criado; tente de novo ou reescreva a descrição.`); return; }
        let similar: SimilarCard[] = [];
        try {
          const jql = similarJql(this.o.target.project, r.value);
          if (jql) similar = findSimilar(r.value, await this.o.client.searchIssues(jql));
        } catch (e) {
          this.say(g, "agilista", "warning", `Não consegui buscar cards parecidos (${e instanceof Error ? e.message : String(e)}). A proposta segue sem essa conferência.`);
        }
        const p: Proposal = {
          id: newProposalId(), version: o.version ?? 1, createdAt: nowIso(), status: "draft", content: r.value, similar,
          ...(o.note ? { note: o.note } : {}), created: { subtasks: {} }, queued: {},
        };
        g.proposals.push(p);
        this.say(g, "agilista", "text", `Proposta v${p.version} pronta: revise, edite se quiser e escolha Criar, Pedir outra versão ou Descartar. Nada é criado antes do seu clique.`);
      } finally {
        g.drafting = false;
        this.onChange();
      }
    })());
  }

  private startCreation(g: Group, p: Proposal): void {
    if (!p.approved) return;
    if (this.busy.has(p.id)) throw new UserError("A criação desta proposta já está em andamento.");
    const approved = p.approved;
    this.busy.add(p.id);
    p.status = "creating";
    delete p.error;
    this.onChange();
    this.track((async () => {
      try {
        const r = await runCreation(this.o.client, { proposalId: p.id, content: approved.content, target: approved.target, state: p.created }, {
          persist: () => this.onChange(),
          say: (text) => { this.say(g, "agilista", "jira", text); this.onChange(); },
        });
        if (r.ok) {
          p.status = "created";
          this.say(g, "agilista", "text", `Pronto: Story ${p.created.story} e ${approved.content.subtasks.length} Sub-Task(s) criadas. Escolha quais Sub-Tasks vão para a fila do agente.`);
        } else {
          p.status = "partial";
          p.error = r.error;
          const done = (p.created.story ? 1 : 0) + Object.keys(p.created.subtasks).length;
          this.say(g, "agilista", "warning", `A criação parou: ${r.error}. ${done} card(s) já criado(s); use Retomar para criar só o que falta, sem duplicar.`);
        }
      } finally {
        this.busy.delete(p.id);
        this.onChange();
      }
    })());
  }
}

/** Valida o estado salvo de grupos (tolerante: descarta o que não tiver a forma esperada). */
export function readGroups(raw: unknown): Group[] {
  return Array.isArray(raw) ? raw.filter((g): g is Group => typeof g === "object" && g !== null && typeof (g as Group).id === "string") : [];
}
