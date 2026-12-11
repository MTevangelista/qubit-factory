import { randomBytes } from "node:crypto";
import type { CreateIssueInput, JiraIssueSummary } from "./jira-client.js";

/**
 * Modelo e schema da proposta do agilista (Story + Sub-Tasks). Código puro, sem E/S. A validação é estrita:
 * campo desconhecido, tipo errado ou valor fora do limite é erro (nada é corrigido ou adivinhado).
 */
export const MAX_TITLE = 200;
export const MAX_TEXT = 4000;
export const MAX_CRITERIA = 15;
export const MAX_CRITERION = 300;
export const MAX_SUBTASKS = 12;
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,19}$/;

export interface StoryDraft {
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

export interface SubtaskDraft {
  /** Identificador estável dentro da proposta (`s1`, `s2`…): é o que liga a edição, o marcador no Jira e a criação. */
  id: string;
  /** Agente (ou repositório) dono da Sub-Task. Tem de ser um dos configurados. */
  agent: string;
  title: string;
  description: string;
}

export interface ProposalContent {
  story: StoryDraft;
  subtasks: SubtaskDraft[];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function onlyKeys(o: Record<string, unknown>, allowed: string[], where: string): string | null {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  return extra.length ? `${where}: campos não permitidos: ${extra.join(", ")}` : null;
}


const CONTROL = new RegExp("[\\u0000-\\u0009\\u000b-\\u001f\\u007f\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]");

export function text(v: unknown, where: string, max: number, multiline: boolean): Parsed<string> {
  if (typeof v !== "string") return fail(`${where}: deve ser texto`);
  const s = v.replace(/\r\n?/g, "\n").trim();
  if (!s) return fail(`${where}: não pode ficar vazio`);
  if (s.length > max) return fail(`${where}: passa de ${max} caracteres`);
  if (CONTROL.test(s)) return fail(`${where}: tem caracteres de controle`);
  if (!multiline && s.includes("\n")) return fail(`${where}: deve ser uma linha só`);
  return { ok: true, value: s };
}

export interface ValidateOptions {
  /** Ids de agente aceitos. */
  agents: string[];
  /** Subtarefas com `id` (edição) ou sem (saída do redator: os ids `s1..sn` são atribuídos aqui). */
  withIds: boolean;
}

/** Valida a proposta inteira (saída do redator ou edição da pessoa). */
export function validateContent(raw: unknown, o: ValidateOptions): Parsed<ProposalContent> {
  if (!isObj(raw)) return fail("a proposta deve ser um objeto JSON");
  const extra = onlyKeys(raw, ["story", "subtasks"], "proposta");
  if (extra) return fail(extra);
  const st = raw.story;
  if (!isObj(st)) return fail("story: deve ser um objeto");
  const stExtra = onlyKeys(st, ["title", "description", "acceptanceCriteria"], "story");
  if (stExtra) return fail(stExtra);
  const title = text(st.title, "story.title", MAX_TITLE, false);
  if (!title.ok) return title;
  const description = text(st.description, "story.description", MAX_TEXT, true);
  if (!description.ok) return description;
  const ac = st.acceptanceCriteria;
  if (!Array.isArray(ac) || !ac.length) return fail("story.acceptanceCriteria: precisa de pelo menos um critério de aceite");
  if (ac.length > MAX_CRITERIA) return fail(`story.acceptanceCriteria: no máximo ${MAX_CRITERIA} critérios`);
  const criteria: string[] = [];
  for (const [i, c] of ac.entries()) {
    const t = text(c, `story.acceptanceCriteria[${i}]`, MAX_CRITERION, false);
    if (!t.ok) return t;
    criteria.push(t.value);
  }
  const subs = raw.subtasks;
  if (!Array.isArray(subs) || !subs.length) return fail("subtasks: precisa de pelo menos uma Sub-Task");
  if (subs.length > MAX_SUBTASKS) return fail(`subtasks: no máximo ${MAX_SUBTASKS}`);
  const subtasks: SubtaskDraft[] = [];
  const seen = new Set<string>();
  for (const [i, s] of subs.entries()) {
    const where = `subtasks[${i}]`;
    if (!isObj(s)) return fail(`${where}: deve ser um objeto`);
    const e = onlyKeys(s, o.withIds ? ["id", "agent", "title", "description"] : ["agent", "title", "description"], where);
    if (e) return fail(e);
    let id = `s${i + 1}`;
    if (o.withIds) {
      if (typeof s.id !== "string" || !/^s\d{1,2}$/.test(s.id)) return fail(`${where}.id: inválido`);
      id = s.id;
    }
    if (seen.has(id)) return fail(`${where}.id: repetido`);
    seen.add(id);
    if (typeof s.agent !== "string" || !o.agents.includes(s.agent)) return fail(`${where}.agent: deve ser um de ${o.agents.join(", ")}`);
    const t = text(s.title, `${where}.title`, MAX_TITLE, false);
    if (!t.ok) return t;
    const d = text(s.description, `${where}.description`, MAX_TEXT, true);
    if (!d.ok) return d;
    subtasks.push({ id, agent: s.agent, title: t.value, description: d.value });
  }
  return { ok: true, value: { story: { title: title.value, description: description.value, acceptanceCriteria: criteria }, subtasks } };
}

/**
 * Uma edição da pessoa só pode mudar títulos e descrições e remover Sub-Tasks: o conjunto de ids e o agente de cada
 * uma vêm da proposta original.
 */
export function validateEdit(raw: unknown, current: ProposalContent, agents: string[]): Parsed<ProposalContent> {
  const r = validateContent(raw, { agents, withIds: true });
  if (!r.ok) return r;
  for (const s of r.value.subtasks) {
    const orig = current.subtasks.find((x) => x.id === s.id);
    if (!orig) return fail(`subtasks: ${s.id} não existe na proposta (só dá para remover, não acrescentar)`);
    if (orig.agent !== s.agent) return fail(`subtasks: o agente de ${s.id} não pode mudar`);
  }
  return r;
}

// ---------- o que vai para o Jira ----------

export function renderStoryDescription(story: StoryDraft): string {
  return `${story.description}\n\n**Critérios de aceite**\n${story.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`;
}

export const newProposalId = (): string => randomBytes(4).toString("hex");

/** Marcador de uma proposta (label do Jira). */
export const markerOf = (proposalId: string): string => `qubit-p-${proposalId}`;
export const slotLabel = (proposalId: string, slot: string): string => `${markerOf(proposalId)}-${slot}`;

export interface IssuePlan extends CreateIssueInput {
  /** `story` ou o id da Sub-Task. */
  slot: string;
  /** Sub-Task: o `parent` só se sabe depois de criar a Story; aqui fica o texto mostrado no cartão. */
  parentRef?: "story";
}

export interface ApprovedTarget {
  project: string;
  storyType: string;
  subtaskType: string;
}

/**
 * Exatamente o que será enviado ao Jira, na ordem de criação (Story, depois as Sub-Tasks). É a única fonte da
 * criação e do cartão: o que a pessoa vê é o que é enviado.
 */
export function planIssues(proposalId: string, c: ProposalContent, t: ApprovedTarget): IssuePlan[] {
  const marker = markerOf(proposalId);
  return [
    { slot: "story", project: t.project, issueType: t.storyType, summary: c.story.title, description: renderStoryDescription(c.story), labels: [marker, slotLabel(proposalId, "story")] },
    ...c.subtasks.map((s): IssuePlan => ({
      slot: s.id, project: t.project, issueType: t.subtaskType, summary: s.title, description: s.description,
      labels: [marker, slotLabel(proposalId, s.id)], parentRef: "story",
    })),
  ];
}

// ---------- cards parecidos ----------

export interface SimilarCard {
  key: string;
  summary: string;
  /** Título da proposta com que se parece. */
  like: string;
}

const words = (s: string): Set<string> =>
  new Set(s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4));

/** Palavras de busca (só [a-z0-9]: seguras para dentro de um JQL entre aspas). */
export function searchTerms(c: ProposalContent): string[] {
  const all = new Set<string>();
  for (const t of [c.story.title, ...c.subtasks.map((s) => s.title)]) for (const w of words(t)) all.add(w);
  return [...all].slice(0, 8);
}

export function similarJql(project: string, c: ProposalContent): string {
  if (!PROJECT_KEY.test(project)) throw new Error("projeto inválido");
  const terms = searchTerms(c);
  if (!terms.length) return "";
  return `project = "${project}" AND statusCategory != Done AND (${terms.map((t) => `summary ~ "${t}"`).join(" OR ")})`;
}

export function markerJql(project: string, proposalId: string): string {
  if (!PROJECT_KEY.test(project)) throw new Error("projeto inválido");
  return `project = "${project}" AND labels = "${markerOf(proposalId)}"`;
}

/** Cards já existentes cujo título se parece (Jaccard >= 0,5 nas palavras de 4+ letras) com um item da proposta. */
export function findSimilar(c: ProposalContent, existing: JiraIssueSummary[]): SimilarCard[] {
  const out: SimilarCard[] = [];
  const titles = [c.story.title, ...c.subtasks.map((s) => s.title)];
  for (const e of existing) {
    const ew = words(e.summary);
    for (const t of titles) {
      const tw = words(t);
      const inter = [...tw].filter((w) => ew.has(w)).length;
      const union = new Set([...tw, ...ew]).size;
      if (union && inter / union >= 0.5) { out.push({ key: e.key, summary: e.summary, like: t }); break; }
    }
  }
  return out.slice(0, 10);
}
