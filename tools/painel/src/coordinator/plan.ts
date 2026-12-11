import { isObj, onlyKeys, text, type Parsed } from "../agilista/proposal.js";

/**
 * Plano de distribuição do coordenador: tarefas com agente dono, descrição, chave do Jira (se houver) e
 * dependências. Código puro, sem E/S. A validação é estrita: o que não passa é recusado com o motivo, nada é
 * corrigido ou adivinhado.
 */
export const MAX_PLAN_TASKS = 12;
export const MAX_PLAN_TITLE = 200;
export const MAX_PLAN_TEXT = 4000;
export const JIRA_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,7}$/;
const TASK_ID = /^t\d{1,2}$/;

export interface PlanTask {
  /** `t1`, `t2`…: liga a edição, as dependências e a execução. */
  id: string;
  /** Agente dono (id de um agente habilitado). */
  agent: string;
  title: string;
  description: string;
  /** Chave do card no Jira, quando já existe. */
  jiraKey?: string;
  /** Ids de tarefas que precisam abrir o MR antes desta começar. */
  dependsOn: string[];
}

export interface PlanContent { tasks: PlanTask[] }

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Primeiro ciclo de dependência (`t1 -> t2 -> t1`), ou null. */
export function findCycle(tasks: ReadonlyArray<Pick<PlanTask, "id" | "dependsOn">>): string[] | null {
  const deps = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const state = new Map<string, 1 | 2>(); // 1 = no caminho atual, 2 = concluído
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    path.push(id);
    for (const d of deps.get(id) ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

export interface PlanValidateOptions {
  /** Ids dos agentes que existem e estão habilitados. */
  agents: string[];
}

/** Valida o plano inteiro (saída do redator ou edição da pessoa). */
export function validatePlan(raw: unknown, o: PlanValidateOptions): Parsed<PlanContent> {
  if (!isObj(raw)) return fail("o plano deve ser um objeto JSON");
  const extra = onlyKeys(raw, ["tasks"], "plano");
  if (extra) return fail(extra);
  const list = raw.tasks;
  if (!Array.isArray(list) || !list.length) return fail("tasks: o plano precisa de pelo menos uma tarefa");
  if (list.length > MAX_PLAN_TASKS) return fail(`tasks: no máximo ${MAX_PLAN_TASKS} tarefas`);
  const tasks: PlanTask[] = [];
  const seen = new Set<string>();
  for (const [i, r] of list.entries()) {
    const where = `tasks[${i}]`;
    if (!isObj(r)) return fail(`${where}: deve ser um objeto`);
    const e = onlyKeys(r, ["id", "agent", "title", "description", "jiraKey", "dependsOn"], where);
    if (e) return fail(e);
    if (typeof r.id !== "string" || !TASK_ID.test(r.id)) return fail(`${where}.id: inválido (use t1, t2…)`);
    if (seen.has(r.id)) return fail(`${where}.id: repetido (${r.id})`);
    seen.add(r.id);
    if (typeof r.agent !== "string" || !r.agent.trim()) return fail(`${where} (${r.id}): tarefa sem dono (agent vazio)`);
    if (!o.agents.includes(r.agent)) return fail(`${where} (${r.id}): agente inexistente ou desabilitado: ${r.agent} (válidos: ${o.agents.join(", ")})`);
    const title = text(r.title, `${where}.title`, MAX_PLAN_TITLE, false);
    if (!title.ok) return title;
    const description = text(r.description, `${where}.description`, MAX_PLAN_TEXT, true);
    if (!description.ok) return description;
    if (r.jiraKey !== undefined && (typeof r.jiraKey !== "string" || !JIRA_KEY.test(r.jiraKey))) return fail(`${where}.jiraKey: chave do Jira inválida`);
    const deps = r.dependsOn === undefined ? [] : r.dependsOn;
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== "string")) return fail(`${where}.dependsOn: deve ser uma lista de ids`);
    if (new Set(deps).size !== deps.length) return fail(`${where}.dependsOn: ids repetidos`);
    tasks.push({
      id: r.id, agent: r.agent, title: title.value, description: description.value,
      ...(typeof r.jiraKey === "string" ? { jiraKey: r.jiraKey } : {}), dependsOn: deps as string[],
    });
  }
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (d === t.id) return fail(`${t.id}: não pode depender de si mesma`);
      if (!seen.has(d)) return fail(`${t.id}: depende de ${d}, que não existe no plano`);
    }
  }
  const cycle = findCycle(tasks);
  if (cycle) return fail(`ciclo de dependência: ${cycle.join(" → ")}`);
  return { ok: true, value: { tasks } };
}

/**
 * Plano com base (Sub-Tasks da fase 3): a divisão é a da proposta aprovada. Só `dependsOn` vem de fora; ids, donos,
 * títulos, descrições e chaves são os da base, e o conjunto de tarefas tem de ser o mesmo.
 */
export function applyBase(base: PlanTask[], content: PlanContent): Parsed<PlanContent> {
  const ids = new Set(content.tasks.map((t) => t.id));
  if (ids.size !== base.length || base.some((b) => !ids.has(b.id))) return fail("o plano deve ter exatamente as tarefas das Sub-Tasks da proposta (sem inventar outra divisão)");
  for (const b of base) {
    if (content.tasks.find((x) => x.id === b.id)!.agent !== b.agent) return fail(`o dono de ${b.id} não pode mudar (${b.agent})`);
  }
  const tasks = base.map((b): PlanTask => ({ ...b, dependsOn: content.tasks.find((x) => x.id === b.id)!.dependsOn }));
  return { ok: true, value: { tasks } };
}

/**
 * Edição da pessoa no cartão: pode mudar título, descrição e dependências, e remover tarefas. Não pode acrescentar
 * tarefa nem trocar dono ou chave do Jira. Dependências de tarefas removidas são retiradas.
 */
export function validatePlanEdit(raw: unknown, current: PlanContent, agents: string[]): Parsed<PlanContent> {
  let cleaned = raw;
  if (isObj(raw) && Array.isArray(raw.tasks)) {
    const kept = new Set(raw.tasks.map((t) => (isObj(t) ? t.id : undefined)));
    const known = new Set(current.tasks.map((t) => t.id));
    cleaned = {
      ...raw,
      tasks: raw.tasks.map((t) => (isObj(t) && Array.isArray(t.dependsOn)
        ? { ...t, dependsOn: t.dependsOn.filter((d) => !(typeof d === "string" && known.has(d) && !kept.has(d))) }
        : t)),
    };
  }
  const r = validatePlan(cleaned, { agents });
  if (!r.ok) return r;
  for (const t of r.value.tasks) {
    const orig = current.tasks.find((x) => x.id === t.id);
    if (!orig) return fail(`tasks: ${t.id} não existe no plano (só dá para remover, não acrescentar)`);
    if (orig.agent !== t.agent) return fail(`tasks: o dono de ${t.id} não pode mudar`);
    if ((orig.jiraKey ?? "") !== (t.jiraKey ?? "")) return fail(`tasks: a chave do Jira de ${t.id} não pode mudar`);
  }
  return r;
}
