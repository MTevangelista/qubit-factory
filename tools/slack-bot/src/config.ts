import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseIdList, type AllowlistConfig } from "./allowlist.js";
import type { PolicyContext } from "./policy.js";

export interface Config extends AllowlistConfig {
  botToken: string;
  appToken: string;
  repo: string;
  pollMs: number;
  /** Contexto da política de permissão (src/policy.ts). */
  policy: PolicyContext;
  model: string;
  stateFile: string;
}

export const DISALLOWED_TOOLS = ["WebFetch", "WebSearch"];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string): string => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`Variável ${k} ausente no .env`);
    return v;
  };
  const botToken = need("SLACK_BOT_TOKEN");
  const appToken = need("SLACK_APP_TOKEN");
  if (!botToken.startsWith("xoxb-")) throw new Error("SLACK_BOT_TOKEN deve começar com xoxb-");
  if (!appToken.startsWith("xapp-")) throw new Error("SLACK_APP_TOKEN deve começar com xapp-");

  const allowedUsers = parseIdList(env.ALLOWED_USER_IDS, "ALLOWED_USER_IDS");
  const allowedChannels = parseIdList(env.ALLOWED_CHANNEL_IDS, "ALLOWED_CHANNEL_IDS");
  if (allowedUsers.size === 0 || allowedChannels.size === 0) {
    throw new Error("ALLOWED_USER_IDS e ALLOWED_CHANNEL_IDS são obrigatórias (sem allowlist o bot não sobe).");
  }
  const approvers = parseIdList(env.APPROVER_USER_IDS, "APPROVER_USER_IDS");

  const defaultRepo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const repo = resolve(env.FACTORY_REPO?.trim() || defaultRepo);
  const poll = Number(env.POLL_INTERVAL_SECONDS || 5);
  const list = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const pluginDirs = list(env.QUBIT_PLUGIN_DIR).map((d) => resolve(d));
  const policy: PolicyContext = {
    repo,
    worktreeRoot: join(dirname(repo), `${basename(repo)}-factory`), // mesma regra de `factory-gates.sh info` (worktrees:)
    pluginDirs,
    extraTools: list(env.QUBIT_EXTRA_TOOLS),
  };
  return {
    botToken, appToken, allowedUsers, allowedChannels, approvers, repo,
    pollMs: Math.max(2, Number.isFinite(poll) ? poll : 5) * 1000,
    policy,
    // O orquestrador roda no modelo da sessão; a fábrica recomenda Sonnet 5.5 (os subagentes têm modelo fixo).
    stateFile: resolve(env.STATE_FILE?.trim() || fileURLToPath(new URL("../.state/runs.json", import.meta.url))),
    model: env.QUBIT_MODEL?.trim() || "claude-sonnet-5-5",
  };
}
