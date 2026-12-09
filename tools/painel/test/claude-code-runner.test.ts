import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeCodeRunner, mapSdkMessage, summarizeTool } from "../src/claude-code-runner.js";
import type { ActivityEvent } from "../src/runner.js";

const assistant = (...content: object[]) => ({ type: "assistant", session_id: "sess-1", message: { content } });
const result = (extra: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "feito", total_cost_usd: 0.5, session_id: "sess-1", ...extra });
const policyFor = (cwd: string) => ({ repo: cwd, worktreeRoot: `${cwd}-factory`, pluginDirs: [], extraTools: [] });

async function collect(it: AsyncIterable<ActivityEvent>): Promise<ActivityEvent[]> {
  const out: ActivityEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

test("mapSdkMessage: texto, comando e edição viram atividade; o resto some", () => {
  const evs = mapSdkMessage(assistant(
    { type: "text", text: "  vou rodar os testes " },
    { type: "tool_use", name: "Bash", input: { command: "swift test\n--parallel" } },
    { type: "tool_use", name: "Edit", input: { file_path: "/repo/Sources/Login.swift" } },
    { type: "thinking", thinking: "..." },
  ));
  assert.deepEqual(evs, [
    { type: "text", text: "vou rodar os testes" },
    { type: "tool", tool: "Bash", summary: "swift test --parallel" },
    { type: "tool", tool: "Edit", summary: "/repo/Sources/Login.swift" },
  ]);
  assert.deepEqual(mapSdkMessage({ type: "user" }), []);
  assert.deepEqual(mapSdkMessage(null), []);
  assert.deepEqual(mapSdkMessage({ type: "assistant", message: {} }), []);
});

test("summarizeTool limita o tamanho e tolera entrada estranha", () => {
  assert.ok(summarizeTool("Bash", { command: "x".repeat(1000) }).length <= 300);
  assert.equal(summarizeTool("Bash", null), "");
  assert.equal(summarizeTool("Grep", { pattern: "foo" }), "foo");
});

test("start/events: entrega a atividade e termina no resultado", async () => {
  const seen: unknown[] = [];
  const runner = new ClaudeCodeRunner({
    policyFor,
    queryFn: ((args: { prompt: string; options: Record<string, unknown> }) => {
      seen.push(args);
      return (async function* () {
        yield { type: "system", subtype: "init", session_id: "sess-1" };
        yield assistant({ type: "tool_use", name: "Bash", input: { command: "ls" } });
        yield result();
      })();
    }) as never,
  });
  const id = runner.start("dev-ios", "/qubit tela", "/repo", "modelo-x");
  const evs = await collect(runner.events(id));
  assert.deepEqual(evs.map((e) => e.type), ["tool", "result"]);
  assert.deepEqual(evs[1], { type: "result", ok: true, text: "feito", costUsd: 0.5 });
  const a = seen[0] as { prompt: string; options: Record<string, unknown> };
  assert.equal(a.prompt, "/qubit tela");
  assert.equal(a.options.cwd, "/repo");
  assert.equal(a.options.model, "modelo-x");
  assert.equal(a.options.permissionMode, "default"); // nunca bypass
  assert.equal(typeof a.options.canUseTool, "function");
  assert.equal(a.options.resume, undefined);
});

test("events com `from` retoma sem repetir o que já foi lido", async () => {
  const runner = new ClaudeCodeRunner({
    policyFor,
    queryFn: (() => (async function* () { yield assistant({ type: "text", text: "um" }); yield assistant({ type: "text", text: "dois" }); yield result(); })()) as never,
  });
  const id = runner.start("dev-ios", "x", "/repo");
  await collect(runner.events(id));
  assert.deepEqual((await collect(runner.events(id, 1))).map((e) => e.type), ["text", "result"]);
});

test("stop interrompe o turno e termina com resultado `stopped`", async () => {
  const runner = new ClaudeCodeRunner({
    policyFor,
    queryFn: ((args: { options: { abortController: AbortController } }) => (async function* () {
      yield assistant({ type: "text", text: "começando" });
      await new Promise<void>((_, rej) => args.options.abortController.signal.addEventListener("abort", () => rej(new Error("abortado"))));
    })()) as never,
  });
  const id = runner.start("dev-ios", "x", "/repo");
  const it = runner.events(id)[Symbol.asyncIterator]();
  assert.equal((await it.next()).value.type, "text");
  runner.stop(id);
  const last = (await it.next()).value as ActivityEvent;
  assert.deepEqual(last, { type: "result", ok: false, text: "Parado pela pessoa.", stopped: true });
  assert.equal((await it.next()).done, true);
});

test("erro do SDK vira evento `error`", async () => {
  const runner = new ClaudeCodeRunner({ policyFor, queryFn: (() => (async function* () { throw new Error("sem rede"); })()) as never });
  const evs = await collect(runner.events(runner.start("dev-ios", "x", "/repo")));
  assert.deepEqual(evs, [{ type: "error", message: "sem rede" }]);
});

test("resume abre novo turno na mesma sessão (passa `resume` e a mensagem)", async () => {
  const calls: Array<{ prompt: string; resume?: string }> = [];
  const runner = new ClaudeCodeRunner({
    policyFor,
    queryFn: ((args: { prompt: string; options: { resume?: string } }) => {
      calls.push({ prompt: args.prompt, ...(args.options.resume ? { resume: args.options.resume } : {}) });
      return (async function* () { yield assistant({ type: "text", text: `ok ${calls.length}` }); yield result(); })();
    }) as never,
  });
  const id = runner.start("dev-ios", "primeira", "/repo");
  const first = await collect(runner.events(id));
  runner.resume(id, "continue");
  const second = await collect(runner.events(id, first.length));
  assert.deepEqual(calls, [{ prompt: "primeira" }, { prompt: "continue", resume: "sess-1" }]);
  assert.deepEqual(second.map((e) => e.type), ["text", "result"]);
});

test("resume com turno em andamento é recusado", () => {
  const runner = new ClaudeCodeRunner({ policyFor, queryFn: (() => (async function* () { await new Promise(() => undefined); })()) as never });
  const id = runner.start("dev-ios", "x", "/repo");
  assert.throws(() => runner.resume(id, "oi"));
});

test("a política do bot decide as ferramentas: escrita fora do repo é negada", async () => {
  let decision: unknown;
  const runner = new ClaudeCodeRunner({
    policyFor,
    queryFn: ((args: { options: { canUseTool: (n: string, i: object) => Promise<unknown> } }) => (async function* () {
      decision = await args.options.canUseTool("Write", { file_path: "/etc/passwd", content: "x" });
      yield result();
    })()) as never,
  });
  const evs = await collect(runner.events(runner.start("dev-ios", "x", "/repo")));
  assert.equal((decision as { behavior: string }).behavior, "deny");
  assert.ok(evs.some((e) => e.type === "status" && /negado/.test(e.text)));
});
