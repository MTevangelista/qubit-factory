import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { isValidJobId } from "./mention.js";

/** Subconjunto de factory/jobs/<id>/job.json (escrito só pelo orquestrador da fábrica). */
export interface JobState {
  id: string;
  type: string;
  title: string;
  status: string;
  round: number;
  mr: string;
  /** Chave do card do Jira (ex.: PP-123) ou vazio. */
  jira: string;
  branch: string;
  worktree: string;
  agentCalls: number;
  lastAgent: string;
  gates: string; // primeira linha do gates.md da rodada atual ("GATES: PASS"), se existir
}

export const jobsDir = (repo: string) => join(repo, "factory", "jobs");

export function listJobIds(repo: string): string[] {
  try {
    return readdirSync(jobsDir(repo), { withFileTypes: true })
      .filter((d) => d.isDirectory() && isValidJobId(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function firstLine(path: string): string {
  try {
    return readFileSync(path, "utf8").split("\n", 1)[0]?.slice(0, 80) ?? "";
  } catch {
    return "";
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseJobJson(id: string, raw: string): JobState | null {
  let j: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    j = parsed as Record<string, unknown>;
  } catch {
    return null; // arquivo sendo escrito no momento da leitura: tenta no próximo ciclo
  }
  const events = Array.isArray(j.events) ? j.events : [];
  const last = events[events.length - 1] as Record<string, unknown> | undefined;
  return {
    id,
    type: str(j.type),
    title: str(j.title),
    status: str(j.status),
    round: typeof j.round === "number" ? j.round : 0,
    mr: str(j.mr),
    jira: str(j.jira),
    branch: str(j.branch),
    worktree: str(j.worktree),
    agentCalls: events.length,
    lastAgent: str(last?.agent),
    gates: "",
  };
}

export function readJob(repo: string, id: string): JobState | null {
  if (!isValidJobId(id)) return null;
  const dir = join(jobsDir(repo), id);
  const path = join(dir, "job.json");
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const job = parseJobJson(id, raw);
  if (!job) return null;
  job.gates = firstLine(join(dir, `round-${job.round}`, "gates.md")) || firstLine(join(dir, "gates.md"));
  return job;
}

/** Assinatura: só muda quando algo que vale avisar muda. */
export function signature(j: JobState): string {
  return [j.status, j.round, j.agentCalls, j.lastAgent, j.gates, j.mr].join("|");
}

const STATUS_LABEL: Record<string, string> = {
  spec: "escrevendo o spec",
  building: "construindo",
  gates: "rodando os gates",
  reviewing: "em revisão",
  approving: "aprovado pelo approver, aguardando você",
  "mr-open": "MR aberto",
  "needs-human": "precisa de uma pessoa",
  failed: "falhou",
  merged: "mergeado e limpo",
};

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? (status || "iniciando");
}

/** Frase curta (texto puro, sem markup) descrevendo a mudança de estado. */
export function describeChange(prev: JobState | null, cur: JobState): string {
  const parts: string[] = [];
  if (!prev || prev.status !== cur.status) parts.push(`fase: ${statusLabel(cur.status)}`);
  if (cur.round > 0 && (!prev || prev.round !== cur.round)) parts.push(`rodada ${cur.round}`);
  if (cur.lastAgent && (!prev || prev.lastAgent !== cur.lastAgent || prev.agentCalls !== cur.agentCalls)) {
    parts.push(`agente: ${cur.lastAgent} (${cur.agentCalls} chamadas)`);
  }
  if (cur.gates && (!prev || prev.gates !== cur.gates)) parts.push(cur.gates);
  if (cur.mr && (!prev || prev.mr !== cur.mr)) parts.push(`MR: ${cur.mr}`);
  return parts.join(" · ");
}

/** Estados em que o job espera a pessoa e os botões fazem sentido. */
export const WAITING_STATUSES = new Set(["approving", "needs-human"]);
/** Estados aceitos por `/qubit rework`. */
export const REWORK_STATUSES = new Set(["needs-human", "approving", "mr-open"]);
