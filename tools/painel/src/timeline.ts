import { describeEvent, type FactoryEvent } from "../../factory-core/src/events.js";
import { statusLabel, type JobState } from "../../factory-core/src/jobs.js";

export interface TimelineItem {
  phase: string;
  status: string;
  /** Texto puro pronto para exibir (a interface usa textContent). */
  label: string;
  ts: string;
  /** Último evento e ainda `started`: a fase está rodando agora. */
  live: boolean;
}

export interface Timeline {
  /** `events` = lida do events.jsonl; `job` = fallback do job.json (job sem log); `none` = nada ainda. */
  source: "events" | "job" | "none";
  items: TimelineItem[];
}

/** Fase que cada status do job.json representa (para o fallback). */
const PHASE_OF_STATUS: Record<string, [phase: string, status: string]> = {
  spec: ["spec", "started"],
  building: ["build", "started"],
  gates: ["gates", "started"],
  reviewing: ["review", "started"],
  approving: ["approve", "waiting"],
  "mr-open": ["mr", "done"],
  "needs-human": ["approve", "waiting"],
  failed: ["build", "error"],
  merged: ["cleanup", "done"],
};

/** Linha do tempo: o log de eventos manda; sem ele, uma entrada única derivada do job.json. */
export function buildTimeline(events: readonly FactoryEvent[], job: JobState | null): Timeline {
  if (events.length) {
    const items = events.map((e, i): TimelineItem => ({
      phase: e.phase, status: e.status, label: describeEvent(e), ts: e.ts,
      live: i === events.length - 1 && e.status === "started",
    }));
    return { source: "events", items };
  }
  if (job && job.status) {
    const [phase, status] = PHASE_OF_STATUS[job.status] ?? ["init", "started"];
    const label = `${statusLabel(job.status)}${job.round > 0 ? ` · rodada ${job.round}` : ""}`;
    return { source: "job", items: [{ phase, status, label, ts: "", live: status === "started" }] };
  }
  return { source: "none", items: [] };
}
