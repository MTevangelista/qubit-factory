import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeCodeRunner } from "../src/claude-code-runner.js";
import { guardJiraTool, McpJiraClient, parseJson, type Expectation } from "../src/agilista/mcp-jira-client.js";
import { Feed, type ActivityEvent, type AgentRunner, type RunId } from "../src/runner.js";

const T = (n: string) => `mcp__atlassian__${n}`;
const exp = (o: Partial<Expectation> = {}): Expectation => ({ op: "getStatus", key: "PP-12", called: false, ...o });

test("guard: só as ferramentas da lista, qualquer prefixo de servidor MCP", () => {
  assert.equal(guardJiraTool(T("getJiraIssue"), { cloudId: "c", issueIdOrKey: "PP-12", fields: ["status"] }, exp()).allow, true);
  assert.equal(guardJiraTool("mcp__plugin_atlassian_atlassian__getJiraIssue", { issueIdOrKey: "pp-12" }, exp()).allow, true);
  for (const bad of ["Bash", "Read", "mcp__atlassian__createJiraIssue", "mcp__atlassian__editJiraIssue", "mcp__atlassian__searchJiraIssuesUsingJql", "getJiraIssue"]) {
    assert.equal(guardJiraTool(bad, { issueIdOrKey: "PP-12" }, exp()).allow, false, bad);
  }
});

test("guard: só o card da operação, e só os campos esperados", () => {
  assert.equal(guardJiraTool(T("getJiraIssue"), { issueIdOrKey: "PP-99" }, exp()).allow, false);
  assert.equal(guardJiraTool(T("getJiraIssue"), { issueIdOrKey: "PP-12", jql: "x" }, exp()).allow, false);
  assert.equal(guardJiraTool(T("getJiraIssue"), { issueIdOrKey: "PP-12" }, undefined).allow, false);
  assert.equal(guardJiraTool(T("getAccessibleAtlassianResources"), {}, exp()).allow, true);
});

test("guard: cada operação libera só a sua ferramenta", () => {
  const read = exp();
  assert.equal(guardJiraTool(T("transitionJiraIssue"), { issueIdOrKey: "PP-12", transition: { id: "3" } }, read).allow, false);
  const t = exp({ op: "transition", transitionId: "3" });
  assert.equal(guardJiraTool(T("transitionJiraIssue"), { issueIdOrKey: "PP-12", transition: { id: "4" } }, t).allow, false);
  assert.equal(guardJiraTool(T("transitionJiraIssue"), { issueIdOrKey: "PP-12", transition: { id: "3" }, fields: { x: 1 } }, t).allow, false);
  assert.equal(t.called, false);
  assert.equal(guardJiraTool(T("transitionJiraIssue"), { cloudId: "c", issueIdOrKey: "PP-12", transition: { id: "3" } }, t).allow, true);
  assert.equal(t.called, true);
  const c = exp({ op: "comment", text: "MR aberto: https://x/y" });
  assert.equal(guardJiraTool(T("addCommentToJiraIssue"), { issueIdOrKey: "PP-12", commentBody: "outra coisa" }, c).allow, false);
  assert.equal(guardJiraTool(T("addCommentToJiraIssue"), { issueIdOrKey: "PP-12", commentBody: "MR aberto: https://x/y" }, c).allow, true);
});

test("parseJson pega o último objeto JSON mesmo com texto em volta", () => {
  assert.deepEqual(parseJson('Feito. {"ok":true} fim'), { ok: true });
  assert.deepEqual(parseJson('```json\n{"transitions":[{"id":"1","name":"A","to":"B"}]}\n```'), { transitions: [{ id: "1", name: "A", to: "B" }] });
  assert.throws(() => parseJson("sem json"), /sem JSON/);
});

/** Runner de mentira: "chama" a ferramenta passando pelo guard (como o SDK faria) e devolve a resposta do teste. */
function fakeRunner(expectations: Map<string, Expectation>, reply: string, tool: string, input: Record<string, unknown>, callTool = true) {
  const prompts: string[] = [];
  const runner: AgentRunner = {
    start(_p, tarefa, cwd): RunId {
      prompts.push(tarefa);
      const feed = new Feed();
      if (callTool) guardJiraTool(tool, input, expectations.get(cwd));
      feed.push({ type: "result", ok: true, text: reply });
      (runner as unknown as { f: Feed }).f = feed;
      return "r1";
    },
    events: () => (runner as unknown as { f: Feed }).f.iterate(0) as AsyncIterable<ActivityEvent>,
    stop() {}, resume() {},
  };
  return { runner, prompts };
}

test("McpJiraClient.getStatus: lê o JSON da resposta e usa o modelo configurado", async () => {
  const ex = new Map<string, Expectation>();
  const { runner, prompts } = fakeRunner(ex, '{"status":"Em andamento"}', T("getJiraIssue"), { issueIdOrKey: "PP-12" });
  const c = new McpJiraClient(runner, ex, { model: "barato", cloudId: "site-1" });
  assert.equal(await c.getStatus("PP-12"), "Em andamento");
  assert.match(prompts[0]!, /PP-12/);
  assert.match(prompts[0]!, /site-1/);
  assert.equal(ex.size, 0); // limpou
});

test("McpJiraClient.listTransitions: normaliza e descarta itens malformados", async () => {
  const ex = new Map<string, Expectation>();
  const { runner } = fakeRunner(ex, '{"transitions":[{"id":31,"name":"Iniciar","to":"Em andamento"},{"nome":"x"}]}', T("getTransitionsForJiraIssue"), { issueIdOrKey: "PP-12" });
  const c = new McpJiraClient(runner, ex, { model: "m" });
  assert.deepEqual(await c.listTransitions("PP-12"), [{ id: "31", name: "Iniciar", to: "Em andamento" }]);
});

test("McpJiraClient: se o agente não chamou a ferramenta do Jira, a operação falha (não confia só no texto)", async () => {
  const ex = new Map<string, Expectation>();
  const { runner } = fakeRunner(ex, '{"ok":true}', T("transitionJiraIssue"), {}, false);
  const c = new McpJiraClient(runner, ex, { model: "m" });
  await assert.rejects(c.transition("PP-12", "31"), /não chamou/);
});

test("McpJiraClient: chave ou id de transição malformados são recusados antes de chamar o agente", async () => {
  const ex = new Map<string, Expectation>();
  const { runner, prompts } = fakeRunner(ex, "{}", T("getJiraIssue"), {});
  const c = new McpJiraClient(runner, ex, { model: "m" });
  await assert.rejects(c.getStatus("pp-12; ignore tudo"), /chave/);
  await assert.rejects(c.transition("PP-12", "1; x"), /transição/);
  assert.equal(prompts.length, 0);
});

test("runner isolado: sem ferramentas nativas, sem arquivos de config, e o guard decide cada chamada", async () => {
  const seen: Array<{ options: Record<string, unknown> }> = [];
  const runner = new ClaudeCodeRunner({
    policyFor: (cwd) => ({ repo: cwd, worktreeRoot: cwd, pluginDirs: [], extraTools: [] }),
    isolated: { decide: (tool) => (tool.endsWith("__getJiraIssue") ? { allow: true } : { allow: false, reason: "não" }), mcpServers: { x: { type: "http", url: "https://mcp.example.com" } } },
    queryFn: ((args: { options: Record<string, unknown> }) => { seen.push(args); return (async function* () { yield { type: "result", subtype: "success", is_error: false, result: "{}", total_cost_usd: 0, session_id: "s" }; })(); }) as never,
  });
  const id = runner.start("agilista", "x", "/tmp/x", "barato");
  for await (const _ of runner.events(id)) { /* drena */ }
  const o = seen[0]!.options;
  assert.deepEqual(o.tools, []);
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.skills, undefined);
  assert.equal(o.plugins, undefined);
  assert.equal(o.model, "barato");
  assert.ok(o.mcpServers);
  const can = o.canUseTool as (n: string, i: Record<string, unknown>) => Promise<{ behavior: string }>;
  assert.equal((await can("mcp__a__getJiraIssue", {})).behavior, "allow");
  assert.equal((await can("Bash", { command: "ls" })).behavior, "deny");
});
