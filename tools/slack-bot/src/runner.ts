import { query } from "@anthropic-ai/claude-agent-sdk";
import { DISALLOWED_TOOLS } from "./config.js";

export interface RunResult {
  ok: boolean;
  text: string;
  denials: string[];
  costUsd?: number;
}

export interface RunOptions {
  repo: string;
  allowedTools: string[];
  model?: string;
  signal?: AbortSignal;
}

/**
 * Roda um prompt (`/qubit ...`) no repo via Claude Agent SDK.
 * Modo `dontAsk`: nada fora de allowedTools roda, e nunca há bypass. Ninguém responde prompts de permissão
 * num bot headless, então o que não estiver liberado é negado e aparece em `denials`.
 */
export async function runQubit(prompt: string, opts: RunOptions): Promise<RunResult> {
  const abortController = new AbortController();
  opts.signal?.addEventListener("abort", () => abortController.abort(), { once: true });
  let result: RunResult = { ok: false, text: "O agente terminou sem resultado.", denials: [] };
  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: opts.repo,
        ...(opts.model ? { model: opts.model } : {}),
        settingSources: ["project", "local"], // carrega CLAUDE.md, .claude/settings.json (hooks da guarda) e a skill /qubit
        skills: "all",
        permissionMode: "dontAsk",
        allowedTools: opts.allowedTools,
        disallowedTools: DISALLOWED_TOOLS,
        abortController,
      },
    })) {
      if (msg.type === "result") {
        const denials = msg.permission_denials.map((d) => d.tool_name);
        if (msg.subtype === "success") {
          result = { ok: !msg.is_error, text: msg.result, denials, costUsd: msg.total_cost_usd };
        } else {
          result = { ok: false, text: `O agente parou: ${msg.subtype}.`, denials, costUsd: msg.total_cost_usd };
        }
      }
    }
  } catch (e) {
    result = { ok: false, text: `Erro ao rodar o agente: ${e instanceof Error ? e.message : String(e)}`, denials: [] };
  }
  return result;
}
