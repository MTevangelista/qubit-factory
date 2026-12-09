import { sanitizeLine } from "../../../factory-core/src/mention.js";
import { boardFor, type Boards } from "./boards.js";
import type { JiraAction } from "./decide.js";
import type { JiraClient } from "./jira-client.js";

/** `done` = mudou algo no Jira; `skipped` = nada a fazer (já estava no destino); `warning` = falhou. */
export interface ActionResult {
  outcome: "done" | "skipped" | "warning";
  /** Texto puro da linha mostrada no painel. */
  text: string;
}

const norm = (s: string) => s.trim().toLowerCase();
const msg = (e: unknown) => sanitizeLine(e instanceof Error ? e.message : String(e)).slice(0, 200);

/** Aplica uma ação. Nunca lança: falha do Jira vira `warning`. Conferir o status atual antes de mover é o que a torna idempotente. */
export async function executeAction(client: JiraClient, action: JiraAction, boards: Boards): Promise<ActionResult> {
  try {
    if (action.kind === "comment") {
      await client.comment(action.key, action.text);
      return { outcome: "done", text: `${action.key}: comentário adicionado — ${action.text}` };
    }
    const board = boardFor(boards, action.key);
    if (!board) return { outcome: "warning", text: `${action.key}: sem mapa de colunas para este board no config; nada foi movido.` };
    const target = board[action.stage];
    const current = await client.getStatus(action.key);
    if (norm(current) === norm(target)) return { outcome: "skipped", text: `${action.key}: já está em "${target}"; nada a fazer.` };
    const options = await client.listTransitions(action.key);
    const t = options.find((o) => norm(o.name) === norm(target)) ?? options.find((o) => norm(o.to) === norm(target));
    if (!t) return { outcome: "warning", text: `${action.key}: não há transição para "${target}" a partir de "${current}".` };
    await client.transition(action.key, t.id);
    return { outcome: "done", text: `${action.key}: ${current} → ${target}` };
  } catch (e) {
    const what = action.kind === "comment" ? "comentar" : `mover para a etapa "${action.stage}"`;
    return { outcome: "warning", text: `${action.key}: não consegui ${what} (${msg(e)}). O Dev não foi afetado.` };
  }
}
