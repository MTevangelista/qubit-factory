import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { parseBoards, type Boards } from "./agilista/boards.js";
import { PROJECT_KEY, type ApprovedTarget } from "./agilista/proposal.js";
import type { PolicyContext } from "../../factory-core/src/policy.js";

export interface DevIosConfig {
  repo: string;
  model: string;
  pluginDirs: string[];
  extraTools: string[];
}

export interface AgilistaConfig {
  /** Estado inicial da chave liga/desliga (a escolha feita na interface fica no arquivo de estado e vence). */
  enabled: boolean;
  /** `mcp` = Atlassian MCP pelo runner do Claude Code; `fake` = Jira em memória (só demonstração). */
  client: "mcp" | "fake";
  model: string;
  cloudId?: string;
  mcpServers?: Record<string, McpServerConfig>;
  /** Mapa de colunas por board (chave do projeto, ou `*`). */
  boards: Boards;
  mergePollMs: number;
  /** Criação de cards a partir da conversa (fase 3). Ausente = o agilista não cria cards. */
  creation?: CreationConfig;
}

export interface CreationConfig extends ApprovedTarget {
  /** Modelo barato que redige a proposta (sem ferramentas). */
  draftModel: string;
}

export interface PainelConfig {
  port: number;
  stateFile: string;
  devIos: DevIosConfig;
  /** Ausente = sem agilista (sem chave na interface). */
  agilista?: AgilistaConfig;
}

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const DEFAULT_CONFIG_PATH = join(ROOT, "painel.config.json");
const DEFAULT_MODEL = "claude-sonnet-5-5"; // a fábrica recomenda Sonnet 5.5 para o orquestrador
const DEFAULT_AGILISTA_MODEL = "claude-haiku-5-5"; // modelo barato: o agilista só transporta chamadas ao Jira
const MIN_MERGE_POLL_MS = 5_000;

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
  const agilista = parseAgilista(agents.agilista);
  return {
    port,
    stateFile: resolve(baseDir, stateFile),
    ...(agilista ? { agilista } : {}),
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

function parseAgilista(raw: unknown): AgilistaConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null) throw new Error("agents.agilista deve ser um objeto");
  const a = raw as Record<string, unknown>;
  if (a.enabled !== undefined && typeof a.enabled !== "boolean") throw new Error("agents.agilista.enabled deve ser true ou false");
  const client = a.client === undefined ? "mcp" : a.client;
  if (client !== "mcp" && client !== "fake") throw new Error('agents.agilista.client deve ser "mcp" ou "fake"');
  const model = typeof a.model === "string" && a.model.trim() ? a.model.trim() : DEFAULT_AGILISTA_MODEL;
  const poll = a.mergePollMs === undefined ? 60_000 : a.mergePollMs;
  if (typeof poll !== "number" || !Number.isInteger(poll) || poll < MIN_MERGE_POLL_MS) throw new Error(`agents.agilista.mergePollMs deve ser um inteiro de pelo menos ${MIN_MERGE_POLL_MS}`);
  if (a.cloudId !== undefined && a.cloudId !== "" && (typeof a.cloudId !== "string" || !/^[\w.-]{1,80}$/.test(a.cloudId))) throw new Error("agents.agilista.cloudId inválido");
  if (a.mcpServers !== undefined && (typeof a.mcpServers !== "object" || a.mcpServers === null || Array.isArray(a.mcpServers))) throw new Error("agents.agilista.mcpServers deve ser um objeto");
  return {
    enabled: a.enabled ?? false,
    client,
    model,
    mergePollMs: poll,
    boards: parseBoards(a.boards, "agents.agilista.boards"),
    ...(a.creation !== undefined ? { creation: parseCreation(a.creation) } : {}),
    ...(typeof a.cloudId === "string" && a.cloudId ? { cloudId: a.cloudId } : {}),
    ...(a.mcpServers ? { mcpServers: a.mcpServers as Record<string, McpServerConfig> } : {}),
  };
}

/**
 * `creation`: o projeto onde criar e, por board (chave do projeto, ou `*`), os nomes dos tipos de issue. Nada disso
 * está no código: o Jira de cada time nomeia os tipos de um jeito (Story/História, Sub-task/Subtarefa).
 */
export function parseCreation(raw: unknown): CreationConfig {
  const name = "agents.agilista.creation";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${name} deve ser um objeto`);
  const c = raw as Record<string, unknown>;
  if (typeof c.project !== "string" || !PROJECT_KEY.test(c.project)) throw new Error(`${name}.project deve ser a chave do projeto do Jira (ex.: PP)`);
  if (typeof c.boards !== "object" || c.boards === null || Array.isArray(c.boards)) throw new Error(`${name}.boards deve ser um objeto (chave do projeto ou "*" -> tipos)`);
  const boards = c.boards as Record<string, unknown>;
  const b = (boards[c.project] ?? boards["*"]) as Record<string, unknown> | undefined;
  if (typeof b !== "object" || b === null) throw new Error(`${name}.boards precisa de "${c.project}" ou "*"`);
  const type = (k: string): string => {
    const v = b[k];
    if (typeof v !== "string" || !v.trim() || v.length > 60) throw new Error(`${name}.boards.${boards[c.project as string] ? c.project : "*"}.${k} deve ser o nome do tipo de issue`);
    return v.trim();
  };
  const draftModel = typeof c.draftModel === "string" && c.draftModel.trim() ? c.draftModel.trim() : DEFAULT_AGILISTA_MODEL;
  return { project: c.project, storyType: type("storyType"), subtaskType: type("subtaskType"), draftModel };
}
