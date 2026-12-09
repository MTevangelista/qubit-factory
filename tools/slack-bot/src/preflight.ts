import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Regras de deny dos settings do projeto que atrapalham a fábrica rodando headless. */
export function findPushDenyRules(repo: string): string[] {
  const out: string[] = [];
  for (const f of ["settings.json", "settings.local.json"]) {
    try {
      const j = JSON.parse(readFileSync(join(repo, ".claude", f), "utf8")) as { permissions?: { deny?: unknown } };
      const deny = Array.isArray(j.permissions?.deny) ? j.permissions.deny : [];
      for (const r of deny) if (typeof r === "string" && /^Bash\(git\s+push\b/.test(r)) out.push(`${f}: ${r}`);
    } catch { /* arquivo ausente ou inválido: sem aviso */ }
  }
  return out;
}
