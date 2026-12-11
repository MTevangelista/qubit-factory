import assert from "node:assert/strict";
import { test } from "node:test";
import { ExclusiveGroups } from "../src/exclusive.js";
import { makeTeam, sleep, until } from "./helpers.js";

test("ExclusiveGroups: um por vez no grupo; a vaga passa para o próximo na ordem do pedido", () => {
  const g = new ExclusiveGroups();
  const got: string[] = [];
  assert.equal(g.acquire("sim", "a", () => got.push("a")), true);
  assert.equal(g.acquire("sim", "b", () => got.push("b")), false);
  assert.equal(g.acquire("sim", "c", () => got.push("c")), false);
  assert.deepEqual(got, ["a"]);
  assert.equal(g.holder("sim"), "a");
  assert.deepEqual(g.waiting("sim"), ["b", "c"]);
  g.release("sim", "a");
  assert.deepEqual(got, ["a", "b"]);
  g.release("sim", "b");
  assert.deepEqual(got, ["a", "b", "c"]);
  g.release("sim", "c");
  assert.equal(g.holder("sim"), null);
});

test("ExclusiveGroups: grupos diferentes não se afetam; desistir do pedido não perde a vaga de ninguém", () => {
  const g = new ExclusiveGroups();
  assert.equal(g.acquire("x", "a", () => {}), true);
  assert.equal(g.acquire("y", "b", () => {}), true);
  const got: string[] = [];
  g.acquire("x", "c", () => got.push("c"));
  g.acquire("x", "d", () => got.push("d"));
  g.release("x", "c"); // c desistiu enquanto esperava
  g.release("x", "a");
  assert.deepEqual(got, ["d"]);
  assert.throws(() => g.acquire("x", "d", () => {}), /já tem pedido/);
});

test("agentes sem grupo rodam em paralelo (um job por vez dentro de cada um)", async () => {
  const { team, started } = makeTeam([{ id: "backend" }, { id: "android" }, { id: "ios" }]);
  team.createTask("backend", "api de login");
  team.createTask("android", "tela de login");
  team.createTask("ios", "tela de login");
  team.createTask("ios", "segunda do ios");
  assert.deepEqual([started("backend"), started("android"), started("ios")], [1, 1, 1]);
  const ios = team.agents().find((a) => a.id === "ios")!;
  assert.equal(ios.status, "running");
  assert.equal(ios.queued, 1); // segunda do iOS espera na fila do próprio agente
});

test("grupo exclusivo: o segundo agente espera o primeiro e começa quando ele termina", async () => {
  const { team, runners, started } = makeTeam([{ id: "backend" }, { id: "android", group: "emulador" }, { id: "ios", group: "emulador" }]);
  const a = team.createTask("android", "tela android");
  const i = team.createTask("ios", "tela ios");
  team.createTask("backend", "api"); // fora do grupo: roda junto
  assert.equal(started("android"), 1);
  assert.equal(started("ios"), 0);
  assert.equal(started("backend"), 1);
  const st = team.agents().find((x) => x.id === "ios")!;
  assert.equal(st.status, "waiting-group");
  assert.match(st.reason!, /emulador.*android/);
  assert.equal(team.list("ios").queued[0]!.waitingGroup, true);
  assert.equal(team.detail(i.id)!.activity, "queued");
  runners.get("android")!.finish("r1");
  await until(() => started("ios") === 1);
  assert.equal(team.detail(a.id)!.activity, "idle");
  assert.equal(team.agents().find((x) => x.id === "ios")!.status, "running");
});

test("justiça: quem termina e tem mais trabalho volta para o fim da fila do grupo (sem starvation)", async () => {
  const { team, runners, started } = makeTeam([{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "c", group: "g" }]);
  team.createTask("a", "a1");
  team.createTask("a", "a2"); // fila própria de a
  team.createTask("b", "b1");
  team.createTask("c", "c1");
  assert.deepEqual([started("a"), started("b"), started("c")], [1, 0, 0]);
  runners.get("a")!.finish("r1");
  await until(() => started("b") === 1);
  assert.equal(started("a"), 1, "a2 não fura a fila: b pediu antes");
  runners.get("b")!.finish("r1");
  await until(() => started("c") === 1);
  assert.equal(started("a"), 1);
  runners.get("c")!.finish("r1");
  await until(() => started("a") === 2);
  runners.get("a")!.finish("r2");
  await until(() => team.agents().every((x) => x.status === "idle"));
});

test("falhar ou parar num agente não afeta os outros", async () => {
  const { team, runners, started } = makeTeam([{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "c" }]);
  const ta = team.createTask("a", "a1");
  const tb = team.createTask("b", "b1");
  const tc = team.createTask("c", "c1");
  runners.get("a")!.finish("r1", false); // a falha: a vaga do grupo vai para b
  await until(() => started("b") === 1);
  assert.equal(team.detail(ta.id)!.task.runs[0]!.status, "failed");
  assert.equal(team.detail(tc.id)!.activity, "running", "c segue rodando");
  team.stop(tb.id); // parar b não toca em c
  await until(() => team.detail(tb.id)!.activity === "idle");
  assert.equal(team.detail(tc.id)!.activity, "running");
  assert.deepEqual(runners.get("c")!.stopped, []);
});

test("parar quem espera o grupo tira da fila e não segura a vaga de ninguém", async () => {
  const { team, runners, started } = makeTeam([{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "c", group: "g" }]);
  team.createTask("a", "a1");
  const tb = team.createTask("b", "b1");
  team.createTask("c", "c1");
  team.stop(tb.id); // b estava esperando o grupo
  assert.equal(team.detail(tb.id)!.task.runs[0]!.status, "stopped");
  assert.equal(team.agents().find((x) => x.id === "b")!.status, "idle");
  runners.get("a")!.finish("r1");
  await until(() => started("c") === 1);
  assert.equal(started("b"), 0);
  await sleep(30);
  assert.equal(started("b"), 0);
});
