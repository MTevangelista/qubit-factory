import type { JiraClient } from "./jira-client.js";
import { markerJql, markerOf, planIssues, slotLabel, type ApprovedTarget, type ProposalContent } from "./proposal.js";

/** Estado da criação de uma proposta: slot (`story` ou id da Sub-Task) -> chave do card. */
export interface CreationState {
  story?: string;
  subtasks: Record<string, string>;
}

export interface CreationInput {
  proposalId: string;
  /** O que a pessoa aprovou. Nada além disto é enviado ao Jira. */
  content: ProposalContent;
  target: ApprovedTarget;
  state: CreationState;
}

export interface CreationHooks {
  /** Chamado depois de cada card criado (para gravar o estado antes do próximo passo). */
  persist(): void;
  say(text: string): void;
}

export type CreationResult = { ok: true } | { ok: false; error: string };

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Cria a Story e, depois, as Sub-Tasks (com a Story como pai). Retomável e sem duplicar:
 * 1. confere os tipos de issue do projeto (nada é criado se os tipos configurados não existem);
 * 2. busca no Jira pelos cards com o marcador da proposta e junta com o estado local: o que já existe não é recriado
 *    (cobre falha no meio, reinício e resposta perdida depois do Jira aceitar a criação);
 * 3. se a busca falha, para: sem saber o que existe, criar poderia duplicar.
 */
export async function runCreation(client: JiraClient, c: CreationInput, hooks: CreationHooks): Promise<CreationResult> {
  try {
    const types = await client.getIssueTypes(c.target.project);
    const story = types.find((t) => !t.subtask && t.name.toLowerCase() === c.target.storyType.toLowerCase());
    const sub = types.find((t) => t.subtask && t.name.toLowerCase() === c.target.subtaskType.toLowerCase());
    if (!story) return { ok: false, error: `o projeto ${c.target.project} não tem o tipo "${c.target.storyType}" (config creation)` };
    if (!sub) return { ok: false, error: `o projeto ${c.target.project} não tem o tipo de Sub-Task "${c.target.subtaskType}" (config creation)` };

    const found = await client.searchIssues(markerJql(c.target.project, c.proposalId));
    for (const issue of found) {
      if (!issue.labels.includes(markerOf(c.proposalId))) continue;
      for (const slot of ["story", ...c.content.subtasks.map((s) => s.id)]) {
        if (!issue.labels.includes(slotLabel(c.proposalId, slot))) continue;
        if (slot === "story") c.state.story ??= issue.key;
        else c.state.subtasks[slot] ??= issue.key;
      }
    }
    hooks.persist();

    const plan = planIssues(c.proposalId, c.content, c.target);
    for (const item of plan) {
      const known = item.slot === "story" ? c.state.story : c.state.subtasks[item.slot];
      if (known) continue;
      const { slot, parentRef: _ref, ...base } = item;
      if (slot !== "story" && !c.state.story) return { ok: false, error: "a Story não existe; Sub-Task não criada" };
      const input = slot === "story" ? base : { ...base, parent: c.state.story! };
      const { key } = await client.createIssue(input);
      if (slot === "story") c.state.story = key; else c.state.subtasks[slot] = key;
      hooks.persist();
      hooks.say(`${slot === "story" ? "Story" : "Sub-Task"} criada: ${key} — ${item.summary}`);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}
