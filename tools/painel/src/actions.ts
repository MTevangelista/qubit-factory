import { WAITING_STATUSES } from "../../factory-core/src/jobs.js";

/** Estado da tarefa do ponto de vista da fila: tem execução na fila, rodando ou nenhuma. */
export type TaskActivity = "queued" | "running" | "idle";

export interface Actions {
  /** Roda `/qubit approve <id>`. */
  approve: boolean;
  /** Pede uma nota e roda `/qubit rework <id> <nota>`. */
  rework: boolean;
  /** Para a execução (rodando) ou tira da fila (pendente). */
  stop: boolean;
}

/**
 * Máquina de estados dos botões.
 * - Parar: só enquanto há execução da tarefa na fila ou rodando.
 * - Aprovar e Pedir ajuste: só com o job esperando a pessoa (`approving` ou `needs-human`, lidos do job.json)
 *   e sem execução da tarefa em andamento (evita aprovar duas vezes ou dar rework durante um rework).
 */
export function availableActions(jobStatus: string | null, activity: TaskActivity): Actions {
  const waiting = jobStatus !== null && WAITING_STATUSES.has(jobStatus);
  const idle = activity === "idle";
  return { approve: waiting && idle, rework: waiting && idle, stop: !idle };
}
