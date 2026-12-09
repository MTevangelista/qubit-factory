import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseIdList, type AllowlistConfig } from "./allowlist.js";

export interface Config extends AllowlistConfig {
  botToken: string;
  appToken: string;
  repo: string;
  pollMs: number;
  allowedTools: string[];
  model: string;
  stateFile: string;
}

/** Padrão restrito: o que a fábrica precisa para rodar, sem WebFetch/WebSearch e sem bypass. */
export const DEFAULT_ALLOWED_TOOLS = [
  "Read", "Grep", "Glob", "Edit", "Write", "Agent", "Skill", "SendMessage",
  "Bash(git:*)", "Bash(bash:*)", "Bash(gh:*)", "Bash(glab:*)",
  "Bash(xcodebuild:*)", "Bash(xcrun:*)", "Bash(swift:*)", "Bash(swiftlint:*)",
  "Bash(ls:*)", "Bash(cat:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(sed:*)", "Bash(rg:*)",
  "Bash(printf:*)", "Bash(mkdir:*)", "Bash(cd:*)", "Bash(pwd)", "Bash(date:*)", "Bash(wc:*)", "Bash(python3:*)",
];

export const DISALLOWED_TOOLS = [
  "WebFetch", "WebSearch",
  "Bash(git push --force:*)", "Bash(git push -f:*)", "Bash(sudo:*)", "Bash(rm -rf:*)", "Bash(curl:*)", "Bash(wget:*)",
];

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
  const extra = (env.QUBIT_ALLOWED_TOOLS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    botToken, appToken, allowedUsers, allowedChannels, approvers, repo,
    pollMs: Math.max(2, Number.isFinite(poll) ? poll : 5) * 1000,
    allowedTools: extra.length ? extra : DEFAULT_ALLOWED_TOOLS,
    // O orquestrador roda no modelo da sessão; a fábrica recomenda Sonnet 5.5 (os subagentes têm modelo fixo).
    stateFile: resolve(env.STATE_FILE?.trim() || fileURLToPath(new URL("../.state/runs.json", import.meta.url))),
    model: env.QUBIT_MODEL?.trim() || "claude-sonnet-5-5",
  };
}
