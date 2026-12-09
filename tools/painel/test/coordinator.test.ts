import assert from "node:assert/strict";
import { test } from "node:test";
import { Agilista, Ledger } from "../src/agilista/agilista.js";
import { CannedDrafter } from "../src/agilista/drafter.js";
import { Initiatives } from "../src/agilista/initiatives.js";
import { FakeJiraClient } from "../src/agilista/jira-client.js";
import { FakeMergeChecker } from "../src/agilista/merge.js";
import type { Parsed } from "../src/agilista/proposal.js";
import type { PlanContent } from "../src/coordinator/plan.js";
import { finishPlan, type PlanRequest, type Planner } from "../src/coordinator/planner.js";
import { appendEvent, makeTeam, sleep, until, writeJob, type TeamAgent } from "./helpers.js";

const t = (id: string, agent: string, dependsOn: string[] = [], jiraKey?: string) => ({ id, agent, title: `Tarefa ${id}`, description: `Fazer ${id}`, dependsOn, ...(jiraKey ? { jiraKey } : {}) });

/** Redator de mentira: devolve o que o teste mandar (passando pela mesma validação do real) e guarda os pedidos. */
class ScriptedPlanner implements Planner {
  readonly requests: PlanRequest[] = [];
  constructor(public next: unknown) {}
  async plan(req: PlanRequest): Promise<Parsed<PlanContent>> {
    this.requests.push(req);
    return finishPlan(this.next, req);
  }
}

const AGENTS: TeamAgent[] = [{ id: "backend" }, { id: "android", group: "emulador" }, { id: "ios", group: "emulador" }];
const PLAN = { tasks: [t("t1", "backend"), t("t2", "android"), t("t3", "ios", ["t1"])] };

async function setup(plan: unknown = PLAN, agents = AGENTS, extra: Parameters<typeof makeTeam>[1] = {}) {
  const planner = new ScriptedPlanner(plan);
  const h = makeTeam(agents, { planner, ...extra });
  const co = h.team.coordinator!;
  const mission = h.team.createMission("Login com biometria");
  await co.idle();
  const detail = () => co.detail(mission.id)!;
  const plan0 = () => detail().plans[detail().plans.length - 1]!;
  const state = (id: string) => plan0().tasks.find((x) => x.id === id)!;
  return { ...h, planner, co, mission, detail, plan: plan0, state, score: () => plan0().score };
}

/** Faz o job do agente existir no repositório dele (a fábrica faria isso) e espera o painel descobri-lo. */
async function jobIs(h: Awaited<ReturnType<typeof setup>>, agent: string, taskId: string, id: string, status: string, extra: Record<string, unknown> = {}) {
  writeJob(h.repo(agent), id, { status, ...extra });
  await until(() => !!h.team.detail(taskId)!.task.jobId);
}
const panelTask = (h: Awaited<ReturnType<typeof setup>>, id: string) => h.state(id).panelTaskId!;

test("nada entra em fila sem aprovação: rascunho, edição, outra versão e descarte não enfileiram nada", async () => {
  const h = await setup();
  assert.equal(h.plan().status, "draft");
  assert.deepEqual(h.specs.map((s) => h.started(s.id)), [0, 0, 0]);
  assert.equal(h.team.board().columns.flatMap((c) => c.cards).length, 0);
  h.co.edit(h.mission.id, h.plan().id, { tasks: [{ ...PLAN.tasks[0], title: "API nova" }, PLAN.tasks[1], PLAN.tasks[2]] });
  assert.equal(h.plan().tasks[0]!.title, "API nova");
  h.co.requestAnother(h.mission.id, h.plan().id, "sem o android");
  await h.co.idle();
  assert.equal(h.detail().plans.length, 2);
  assert.equal(h.detail().plans[0]!.status, "superseded");
  h.co.discard(h.mission.id, h.plan().id);
  assert.equal(h.plan().status, "discarded");
  assert.throws(() => h.co.approve(h.mission.id, h.plan().id), /não está mais aberto/);
  await sleep(40);
  assert.deepEqual(h.specs.map((s) => h.started(s.id)), [0, 0, 0]);
  assert.equal(h.team.agents().every((a) => a.queued === 0 && a.running === 0), true);
});

test("aprovado: as tarefas sem dependência entram na fila dos donos; a com dependência espera", async () => {
  const h = await setup();
  h.co.approve(h.mission.id, h.plan().id);
  assert.equal(h.started("backend"), 1);
  assert.equal(h.started("android"), 1);
  assert.equal(h.started("ios"), 0);
  assert.match(h.runners.get("backend")!.started[0]!.prompt, /^\/qubit Tarefa t1\. Fazer t1$/);
  assert.equal(h.state("t3").state, "waiting-deps");
  assert.match(h.state("t3").reason, /esperando o MR de t1/);
  assert.equal(h.state("t1").state, "running");
  assert.throws(() => h.co.approve(h.mission.id, h.plan().id), /não está mais aberto/);
});

test("dependsOn libera quando a dependência chega a mr-open (e só então)", async () => {
  const h = await setup();
  h.co.approve(h.mission.id, h.plan().id);
  const b = panelTask(h, "t1");
  await jobIs(h, "backend", b, "001-api", "building");
  h.runners.get("backend")!.finish("r1"); // a execução termina...
  await until(() => h.state("t1").state !== "running");
  writeJob(h.repo("backend"), "001-api", { status: "approving" }); // ...com o job esperando a aprovação da pessoa
  h.team.approve(b); // Aprovar no painel do backend
  assert.equal(h.state("t3").state, "waiting-deps", "approving não basta");
  await sleep(40);
  assert.equal(h.started("ios"), 0);
  writeJob(h.repo("backend"), "001-api", { status: "mr-open", mr: "https://git.example/mr/1" });
  h.runners.get("backend")!.finish("r2");
  await until(() => h.state("t1").state === "mr-open");
  // t3 entrou na fila do iOS, mas o grupo "emulador" está com o android: espera
  await until(() => !!h.state("t3").panelTaskId);
  assert.equal(h.state("t3").state, "waiting-group");
  assert.equal(h.state("t1").mr, "https://git.example/mr/1");
  h.runners.get("android")!.finish("r1");
  await until(() => h.started("ios") === 1);
  assert.equal(h.state("t3").state, "running");
});

test("dependência que falha bloqueia as dependentes, com o motivo; a pessoa decide liberar", async () => {
  const h = await setup();
  h.co.approve(h.mission.id, h.plan().id);
  const b = panelTask(h, "t1");
  await jobIs(h, "backend", b, "001-api", "building");
  h.runners.get("backend")!.finish("r1", false);
  writeJob(h.repo("backend"), "001-api", { status: "failed" });
  await until(() => h.state("t3").state === "blocked");
  assert.match(h.state("t3").reason, /t1 .*Decida: liberar mesmo assim ou cancelar/);
  assert.equal(h.state("t1").state, "failed");
  assert.equal(h.team.agents().find((a) => a.id === "ios")!.status, "blocked");
  assert.equal(h.started("ios"), 0);
  assert.equal(h.team.board().columns.find((c) => c.key === "blocked")!.cards[0]!.agentId, "ios");
  assert.equal(h.score().mrOpen, 0);
  h.co.release(h.mission.id, h.plan().id, "t3");
  await until(() => !!h.state("t3").panelTaskId); // liberada por decisão da pessoa
  assert.notEqual(h.state("t3").state, "blocked");
});

test("dependência escalada (needs-human) também bloqueia; cancelar uma tarefa bloqueia as dependentes dela", async () => {
  const h = await setup({ tasks: [t("t1", "backend"), t("t2", "android", ["t1"]), t("t3", "ios", ["t2"])] });
  h.co.approve(h.mission.id, h.plan().id);
  const b = panelTask(h, "t1");
  await jobIs(h, "backend", b, "001-api", "needs-human");
  h.runners.get("backend")!.finish("r1");
  await until(() => h.state("t2").state === "blocked");
  assert.match(h.state("t2").reason, /escalado para uma pessoa/);
  assert.equal(h.state("t3").state, "blocked"); // bloqueio em cascata
  assert.match(h.state("t3").reason, /t2 está bloqueada/);
  h.co.cancel(h.mission.id, h.plan().id, "t2");
  assert.equal(h.state("t2").state, "cancelled");
  assert.match(h.state("t3").reason, /t2 foi cancelada/);
  assert.equal(h.started("android") + h.started("ios"), 0);
  assert.equal(h.score().total, 2); // cancelada não conta no placar
});

test("a dependência se recupera (rework até abrir o MR): as dependentes saem do bloqueio sozinhas", async () => {
  const h = await setup({ tasks: [t("t1", "backend"), t("t2", "android", ["t1"])] });
  h.co.approve(h.mission.id, h.plan().id);
  const b = panelTask(h, "t1");
  await jobIs(h, "backend", b, "001-api", "needs-human");
  h.runners.get("backend")!.finish("r1");
  await until(() => h.state("t2").state === "blocked");
  h.team.rework(b, "corrige o teste");
  writeJob(h.repo("backend"), "001-api", { status: "mr-open", mr: "https://git.example/mr/2" });
  h.runners.get("backend")!.finish("r2");
  await until(() => h.started("android") === 1);
  assert.notEqual(h.state("t2").state, "blocked");
});

test("plano inválido do redator é recusado com erro visível e nada é criado", async () => {
  for (const [bad, re] of [
    [{ tasks: [t("t1", "windows")] }, /agente inexistente.*windows/],
    [{ tasks: [t("t1", "backend", ["t2"]), t("t2", "ios", ["t1"])] }, /ciclo de dependência/],
    [{ tasks: [{ id: "t1", title: "x", description: "y" }] }, /sem dono/],
  ] as const) {
    const h = await setup(bad);
    assert.equal(h.detail().plans.length, 0);
    const w = h.detail().messages.find((m) => m.kind === "warning")!;
    assert.match(w.text, /Plano recusado/);
    assert.match(w.text, re);
    assert.equal(h.specs.some((s) => h.started(s.id)), false);
  }
});

test("agente desabilitado depois da redação: aprovar é recusado antes de enfileirar qualquer coisa", async () => {
  const h = await setup({ tasks: [t("t1", "backend"), t("t2", "quebrado")] }, [{ id: "backend" }, { id: "quebrado", repo: "/nao/existe" }, { id: "x" }]);
  assert.equal(h.detail().plans.length, 0); // o redator só conhece os agentes habilitados
  assert.match(h.detail().messages.find((m) => m.kind === "warning")!.text, /agente inexistente ou desabilitado: quebrado/);
  assert.deepEqual(h.planner.requests[0]!.agents.map((a) => a.id), ["backend", "x"]);
});

// ---------- placar ----------

test("placar: '2 de 3 MRs abertos' acompanha os jobs dos agentes", async () => {
  const h = await setup({ tasks: [t("t1", "backend"), t("t2", "android"), t("t3", "ios")] }, [{ id: "backend" }, { id: "android" }, { id: "ios" }]);
  assert.deepEqual(h.plan().score, { total: 0, mrOpen: 0, running: 0, blocked: 0, failed: 0 }); // rascunho: sem placar
  h.co.approve(h.mission.id, h.plan().id);
  assert.deepEqual(h.score(), { total: 3, mrOpen: 0, running: 3, blocked: 0, failed: 0 });
  for (const [agent, id] of [["backend", "t1"], ["android", "t2"]] as const) {
    await jobIs(h, agent, panelTask(h, id), `001-${agent}`, "mr-open", { mr: `https://git.example/${agent}` });
    h.runners.get(agent)!.finish("r1");
  }
  await until(() => h.score().mrOpen === 2);
  assert.deepEqual(h.score(), { total: 3, mrOpen: 2, running: 1, blocked: 0, failed: 0 });
  assert.deepEqual(h.co.list()[0]!.score, h.score());
});

// ---------- fase 3 como base ----------

test("Sub-Tasks da fase 3 com dono são a base: o coordenador não inventa outra divisão, e a oferta da fase 3 não duplica", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const ini = new Initiatives({
    client, drafter: new CannedDrafter(["backend", "ios"]), agents: AGENTS.map((a) => ({ id: a.id, label: a.id })),
    target: { project: "PP", storyType: "Story", subtaskType: "Sub-task" },
  });
  const planner = new ScriptedPlanner({ tasks: [t("t1", "backend"), t("t2", "ios", ["t1"])] });
  const h = makeTeam(AGENTS, { planner, initiatives: ini });
  const g = ini.create("Login com biometria");
  await ini.idle();
  const p = ini.detail(g.id)!.proposals[0]!;
  assert.throws(() => h.team.createMission("x", { groupId: g.id, proposalId: p.id }), /ainda não foram todos criados/);
  ini.approve(g.id, p.id);
  await ini.idle();
  const keys = ini.detail(g.id)!.proposals[0]!.created.subtasks;
  const mission = h.team.createMission("Distribuir o login", { groupId: g.id, proposalId: p.id });
  await h.team.coordinator!.idle();
  const req = planner.requests[0]!;
  assert.deepEqual(req.base!.map((b) => [b.id, b.agent, b.jiraKey]), [["t1", "backend", keys.s1], ["t2", "ios", keys.s2]]);
  const plan = h.team.coordinator!.detail(mission.id)!.plans[0]!;
  assert.deepEqual(plan.tasks.map((x) => [x.id, x.agent, x.jiraKey, x.dependsOn]), [["t1", "backend", keys.s1, []], ["t2", "ios", keys.s2, ["t1"]]]);
  h.team.coordinator!.approve(mission.id, plan.id);
  assert.match(h.runners.get("backend")!.started[0]!.prompt, new RegExp(`^/qubit ${keys.s1} `)); // a chave vai no /qubit
  assert.throws(() => ini.queueSubtask(g.id, p.id, "s1"), /já foi para a fila/); // sem duplicar
  assert.equal(h.started("ios"), 0);
});

test("oferta da fase 3: cada Sub-Task vai para a fila do agente dono", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const ini = new Initiatives({
    client, drafter: new CannedDrafter(["backend", "ios"]), agents: AGENTS.map((a) => ({ id: a.id, label: a.id })),
    target: { project: "PP", storyType: "Story", subtaskType: "Sub-task" },
  });
  const h = makeTeam(AGENTS, { planner: new ScriptedPlanner(PLAN), initiatives: ini });
  const g = ini.create("Login");
  await ini.idle();
  const p = ini.detail(g.id)!.proposals[0]!;
  ini.approve(g.id, p.id);
  await ini.idle();
  const k = ini.detail(g.id)!.proposals[0]!.created.subtasks;
  ini.queueSubtask(g.id, p.id, "s1");
  ini.queueSubtask(g.id, p.id, "s2");
  assert.equal(h.started("backend"), 1);
  assert.equal(h.started("ios"), 1);
  assert.match(h.runners.get("ios")!.started[0]!.prompt, new RegExp(`^/qubit ${k.s2} `));
  assert.equal(h.started("android"), 0);
  // depois disso a distribuição pelo coordenador é recusada (já foi para a fila)
  assert.throws(() => h.team.createMission("x", { groupId: g.id, proposalId: p.id }), /já foi para a fila/);
});

// ---------- agilista com mais de um agente ----------

test("agilista com vários agentes: job de qualquer agente move o card certo, e ids de job iguais não colidem", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog", "Em andamento", "Code Review", "Concluído"] });
  const agilista = new Agilista({
    client, boards: { "*": { andamento: "Em andamento", review: "Code Review", concluido: "Concluído" } }, mode: "fake", enabled: true,
    ledger: new Ledger(), mergeChecker: new FakeMergeChecker(Infinity), readJob: () => null, mrWaitMs: 0,
  });
  const h = makeTeam([{ id: "devIos" }, { id: "backend" }, { id: "android" }], { agilista, mergePollMs: 60_000 });
  const a = h.team.createTask("backend", "api");
  const b = h.team.createTask("android", "tela");
  const c = h.team.createTask("devIos", "tela ios");
  // o MESMO id de job em três repositórios, cada um com o seu card
  for (const [agent, key] of [["backend", "PP-1"], ["android", "PP-2"], ["devIos", "PP-3"]] as const) {
    writeJob(h.repo(agent), "001-igual", { status: "spec", jira: key });
    appendEvent(h.repo(agent), "001-igual", "spec", "started");
  }
  await until(() => ["PP-1", "PP-2", "PP-3"].every((k) => client.issues.get(k)?.status === "Em andamento"));
  const lines = (id: string) => h.team.detail(id)!.task.messages.filter((m) => m.from === "agilista").map((m) => m.text);
  assert.deepEqual(lines(a.id), ["PP-1: Backlog → Em andamento"]); // a linha vai para a conversa do agente certo
  assert.deepEqual(lines(b.id), ["PP-2: Backlog → Em andamento"]);
  assert.deepEqual(lines(c.id), ["PP-3: Backlog → Em andamento"]);
  // mr aberto só no Android: só o card dele vai para Code Review
  writeJob(h.repo("android"), "001-igual", { status: "mr-open", jira: "PP-2", mr: "https://git.example/mr/9" });
  appendEvent(h.repo("android"), "001-igual", "mr", "done");
  await until(() => client.issues.get("PP-2")!.status === "Code Review");
  assert.equal(client.issues.get("PP-1")!.status, "Em andamento");
  assert.equal(client.issues.get("PP-3")!.status, "Em andamento");
  // o registro do agilista guarda as chaves com o prefixo do agente (devIos mantém a chave antiga, sem prefixo)
  const keys = Object.keys(agilista.snapshot());
  assert.deepEqual(keys.sort(), ["001-igual", "android:001-igual", "backend:001-igual"]);
});

test("com base, um redator que inventa outra divisão ou troca o dono é recusado", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const ini = new Initiatives({
    client, drafter: new CannedDrafter(["backend", "ios"]), agents: AGENTS.map((a) => ({ id: a.id, label: a.id })),
    target: { project: "PP", storyType: "Story", subtaskType: "Sub-task" },
  });
  const planner = new ScriptedPlanner({ tasks: [t("t1", "backend"), t("t2", "ios"), t("t3", "android")] });
  const h = makeTeam(AGENTS, { planner, initiatives: ini });
  const g = ini.create("Login");
  await ini.idle();
  const p = ini.detail(g.id)!.proposals[0]!;
  ini.approve(g.id, p.id);
  await ini.idle();
  for (const bad of [planner.next, { tasks: [t("t1", "android"), t("t2", "ios")] }]) {
    planner.next = bad;
    const m = h.team.createMission("Distribuir", { groupId: g.id, proposalId: p.id });
    await h.team.coordinator!.idle();
    const d = h.team.coordinator!.detail(m.id)!;
    assert.equal(d.plans.length, 0);
    assert.match(d.messages.find((x) => x.kind === "warning")!.text, /Plano recusado.*(exatamente as tarefas|dono)/);
  }
});
