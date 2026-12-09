import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inspectAgent } from "../src/agents.js";
import type { MissionDetail } from "../src/coordinator/coordinator.js";
import { CannedPlanner } from "../src/coordinator/planner.js";
import { createPainelServer } from "../src/server.js";
import { Team } from "../src/team.js";
import { factoryRepo, FakeRunner, makeTeam, until } from "./helpers.js";

test("estado antigo (`tasks` das fases 1 a 3) é lido como as tarefas do agente devIos; salva no formato novo", async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), "painel-state-")), "painel.json");
  const task = { id: "11111111-1111-4111-8111-111111111111", title: "antiga", createdAt: "2026-01-01T00:00:00Z", runs: [{ id: "r", kind: "job", prompt: "/qubit antiga", status: "done", queuedAt: "x" }], messages: [], events: [] };
  writeFileSync(stateFile, JSON.stringify({ tasks: [task] }));
  const repo = factoryRepo("ios");
  const team = Team.create({ agents: [inspectAgent({ id: "devIos", name: "Dev iOS", repo, model: "m", pluginDirs: [], extraTools: [] })], runnerFor: () => new FakeRunner(), stateFile, evaluateMs: 1e9 });
  assert.equal(team.list("devIos").done[0]!.title, "antiga");
  team.flush();
  const saved = JSON.parse(readFileSync(stateFile, "utf8")) as { agents: Record<string, Array<{ title: string }>> };
  assert.equal(saved.agents.devIos![0]!.title, "antiga");
});

test("estado novo: tarefas de cada agente e iniciativas do coordenador sobrevivem ao reinício", async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), "painel-state-")), "painel.json");
  const a = factoryRepo(), b = factoryRepo();
  const mk = () => Team.create({
    agents: [inspectAgent({ id: "a", name: "A", repo: a, model: "m", pluginDirs: [], extraTools: [] }), inspectAgent({ id: "b", name: "B", repo: b, model: "m", pluginDirs: [], extraTools: [] })],
    runnerFor: () => new FakeRunner(), planner: new CannedPlanner(), stateFile, evaluateMs: 1e9,
  });
  const t1 = mk();
  t1.createTask("b", "tarefa do b");
  const m = t1.createMission("Iniciativa X");
  await t1.coordinator!.idle();
  t1.flush();
  const t2 = mk();
  assert.equal(t2.list("b").running.length + t2.list("b").done.length + t2.list("b").queued.length, 1);
  assert.equal(t2.coordinator!.detail(m.id)!.plans.length, 1);
  assert.equal(t2.coordinator!.detail(m.id)!.plans[0]!.status, "draft");
  assert.equal(t2.list("a").done.length, 0);
});

// ---------- HTTP ----------

const h = makeTeam([{ id: "backend" }, { id: "ios", group: "emulador" }, { id: "quebrado", repo: "/nao/existe" }], { planner: new CannedPlanner(), evaluateMs: 1e9 });
const json = { "content-type": "application/json" };
let base = "";
let server: Server;
before(async () => {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  server = createPainelServer(h.team, { port });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: json, body: JSON.stringify(body) });

test("HTTP: estado lista os agentes (inclusive o desabilitado, com o motivo) e a tarefa vai para o agente escolhido", async () => {
  const s = (await (await fetch(`${base}/api/state?agent=ios`)).json()) as { agents: Array<{ id: string; status: string; reason?: string }>; agent: { id: string } };
  assert.deepEqual(s.agents.map((a) => [a.id, a.status]), [["backend", "idle"], ["ios", "idle"], ["quebrado", "disabled"]]);
  assert.match(s.agents[2]!.reason!, /não existe/);
  assert.equal(s.agent.id, "ios");
  const r = await post("/api/tasks", { agentId: "ios", description: "tela" });
  assert.equal(r.status, 201);
  assert.equal(h.started("ios"), 1);
  const bad = await post("/api/tasks", { agentId: "quebrado", description: "tela" });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /desabilitado/);
});

test("HTTP: iniciativa do coordenador — plano, aprovação, fila dos donos e quadro do time", async () => {
  const r = await post("/api/missions", { description: "Login com biometria" });
  assert.equal(r.status, 201);
  const { id } = (await r.json()) as { id: string };
  await until(() => h.team.coordinator!.detail(id)!.plans.length === 1);
  const d = (await (await fetch(`${base}/api/missions/${id}`)).json()) as MissionDetail;
  const plan = d.plans[0]!;
  assert.deepEqual(plan.tasks.map((x) => [x.agent, x.dependsOn]), [["backend", []], ["ios", []]]);
  const before = h.started("backend");
  const clean = (x: (typeof plan.tasks)[number], dependsOn = x.dependsOn) => ({ id: x.id, agent: x.agent, title: x.title, description: x.description, dependsOn });
  const ed = await post(`/api/missions/${id}/plans/${plan.id}/edit`, { content: { tasks: [clean(plan.tasks[0]!), clean(plan.tasks[1]!, ["t1"])] } });
  assert.equal(ed.status, 200);
  assert.equal(h.started("backend"), before); // editar não enfileira
  const bad = await post(`/api/missions/${id}/plans/${plan.id}/edit`, { content: { tasks: [clean(plan.tasks[0]!, ["t2"]), clean(plan.tasks[1]!, ["t1"])] } });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /ciclo/);
  assert.equal((await post(`/api/missions/${id}/plans/${plan.id}/approve`, {})).status, 200);
  assert.equal(h.started("backend"), before + 1);
  const board = (await (await fetch(`${base}/api/board`)).json()) as { columns: Array<{ key: string; cards: Array<{ agentId: string }> }> };
  assert.deepEqual(board.columns.find((c) => c.key === "waiting-deps")!.cards.map((c) => c.agentId), ["ios"]);
  assert.ok(board.columns.find((c) => c.key === "running")!.cards.some((c) => c.agentId === "backend"));
  assert.equal((await post(`/api/missions/${id}/plans/${plan.id}/tasks/t2/cancel`, {})).status, 200);
  assert.equal((await post(`/api/missions/${id}/plans/${plan.id}/tasks/t1/cancel`, {})).status, 400); // já está na fila do agente
});
