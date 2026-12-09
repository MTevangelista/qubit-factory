import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PolicyContext } from "../../factory-core/src/policy.js";

export interface DevIosConfig {
  repo: string;
  model: string;
  pluginDirs: string[];
  extraTools: string[];
}

export interface PainelConfig {
  port: number;
  stateFile: string;
  devIos: DevIosConfig;
}

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const DEFAULT_CONFIG_PATH = join(ROOT, "painel.config.json");
const DEFAULT_MODEL = "claude-sonnet-5-5"; // a fábrica recomenda Sonnet 5.5 para o orquestrador

const strList = (v: unknown, name: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`${name} deve ser uma lista de textos`);
  return v as string[];
};

/** Valida o JSON do arquivo de config. `needRepo: false` (replay) dispensa o repositório real. */
export function parseConfig(raw: unknown, opts: { baseDir?: string; needRepo?: boolean } = {}): PainelConfig {
  const baseDir = opts.baseDir ?? ROOT;
  if (typeof raw !== "object" || raw === null) throw new Error("config inválida: esperado um objeto JSON");
  const c = raw as Record<string, unknown>;
  const port = c.port === undefined ? 4777 : c.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port deve ser um inteiro entre 1 e 65535");
  const stateFile = c.stateFile === undefined ? ".state/painel.json" : c.stateFile;
  if (typeof stateFile !== "string" || !stateFile) throw new Error("stateFile deve ser um caminho");
  const agents = (c.agents ?? {}) as Record<string, unknown>;
  const d = agents.devIos as Record<string, unknown> | undefined;
  const needRepo = opts.needRepo ?? true;
  if (needRepo && (typeof d !== "object" || d === null || typeof d.repo !== "string" || !d.repo.trim())) {
    throw new Error("agents.devIos.repo é obrigatório (caminho absoluto do repositório iOS)");
  }
  const repoRaw = typeof d?.repo === "string" ? d.repo.trim() : "";
  if (repoRaw && !isAbsolute(repoRaw)) throw new Error("agents.devIos.repo deve ser um caminho absoluto");
  const repo = repoRaw ? resolve(repoRaw) : "";
  if (needRepo && !(existsSync(repo) && statSync(repo).isDirectory())) throw new Error(`agents.devIos.repo não existe: ${repo}`);
  const model = typeof d?.model === "string" && d.model.trim() ? d.model.trim() : DEFAULT_MODEL;
  return {
    port,
    stateFile: resolve(baseDir, stateFile),
    devIos: {
      repo, model,
      pluginDirs: strList(d?.pluginDirs, "agents.devIos.pluginDirs").map((p) => resolve(p)),
      extraTools: strList(d?.extraTools, "agents.devIos.extraTools"),
    },
  };
}

export function loadConfig(path = process.env.PAINEL_CONFIG?.trim() || DEFAULT_CONFIG_PATH, needRepo = true): PainelConfig {
  if (!existsSync(path)) {
    if (!needRepo) return parseConfig({}, { needRepo: false });
    throw new Error(`Config não encontrada: ${path}\nCopie painel.config.example.json para painel.config.json e ajuste agents.devIos.repo.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`Config ilegível (${path}): ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseConfig(raw, { baseDir: dirname(path), needRepo });
}

/** Mesma regra de `factory-gates.sh info` (worktrees: `<repo>-factory`) e do slack-bot. */
export function policyFor(cfg: DevIosConfig): (cwd: string) => PolicyContext {
  return (cwd) => ({
    repo: cwd,
    worktreeRoot: join(dirname(cwd), `${basename(cwd)}-factory`),
    pluginDirs: cfg.pluginDirs,
    extraTools: cfg.extraTools,
  });
}
