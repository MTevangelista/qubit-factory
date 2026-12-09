import { query } from "@anthropic-ai/claude-agent-sdk";
import { DISALLOWED_TOOLS } from "./config.js";
import { evaluateTool, type PolicyContext } from "./policy.js";

export interface RunResult {
  ok: boolean;
  text: string;
  denials: string[];
  /** Motivos das negações da política do bot (src/policy.ts), na ordem. */
  policyDenials: string[];
  costUsd?: number;
}

export interface RunOptions {
  repo: string;
  policy: PolicyContext;
  model?: string;
  signal?: AbortSignal;
}

/**
 * Roda um prompt (`/qubit ...`) no repo via Claude Agent SDK.
 * Permissões: política programática (`canUseTool`), sem bypass. Ninguém responde prompt num bot headless, então
 * o que a política nega volta ao agente com o motivo e aparece em `policyDenials`.
 */
export async function runQubit(prompt: string, opts: RunOptions): Promise<RunResult> {
  const abortController = new AbortController();
  opts.signal?.addEventListener("abort", () => abortController.abort(), { once: true });
  const policyDenials: string[] = [];
  let result: RunResult = { ok: false, text: "O agente terminou sem resultado.", denials: [], policyDenials };
  try {
    for await (const msg of query({
      prompt,
      options: {
        cwd: opts.repo,
        ...(opts.model ? { model: opts.model } : {}),
        settingSources: ["project", "local"], // carrega CLAUDE.md, .claude/settings.json (hooks da guarda) e a skill /qubit
        skills: "all",
        // Modo `default` + canUseTool: nada é aprovado por prompt (não há quem responda); cada chamada passa pela
        // política em src/policy.ts, que olha a estrutura do comando. Nunca há bypassPermissions.
        permissionMode: "default",
        canUseTool: async (toolName, input) => {
          const d = evaluateTool(toolName, input, opts.policy);
          if (d.allow) return { behavior: "allow", updatedInput: input };
          policyDenials.push(`${toolName}: ${d.reason}`);
          console.warn(`[policy] negado ${toolName}: ${d.reason}`);
          return { behavior: "deny", message: d.reason };
        },
        ...(opts.policy.pluginDirs.length ? { plugins: opts.policy.pluginDirs.map((path) => ({ type: "local" as const, path })) } : {}),
        disallowedTools: DISALLOWED_TOOLS,
        abortController,
      },
    })) {
      if (msg.type === "result") {
        const denials = msg.permission_denials.map((d) => d.tool_name);
        if (msg.subtype === "success") {
          result = { ok: !msg.is_error, text: msg.result, denials, policyDenials, costUsd: msg.total_cost_usd };
        } else {
          result = { ok: false, text: `O agente parou: ${msg.subtype}.`, denials, policyDenials, costUsd: msg.total_cost_usd };
        }
      }
    }
  } catch (e) {
    result = { ok: false, text: `Erro ao rodar o agente: ${e instanceof Error ? e.message : String(e)}`, denials: [], policyDenials };
  }
  return result;
}
