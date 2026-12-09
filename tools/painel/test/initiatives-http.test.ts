import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { CannedDrafter } from "../src/agilista/drafter.js";
import { Initiatives, type GroupDetail } from "../src/agilista/initiatives.js";
import { FakeJiraClient } from "../src/agilista/jira-client.js";
import { parseConfig } from "../src/config.js";
import { createPainelServer } from "../src/server.js";
import { Painel } from "../src/service.js";
import { FakeRunner, tmpRepo, until } from "./helpers.js";

const client = new FakeJiraClient({ statuses: ["Backlog"] });
const ini = new Initiatives({ client, drafter: new CannedDrafter("devIos"), agents: [{ id: "devIos", label: "Dev iOS" }], target: { project: "DEMO", storyType: "Story", subtaskType: "Sub-task" } });
const runner = new FakeRunner();
const painel = new Painel({ repo: tmpRepo(), model: "m", runner, pollMs: 20, initiatives: ini });
const json = { "content-type": "application/json" };
let base = "";
let server: Server;

before(async () => {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  server = createPainelServer(painel, { port });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: json, body: JSON.stringify(body) });
const getGroup = async (id: string) => (await (await fetch(`${base}/api/groups/${id}`)).json()) as GroupDetail;

test("caminho inteiro pelo HTTP: proposta, edição, Criar, cards e tarefa na fila", async () => {
  const state0 = (await (await fetch(`${base}/api/state`)).json()) as { agilista: { creation: boolean } };
  assert.equal(state0.agilista.creation, true);
  const r = await post("/api/groups", { description: "Notificações push para lembretes" });
  assert.equal(r.status, 201);
  const { id } = (await r.json()) as { id: string };
  await until(() => ini.detail(id)!.proposals.length === 1);
  const p = (await getGroup(id)).proposals[0]!;
  assert.equal(p.status, "draft");
  assert.equal(client.created.length, 0); // proposta não cria nada

  const edited = structuredClone(p.content);
  edited.story.title = "Push (editado)";
  const e = await post(`/api/groups/${id}/proposals/${p.id}/edit`, { content: edited });
  assert.equal(e.status, 200);
  assert.equal(((await e.json()) as { preview: Array<{ summary: string }> }).preview[0]!.summary, "Push (editado)");
  assert.equal((await post(`/api/groups/${id}/proposals/${p.id}/edit`, { content: { story: {} } })).status, 400);

  assert.equal((await post(`/api/groups/${id}/proposals/${p.id}/approve`, { content: edited })).status, 200);
  await until(() => ini.detail(id)!.proposals[0]!.status === "created");
  assert.equal(client.created[0]!.summary, "Push (editado)");
  const done = (await getGroup(id)).proposals[0]!;
  const q = await post(`/api/groups/${id}/proposals/${p.id}/queue`, { slot: "s1" });
  assert.equal(q.status, 200);
  const { taskId } = (await q.json()) as { taskId: string };
  assert.ok(painel.detail(taskId));
  await until(() => runner.started.length === 1);
  assert.match(runner.started[0]!.prompt, new RegExp(`^/qubit ${done.created.subtasks.s1} `));
  assert.equal((await post(`/api/groups/${id}/proposals/${p.id}/queue`, { slot: "s1" })).status, 400);
  runner.finish("r1");
});

test("rotas validam ids e exigem JSON; criação não configurada devolve 400", async () => {
  assert.equal((await post("/api/groups/xx/proposals/yy/approve", {})).status, 404);
  assert.equal((await fetch(`${base}/api/groups/${"0".repeat(8)}-0000-0000-0000-000000000000`)).status, 404);
  assert.equal((await post("/api/groups", { description: "  " })).status, 400);
  const bare = new Painel({ repo: tmpRepo(), model: "m", runner: new FakeRunner() });
  assert.throws(() => bare.initiatives, /não está configurada/);
});

test("config: creation por board, tipos vindos do config, erro claro quando falta", () => {
  const base = { agents: { devIos: { repo: tmpRepo() }, agilista: { boards: { "*": { andamento: "a", review: "b", concluido: "c" } } } } };
  const withCreation = (creation: unknown) => parseConfig({ agents: { ...base.agents, agilista: { ...base.agents.agilista, creation } } });
  assert.equal(parseConfig(base).agilista!.creation, undefined);
  const c = withCreation({ project: "PP", boards: { PP: { storyType: "História", subtaskType: "Subtarefa" } } }).agilista!.creation!;
  assert.deepEqual([c.project, c.storyType, c.subtaskType, c.draftModel], ["PP", "História", "Subtarefa", "claude-haiku-5-5"]);
  assert.equal(withCreation({ project: "PP", draftModel: "x", boards: { "*": { storyType: "Story", subtaskType: "Sub-task" } } }).agilista!.creation!.draftModel, "x");
  assert.throws(() => withCreation({ project: "pp", boards: {} }), /chave do projeto/);
  assert.throws(() => withCreation({ project: "PP", boards: { OUTRO: { storyType: "S", subtaskType: "T" } } }), /precisa de "PP" ou "\*"/);
  assert.throws(() => withCreation({ project: "PP", boards: { PP: { storyType: "Story" } } }), /subtaskType/);
});
