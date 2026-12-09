import { readFileSync } from "node:fs";
import { readGroups, type Group } from "./initiatives.js";

export interface SavedAgilista {
  enabled?: boolean;
  processed: Record<string, string[]>;
}

/** Lê do arquivo de estado do painel a parte do agilista (a chave liga/desliga e os eventos já processados). */
export function readAgilistaState(stateFile: string | undefined): SavedAgilista {
  if (!stateFile) return { processed: {} };
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(stateFile, "utf8")); } catch { return { processed: {} }; }
  const a = (parsed as { agilista?: { enabled?: unknown; processed?: unknown } } | null)?.agilista;
  const processed = typeof a?.processed === "object" && a.processed !== null && !Array.isArray(a.processed) ? (a.processed as Record<string, string[]>) : {};
  return { ...(typeof a?.enabled === "boolean" ? { enabled: a.enabled } : {}), processed };
}

/** Grupos de iniciativas salvos (fase 3). */
export function readInitiativesState(stateFile: string | undefined): Group[] {
  if (!stateFile) return [];
  try { return readGroups((JSON.parse(readFileSync(stateFile, "utf8")) as { initiatives?: unknown } | null)?.initiatives); } catch { return []; }
}
