import type { Stage } from "./decide.js";

/** Nome (status ou transição) de cada etapa lógica no board. Vem do config, nunca do código. */
export type StageNames = Record<Stage, string>;
export type Boards = Record<string, StageNames>;

export const STAGES: readonly Stage[] = ["andamento", "review", "concluido"];

/** Mapa do board de uma chave: pelo prefixo do projeto (`PP-12` -> `PP`), com `*` como padrão. */
export function boardFor(boards: Boards, key: string): StageNames | null {
  const project = key.split("-")[0] ?? "";
  return boards[project] ?? boards["*"] ?? null;
}

export function parseBoards(raw: unknown, name: string): Boards {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error(`${name} deve ser um objeto com pelo menos um board (chave do projeto, ou "*" para o padrão)`);
  }
  const out: Boards = {};
  for (const [project, v] of Object.entries(raw)) {
    if (project !== "*" && !/^[A-Z][A-Z0-9_]{1,19}$/.test(project)) throw new Error(`${name}: "${project}" não é uma chave de projeto do Jira`);
    const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
    const names: Partial<StageNames> = {};
    for (const s of STAGES) {
      const n = o[s];
      if (typeof n !== "string" || !n.trim()) throw new Error(`${name}.${project}.${s} deve ser o nome da transição/status no board`);
      names[s] = n.trim();
    }
    out[project] = names as StageNames;
  }
  return out;
}
