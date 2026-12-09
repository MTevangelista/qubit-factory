import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { sanitizeLine } from "./mention.js";
import { jobsDir } from "./jobs.js";

/** Linha de factory/jobs/<id>/events.jsonl (contrato em factory/README.md, "Log de eventos"). */
export interface FactoryEvent {
  job: string;
  phase: string;
  status: string;
  summary: string;
  ts: string;
}

const PHASES = new Set(["init", "spec", "build", "gates", "review", "approve", "mr", "learn", "cleanup"]);
const STATUSES = new Set(["started", "passed", "failed", "waiting", "done", "error"]);

export const eventsPath = (repo: string, jobId: string) => join(jobsDir(repo), jobId, "events.jsonl");
export const hasEventLog = (repo: string, jobId: string) => existsSync(eventsPath(repo, jobId));

/** Tamanho atual do log (0 se não existe): ponto de partida para quem não quer reler o histórico. */
export function eventLogSize(repo: string, jobId: string): number {
  try {
    return statSync(eventsPath(repo, jobId)).size;
  } catch {
    return 0;
  }
}

/** Linha inválida, de outro job ou com fase/status fora do contrato vira null (o arquivo é dado, não confiança). */
export function parseEventLine(line: string, jobId: string): FactoryEvent | null {
  let j: unknown;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null) return null;
  const o = j as Record<string, unknown>;
  if (o.job !== jobId || typeof o.phase !== "string" || typeof o.status !== "string") return null;
  if (!PHASES.has(o.phase) || !STATUSES.has(o.status)) return null;
  const summary = typeof o.summary === "string" ? sanitizeLine(o.summary).slice(0, 200) : "";
  return { job: jobId, phase: o.phase, status: o.status, summary, ts: typeof o.ts === "string" ? o.ts.slice(0, 30) : "" };
}

export interface ReadResult {
  events: FactoryEvent[];
  offset: number;
}

/**
 * Lê só o que foi acrescentado depois de `offset` (em bytes). Só consome linhas completas: uma linha
 * que o orquestrador ainda está escrevendo fica para o próximo ciclo. Log menor que o offset (arquivo
 * recriado) recomeça do zero.
 */
export function readNewEvents(repo: string, jobId: string, offset: number): ReadResult {
  let fd: number;
  try {
    fd = openSync(eventsPath(repo, jobId), "r");
  } catch {
    return { events: [], offset };
  }
  try {
    const size = fstatSync(fd).size;
    const start = size < offset ? 0 : offset;
    if (size === start) return { events: [], offset: start };
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const chunk = buf.subarray(0, n);
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < 0) return { events: [], offset: start };
    const events = chunk
      .subarray(0, lastNl)
      .toString("utf8")
      .split("\n")
      .map((l) => parseEventLine(l, jobId))
      .filter((e): e is FactoryEvent => e !== null);
    return { events, offset: start + lastNl + 1 };
  } finally {
    closeSync(fd);
  }
}

const PHASE_LABEL: Record<string, string> = {
  init: "preparação", spec: "spec", build: "build", gates: "gates", review: "revisão",
  approve: "aprovação", mr: "MR", learn: "aprendizado", cleanup: "limpeza",
};
const STATUS_LABEL: Record<string, string> = {
  started: "começou", passed: "passou", failed: "falhou", waiting: "aguardando você", done: "concluído", error: "erro",
};

/** Texto puro de um evento; quem posta escapa. */
export function describeEvent(e: FactoryEvent): string {
  const head = `${PHASE_LABEL[e.phase] ?? e.phase} · ${STATUS_LABEL[e.status] ?? e.status}`;
  return e.summary ? `${head} — ${e.summary}` : head;
}
