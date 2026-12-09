import assert from "node:assert/strict";
import { test } from "node:test";
import { guardJiraTool, McpJiraClient, type Expectation } from "../src/agilista/mcp-jira-client.js";
import type { CreateIssueInput } from "../src/agilista/jira-client.js";
import { Feed, type AgentRunner } from "../src/runner.js";

const T = (n: string) => `mcp__atlassian__${n}`;
const story: CreateIssueInput = { project: "PP", issueType: "Story", summary: "Login", description: "Desc\n\n- a", labels: ["qubit-p-ab", "qubit-p-ab-story"] };
const sub: CreateIssueInput = { ...story, issueType: "Sub-task", summary: "Tela", parent: "PP-10", labels: ["qubit-p-ab", "qubit-p-ab-s1"] };
const create = (c: CreateIssueInput, o: Partial<Expectation> = {}): Expectation => ({ op: "createIssue", key: "", create: c, allowedProjects: ["PP"], called: false, ...o });
const okInput = (c: CreateIssueInput): Record<string, unknown> => ({
  cloudId: "x", projectKey: c.project, issueTypeName: c.issueType, summary: c.summary, description: c.description,
  ...(c.parent ? { parent: c.parent } : {}), additional_fields: { labels: c.labels }, contentFormat: "markdown",
});

test("guard criação: só os valores aprovados passam", () => {
  assert.equal(guardJiraTool(T("createJiraIssue"), okInput(story), create(story)).allow, true);
  assert.equal(guardJiraTool(T("createJiraIssue"), okInput(sub), create(sub)).allow, true);
});

test("guard criação: recusa campo, valor, projeto e ferramenta fora do aprovado", () => {
  const deny = (input: Record<string, unknown>, e = create(story), tool = "createJiraIssue") => guardJiraTool(T(tool), input, e);
  const base = okInput(story);
  assert.equal(deny({ ...base, assignee_account_id: "u1" }).allow, false); // campo fora da lista
  assert.equal(deny({ ...base, summary: "Outro" }).allow, false);
  assert.equal(deny({ ...base, description: "Desc alterada" }).allow, false);
  assert.equal(deny({ ...base, issueTypeName: "Bug" }).allow, false);
  assert.equal(deny({ ...base, projectKey: "OUTRO" }).allow, false);
  assert.equal(deny({ ...base, parent: "PP-1" }).allow, false); // Story não tem pai
  assert.equal(deny({ ...okInput(sub), parent: "PP-99" }, create(sub)).allow, false);
  assert.equal(deny({ ...base, additional_fields: { labels: story.labels, priority: { name: "Highest" } } }).allow, false);
  assert.equal(deny({ ...base, additional_fields: { labels: ["outro"] } }).allow, false);
  assert.equal(deny({ ...base, additional_fields: undefined }).allow, false);
  assert.equal(deny(base, create(story, { allowedProjects: ["XX"] })).allow, false); // projeto não é o configurado
  assert.equal(deny(base, create(story, { allowedProjects: undefined })).allow, false);
  assert.equal(deny(base, create({ ...story, project: "XX" }, { allowedProjects: ["PP"] })).allow, false);
  assert.equal(deny(base, { op: "createIssue", key: "", called: false }).allow, false); // sem criação aprovada
  assert.equal(deny(base, { op: "getStatus", key: "PP-1", called: false }).allow, false); // operação errada
  for (const bad of ["editJiraIssue", "transitionJiraIssue", "createIssueLink", "lookupJiraAccountId"]) assert.equal(deny(base, create(story), bad).allow, false, bad);
});

test("guard criação: o card da operação é criado uma vez só (nada de retry do agente)", () => {
  const e = create(story);
  assert.equal(guardJiraTool(T("createJiraIssue"), okInput(story), e).allow, true);
  assert.equal(e.called, true);
  assert.equal(guardJiraTool(T("createJiraIssue"), okInput(story), e).allow, false);
});

test("guard busca e tipos: JQL exato, campos conhecidos, só o projeto pedido", () => {
  const jql = 'project = "PP" AND labels = "qubit-p-ab"';
  const s = (): Expectation => ({ op: "search", key: "", jql, called: false });
  assert.equal(guardJiraTool(T("searchJiraIssuesUsingJql"), { cloudId: "c", jql, fields: ["summary", "labels"], maxResults: 50 }, s()).allow, true);
  assert.equal(guardJiraTool(T("searchJiraIssuesUsingJql"), { jql: "project = PP" }, s()).allow, false);
  assert.equal(guardJiraTool(T("searchJiraIssuesUsingJql"), { jql, fields: ["description"] }, s()).allow, false);
  assert.equal(guardJiraTool(T("searchJiraIssuesUsingJql"), { jql, maxResults: 5000 }, s()).allow, false);
  assert.equal(guardJiraTool(T("searchJiraIssuesUsingJql"), { jql, expand: "names" }, s()).allow, false);
  const t = (): Expectation => ({ op: "issueTypes", key: "", project: "PP", called: false });
  assert.equal(guardJiraTool(T("getJiraProjectIssueTypesMetadata"), { cloudId: "c", projectIdOrKey: "PP" }, t()).allow, true);
  assert.equal(guardJiraTool(T("getJiraProjectIssueTypesMetadata"), { projectIdOrKey: "XX" }, t()).allow, false);
  assert.equal(guardJiraTool(T("createJiraIssue"), okInput(story), s()).allow, false); // busca não cria
});

/** Runner de mentira que "chama a ferramenta" pelo guard, como o SDK faria. */
function fake(expectations: Map<string, Expectation>, reply: string, tool: string, input: Record<string, unknown>) {
  const prompts: string[] = [];
  let feed = new Feed();
  const runner: AgentRunner = {
    start(_p, tarefa, cwd) { prompts.push(tarefa); feed = new Feed(); guardJiraTool(tool, input, expectations.get(cwd)); feed.push({ type: "result", ok: true, text: reply }); return "r"; },
    events: () => feed.iterate(0), stop() {}, resume() {},
  };
  return { runner, prompts };
}

test("McpJiraClient.createIssue: devolve a chave; recusa projeto fora do configurado antes de chamar o agente", async () => {
  const ex = new Map<string, Expectation>();
  const { runner, prompts } = fake(ex, '{"key":"PP-11"}', T("createJiraIssue"), okInput(story));
  const c = new McpJiraClient(runner, ex, { model: "m", allowedProjects: ["PP"] });
  assert.deepEqual(await c.createIssue(story), { key: "PP-11" });
  assert.match(prompts[0]!, /createJiraIssue/);
  await assert.rejects(c.createIssue({ ...story, project: "XX" }), /não é permitido/);
  await assert.rejects(new McpJiraClient(runner, ex, { model: "m" }).createIssue(story), /não é permitido/);
  assert.equal(prompts.length, 1);
});

test("McpJiraClient.createIssue: chave de outro projeto na resposta é rejeitada; sem chamar a ferramenta também falha", async () => {
  const ex1 = new Map<string, Expectation>();
  const a = fake(ex1, '{"key":"XX-1"}', T("createJiraIssue"), okInput(story));
  await assert.rejects(new McpJiraClient(a.runner, ex1, { model: "m", allowedProjects: ["PP"] }).createIssue(story), /chave do card/);
  const ex2 = new Map<string, Expectation>();
  const b = fake(ex2, '{"key":"PP-5"}', T("createJiraIssue"), { ...okInput(story), summary: "Adulterado" }); // guard nega: não conta como chamada
  await assert.rejects(new McpJiraClient(b.runner, ex2, { model: "m", allowedProjects: ["PP"] }).createIssue(story), /não chamou a ferramenta/);
});

test("McpJiraClient.searchIssues e getIssueTypes normalizam a resposta", async () => {
  const jql = 'project = "PP" AND labels = "qubit-p-ab"';
  const ex = new Map<string, Expectation>();
  const s = fake(ex, '{"issues":[{"key":"PP-1","summary":"A","labels":["x",3],"parent":"PP-0","issueType":"Story"},{"key":"lixo"}]}', T("searchJiraIssuesUsingJql"), { jql, fields: ["summary"] });
  assert.deepEqual(await new McpJiraClient(s.runner, ex, { model: "m" }).searchIssues(jql), [{ key: "PP-1", summary: "A", labels: ["x"], parent: "PP-0", issueType: "Story" }]);
  const ex2 = new Map<string, Expectation>();
  const t = fake(ex2, '{"issueTypes":[{"id":1,"name":"Story","subtask":false},{"id":"2","name":"Sub-task","subtask":true},{"x":1}]}', T("getJiraProjectIssueTypesMetadata"), { projectIdOrKey: "PP" });
  assert.deepEqual(await new McpJiraClient(t.runner, ex2, { model: "m" }).getIssueTypes("PP"), [{ id: "1", name: "Story", subtask: false }, { id: "2", name: "Sub-task", subtask: true }]);
  await assert.rejects(new McpJiraClient(t.runner, ex2, { model: "m" }).getIssueTypes('PP" x'), /projeto inválido/);
});
