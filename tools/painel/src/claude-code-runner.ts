import { randomUUID } from "node:crypto";
import { query, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { evaluateTool, type Decision, type PolicyContext } from "../../factory-core/src/policy.js";
import { sanitizeLine } from "../../factory-core/src/mention.js";
import { Feed, type ActivityEvent, type AgentRunner, type RunId } from "./runner.js";

export const DISALLOWED_TOOLS = ["WebFetch", "WebSearch"];
const MAX_TEXT = 4000;
const MAX_SUMMARY = 300;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Resumo de uma linha do que uma chamada de ferramenta faz (texto de agente: não confiável, só exibido). */
export function summarizeTool(name: string, input: unknown): string {
  const i = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const pick =
    name === "Bash" ? s("command")
    : name === "Read" || name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit" ? s("file_path") || s("notebook_path")
    : name === "Grep" || name === "Glob" ? s("pattern")
    : name === "Agent" || name === "Task" ? s("description") || s("subagent_type")
    : name === "Skill" ? s("skill")
    : "";
  return clip(sanitizeLine(pick), MAX_SUMMARY);
}

/** Mensagem do SDK -> eventos do painel. Só entende o que mostra; o resto some. `result` fica por conta do adaptador. */
export function mapSdkMessage(msg: unknown): ActivityEvent[] {
  if (typeof msg !== "object" || msg === null) return [];
  const m = msg as Record<string, unknown>;
  if (m.type !== "assistant") return [];
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const out: ActivityEvent[] = [];
  for (const b of content) {
    if (typeof b !== "object" || b === null) continue;
    const block = b as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      out.push({ type: "text", text: clip(block.text.trim(), MAX_TEXT) });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      out.push({ type: "tool", tool: block.name, summary: summarizeTool(block.name, block.input) });
    }
  }
  return out;
}

export type QueryFn = typeof query;

interface Run {
  id: RunId;
  cwd: string;
  model?: string;
  feed: Feed;
  sessionId?: string;
  abort: AbortController | null;
  stopRequested: boolean;
}

export interface ClaudeCodeRunnerOptions {
  /** Política de permissão por repositório (a mesma do slack-bot: nada é aprovado por prompt, tudo passa por ela). */
  policyFor: (cwd: string) => PolicyContext;
  /**
   * Modo isolado (agilista): sem ferramentas nativas, sem arquivos de config, sem skills nem plugins; só as
   * ferramentas de `mcpServers` (ou da conta) que `decide` liberar.
   */
  isolated?: { decide: (toolName: string, input: Record<string, unknown>, cwd: string) => Decision; mcpServers?: Record<string, McpServerConfig> };
  /** Troca o `query` do SDK (testes). */
  queryFn?: QueryFn;
}

/** Adaptador do Claude Code (Claude Agent SDK). Um `Run` = uma sessão; `resume` abre outro turno nela. */
export class ClaudeCodeRunner implements AgentRunner {
  private readonly runs = new Map<RunId, Run>();
  private readonly queryFn: QueryFn;
  constructor(private readonly opts: ClaudeCodeRunnerOptions) {
    this.queryFn = opts.queryFn ?? query;
  }

  start(_papel: string, tarefa: string, cwd: string, modelo?: string): RunId {
    const id = randomUUID();
    const run: Run = { id, cwd, ...(modelo ? { model: modelo } : {}), feed: new Feed(), abort: null, stopRequested: false };
    this.runs.set(id, run);
    void this.drive(run, tarefa);
    return id;
  }

  events(id: RunId, from = 0): AsyncIterable<ActivityEvent> {
    const run = this.runs.get(id);
    if (!run) throw new Error(`run desconhecida: ${id}`);
    return run.feed.iterate(from);
  }

  stop(id: RunId): void {
    const run = this.runs.get(id);
    if (!run || run.feed.settled) return;
    run.stopRequested = true;
    run.abort?.abort();
  }

  resume(id: RunId, mensagem: string): void {
    const run = this.runs.get(id);
    if (!run) throw new Error(`run desconhecida: ${id}`);
    if (!run.feed.settled) throw new Error("a run ainda está em andamento");
    if (!run.sessionId) throw new Error("a run não tem sessão para retomar");
    run.stopRequested = false;
    void this.drive(run, mensagem);
  }

  private async drive(run: Run, prompt: string): Promise<void> {
    const abortController = new AbortController();
    run.abort = abortController;
    const policy = this.opts.policyFor(run.cwd);
    const iso = this.opts.isolated;
    let terminal: ActivityEvent | null = null;
    try {
      for await (const msg of this.queryFn({
        prompt,
        options: iso
          ? {
              cwd: run.cwd,
              ...(run.model ? { model: run.model } : {}),
              tools: [],
              settingSources: [],
              permissionMode: "default",
              canUseTool: async (toolName, input) => {
                const d = iso.decide(toolName, input, run.cwd);
                if (d.allow) return { behavior: "allow", updatedInput: input };
                run.feed.push({ type: "status", text: `negado pela política: ${toolName}: ${d.reason}` });
                return { behavior: "deny", message: d.reason };
              },
              ...(iso.mcpServers ? { mcpServers: iso.mcpServers } : {}),
              disallowedTools: DISALLOWED_TOOLS,
              abortController,
            }
          : {
          cwd: run.cwd,
          ...(run.model ? { model: run.model } : {}),
          ...(run.sessionId ? { resume: run.sessionId } : {}),
          settingSources: ["project", "local"], // CLAUDE.md, hooks da guarda (.claude/settings.json) e a skill /qubit
          skills: "all",
          permissionMode: "default", // nunca bypass; sem ninguém para responder prompt, tudo passa por canUseTool
          canUseTool: async (toolName, input) => {
            const d = evaluateTool(toolName, input, policy);
            if (d.allow) return { behavior: "allow", updatedInput: input };
            run.feed.push({ type: "status", text: `negado pela política: ${toolName}: ${d.reason}` });
            return { behavior: "deny", message: d.reason };
          },
          ...(policy.pluginDirs.length ? { plugins: policy.pluginDirs.map((path) => ({ type: "local" as const, path })) } : {}),
          disallowedTools: DISALLOWED_TOOLS,
          abortController,
        },
      })) {
        const sid = (msg as { session_id?: unknown }).session_id;
        if (typeof sid === "string" && sid) run.sessionId = sid;
        for (const ev of mapSdkMessage(msg)) run.feed.push(ev);
        if (msg.type === "result") {
          terminal = msg.subtype === "success"
            ? { type: "result", ok: !msg.is_error, text: clip(msg.result, MAX_TEXT), costUsd: msg.total_cost_usd }
            : { type: "result", ok: false, text: `O agente parou: ${msg.subtype}.`, costUsd: msg.total_cost_usd };
        }
      }
    } catch (e) {
      if (!run.stopRequested) terminal = { type: "error", message: e instanceof Error ? e.message : String(e) };
    }
    if (run.stopRequested) terminal = { type: "result", ok: false, text: "Parado pela pessoa.", stopped: true };
    run.abort = null;
    run.feed.push(terminal ?? { type: "result", ok: false, text: "O agente terminou sem resultado." });
  }
}
