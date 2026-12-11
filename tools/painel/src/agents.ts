import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DevAgentConfig } from "./config.js";

/** Um agente Dev depois da validação de inicialização. `disabledReason` preenchido = desabilitado. */
export interface AgentSpec extends DevAgentConfig {
  /** Perfil de stack lido do factory/config.sh do repositório (só para exibir). Vazio se não deu para ler. */
  profile: string;
  disabledReason?: string;
}

/** Lê `FACTORY_PROFILE="..."` do factory/config.sh SEM executá-lo (o arquivo é do repositório, não é confiável). */
export function readProfile(configSh: string): string {
  let text: string;
  try { text = readFileSync(configSh, "utf8"); } catch { return ""; }
  const m = /^[ \t]*(?:export[ \t]+)?FACTORY_PROFILE=(?:"([A-Za-z0-9_-]{1,40})"|'([A-Za-z0-9_-]{1,40})'|([A-Za-z0-9_-]{1,40}))[ \t]*(?:#.*)?$/m.exec(text);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
}

/**
 * Confere um agente na inicialização: o repositório existe e tem a fábrica instalada (factory/config.sh).
 * Nunca lança: o problema vira `disabledReason`, e os outros agentes sobem normalmente. A stack não é fixada no
 * código: o perfil vem do config.sh do próprio repositório (mesmo arquivo que a fábrica usa).
 */
export function inspectAgent(cfg: DevAgentConfig): AgentSpec {
  const bad = (reason: string): AgentSpec => ({ ...cfg, profile: "", disabledReason: reason });
  try {
    if (!existsSync(cfg.repo) || !statSync(cfg.repo).isDirectory()) return bad(`o repositório não existe: ${cfg.repo}`);
    const configSh = join(cfg.repo, "factory", "config.sh");
    if (!existsSync(configSh)) return bad("a fábrica não está instalada neste repositório (falta factory/config.sh; rode /qubit init nele)");
    return { ...cfg, profile: readProfile(configSh) };
  } catch (e) {
    return bad(`não foi possível ler o repositório: ${e instanceof Error ? e.message : String(e)}`);
  }
}
