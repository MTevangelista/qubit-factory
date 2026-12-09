import type { FactoryEvent } from "../../../factory-core/src/events.js";
import { sanitizeLine } from "../../../factory-core/src/mention.js";
import type { JobState } from "../../../factory-core/src/jobs.js";

/** Etapas lógicas do card. O nome real da coluna/transição de cada uma vem do config do board (boards.ts). */
export type Stage = "andamento" | "review" | "concluido";

export type JiraAction =
  | { kind: "transition"; key: string; stage: Stage }
  | { kind: "comment"; key: string; text: string };

/** Só o que a decisão lê do job.json. */
export type JobFacts = Pick<JobState, "jira" | "status" | "mr">;

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/;
const MAX_COMMENT = 600;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isHttp = (u: string) => /^https?:\/\/\S+$/i.test(u);

/** Chave do card (job.json.jira), só se tiver o formato de uma chave do Jira; senão não há card. */
export function cardKey(job: Pick<JobState, "jira"> | null): string {
  const k = job?.jira.trim().toUpperCase() ?? "";
  return ISSUE_KEY.test(k) ? k : "";
}

/**
 * Decisão pura: evento do events.jsonl + job.json -> ações no Jira (lista vazia = nada a fazer). Sem E/S.
 * - spec started        -> card para "andamento"
 * - mr done             -> card para "review" + comentário com o link do MR (se o job.json já o tem)
 * - approve error       -> comentário com o motivo (a fábrica emite `approve error "ESCALATE"`)
 * - approve waiting     -> comentário só se for ESCALATE ou o job estiver em needs-human; um APPROVE
 *                          aguardando a pessoa não precisa de comentário
 * Job sem chave de card não gera nada.
 */
export function decideForEvent(e: FactoryEvent, job: JobFacts | null): JiraAction[] {
  const key = cardKey(job);
  if (!key || !job) return [];
  if (e.phase === "spec" && e.status === "started") return [{ kind: "transition", key, stage: "andamento" }];
  if (e.phase === "mr" && e.status === "done") {
    const out: JiraAction[] = [{ kind: "transition", key, stage: "review" }];
    if (isHttp(job.mr)) out.push({ kind: "comment", key, text: `MR aberto: ${job.mr}` });
    return out;
  }
  if (e.phase === "approve" && (e.status === "error" || e.status === "waiting")) {
    const escalated = /\bESCALATE\b/i.test(e.summary);
    if (e.status === "waiting" && !escalated && job.status !== "needs-human") return [];
    const reason = clip(sanitizeLine(e.summary), MAX_COMMENT) || "sem motivo informado";
    return [{ kind: "comment", key, text: `A fábrica precisa de uma pessoa neste job. Motivo: ${reason}` }];
  }
  return [];
}

/** MR mergeado (confirmado fora do events.jsonl, pela CLI do host): card para "concluído". */
export function decideForMerge(job: JobFacts | null): JiraAction[] {
  const key = cardKey(job);
  return key ? [{ kind: "transition", key, stage: "concluido" }] : [];
}

/** Identidade de um evento para o registro de já processados (a linha não tem id próprio). */
export function eventId(e: FactoryEvent): string {
  return [e.phase, e.status, e.ts, e.summary].join("|");
}
