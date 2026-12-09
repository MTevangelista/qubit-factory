import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Painel, UserError } from "../src/service.js";
import { appendEvent, FakeRunner, tmpRepo, until, writeJob } from "./helpers.js";

const make = (stateFile?: string) => {
  const repo = tmpRepo();
  const runner = new FakeRunner();
  const painel = new Painel({ repo, model: "m", runner, pollMs: 20, ...(stateFile ? { stateFile } : {}) });
  return { repo, runner, painel };
};

test("tarefa nova roda `/qubit <descrição>` no repo configurado, com o modelo", () => {
  const { repo, runner, painel } = make();
  painel.createTask("--bug o login crasha");
  assert.equal(runner.started.length, 1);
  assert.equal(runner.started[0]!.prompt, "/qubit --bug o login crasha");
  assert.equal(runner.started[0]!.cwd, repo);
  assert.equal(runner.started[0]!.model, "m");
});

test("descrição vazia ou com comando reservado é recusada, sem iniciar nada", () => {
  const { runner, painel } = make();
  assert.throws(() => painel.createTask("   "), UserError);
  assert.throws(() => painel.createTask("approve 001-a"), UserError);
  assert.throws(() => painel.createTask("/qubit init"), UserError);
  assert.equal(runner.started.length, 0);
});

test("um job por vez: a segunda tarefa espera na fila e começa quando a primeira termina", async () => {
  const { runner, painel } = make();
  const a = painel.createTask("primeira");
  const b = painel.createTask("segunda");
  assert.equal(runner.started.length, 1);
  let l = painel.list();
  assert.deepEqual(l.running.map((t) => t.id), [a.id]);
  assert.deepEqual(l.queued.map((t) => [t.id, t.position]), [[b.id, 1]]);
  runner.finish("r1");
  await until(() => runner.started.length === 2);
  l = painel.list();
  assert.deepEqual(l.running.map((t) => t.id), [b.id]);
  assert.deepEqual(l.done.map((t) => [t.id, t.outcome]), [[a.id, "done"]]);
  runner.finish("r2", false);
  await until(() => painel.list().running.length === 0);
  assert.deepEqual(painel.list().done.map((t) => t.outcome).sort(), ["done", "failed"]);
});

test("a atividade do agente vira mensagens da conversa", async () => {
  const { runner, painel } = make();
  const t = painel.createTask("algo");
  runner.emit("r1", { type: "tool", tool: "Bash", summary: "npm test" });
  runner.emit("r1", { type: "text", text: "olá" });
  runner.finish("r1");
  await until(() => painel.detail(t.id)!.activity === "idle");
  const msgs = painel.detail(t.id)!.task.messages.map((m) => `${m.from}/${m.kind}:${m.text}`);
  assert.deepEqual(msgs, ["pessoa/text:algo", "agente/tool:npm test", "agente/text:olá", "agente/result:pronto"]);
});

test("descobre o job novo, lê o events.jsonl e cai no job.json se não houver log", async () => {
  const { repo, runner, painel } = make();
  writeJob(repo, "001-antigo", { status: "merged" }); // já existia: não é o job desta tarefa
  const t = painel.createTask("algo");
  writeJob(repo, "002-novo", { status: "building", title: "x" });
  await until(() => painel.detail(t.id)!.task.jobId === "002-novo");
  assert.equal(painel.detail(t.id)!.timeline.source, "job");
  appendEvent(repo, "002-novo", "build", "started", "rodada 1");
  await until(() => painel.detail(t.id)!.timeline.source === "events");
  appendEvent(repo, "002-novo", "build", "passed");
  await until(() => painel.detail(t.id)!.timeline.items.length === 2);
  runner.finish("r1");
});

test("botões: Parar durante a execução; Aprovar e Ajustar só com o job esperando", async () => {
  const { repo, runner, painel } = make();
  const t = painel.createTask("algo");
  writeJob(repo, "001-a", { status: "building" });
  await until(() => !!painel.detail(t.id)!.task.jobId);
  assert.deepEqual(painel.detail(t.id)!.actions, { approve: false, rework: false, stop: true });
  writeJob(repo, "001-a", { status: "approving" });
  assert.deepEqual(painel.detail(t.id)!.actions, { approve: false, rework: false, stop: true }); // ainda rodando
  runner.finish("r1");
  await until(() => painel.detail(t.id)!.activity === "idle");
  assert.deepEqual(painel.detail(t.id)!.actions, { approve: true, rework: true, stop: false });
  writeJob(repo, "001-a", { status: "needs-human" });
  assert.equal(painel.detail(t.id)!.actions.approve, true);
  writeJob(repo, "001-a", { status: "mr-open", mr: "https://git.example/mr/1" });
  assert.deepEqual(painel.detail(t.id)!.actions, { approve: false, rework: false, stop: false });
  assert.equal(painel.detail(t.id)!.mr, "https://git.example/mr/1");
});

test("link do MR só aparece para http(s)", async () => {
  const { repo, runner, painel } = make();
  const t = painel.createTask("algo");
  writeJob(repo, "001-a", { status: "mr-open", mr: "javascript:alert(1)" });
  await until(() => !!painel.detail(t.id)!.task.jobId);
  assert.equal(painel.detail(t.id)!.mr, "");
  runner.finish("r1");
});

test("Aprovar roda `/qubit approve <id>`; Pedir ajuste roda `/qubit rework <id> <nota>`", async () => {
  const { repo, runner, painel } = make();
  const t = painel.createTask("algo");
  writeJob(repo, "001-a", { status: "approving" });
  await until(() => !!painel.detail(t.id)!.task.jobId);
  runner.finish("r1");
  await until(() => painel.detail(t.id)!.activity === "idle");
  painel.rework(t.id, "troque a cor\ndo botão");
  assert.equal(runner.started[1]!.prompt, "/qubit rework 001-a troque a cor do botão");
  assert.throws(() => painel.approve(t.id), UserError); // já tem execução em andamento
  runner.finish("r2");
  await until(() => painel.detail(t.id)!.activity === "idle");
  painel.approve(t.id);
  assert.equal(runner.started[2]!.prompt, "/qubit approve 001-a");
  runner.finish("r3");
});

test("Aprovar e Ajustar são recusados quando o job não espera a pessoa; nota vazia é recusada", async () => {
  const { repo, runner, painel } = make();
  const t = painel.createTask("algo");
  assert.throws(() => painel.approve(t.id), UserError); // sem job ainda
  writeJob(repo, "001-a", { status: "building" });
  await until(() => !!painel.detail(t.id)!.task.jobId);
  runner.finish("r1");
  await until(() => painel.detail(t.id)!.activity === "idle");
  assert.throws(() => painel.approve(t.id), UserError);
  assert.throws(() => painel.rework(t.id, "x"), UserError);
  writeJob(repo, "001-a", { status: "approving" });
  assert.throws(() => painel.rework(t.id, "  "), UserError);
  assert.equal(runner.started.length, 1);
});

test("aprovar/ajustar também entram na fila: um job por vez vale para eles", async () => {
  const { repo, runner, painel } = make();
  const a = painel.createTask("primeira");
  writeJob(repo, "001-a", { status: "approving" });
  await until(() => !!painel.detail(a.id)!.task.jobId);
  runner.finish("r1");
  await until(() => painel.detail(a.id)!.activity === "idle");
  const b = painel.createTask("segunda"); // roda agora
  painel.approve(a.id); // espera a segunda
  assert.equal(runner.started.length, 2);
  assert.equal(painel.detail(a.id)!.activity, "queued");
  runner.finish("r2");
  await until(() => runner.started.length === 3);
  assert.equal(runner.started[2]!.prompt, "/qubit approve 001-a");
  void b;
  runner.finish("r3");
});

test("Parar: interrompe a execução em andamento; em tarefa na fila, só a tira da fila", async () => {
  const { runner, painel } = make();
  const a = painel.createTask("primeira");
  const b = painel.createTask("segunda");
  painel.stop(b.id);
  assert.equal(painel.detail(b.id)!.activity, "idle");
  assert.equal(painel.list().queued.length, 0);
  assert.equal(runner.started.length, 1);
  painel.stop(a.id);
  assert.deepEqual(runner.stopped, ["r1"]);
  await until(() => painel.detail(a.id)!.activity === "idle");
  assert.equal(painel.list().done.find((t) => t.id === a.id)?.outcome, "stopped");
  assert.equal(runner.started.length, 1); // a tarefa removida da fila nunca roda
});

test("estado persistido: reinício marca a execução interrompida e re-enfileira as pendentes", async () => {
  const repo = tmpRepo();
  const stateFile = join(repo, "state", "painel.json");
  const r1 = new FakeRunner();
  const p1 = new Painel({ repo, model: "m", runner: r1, stateFile });
  const a = p1.createTask("rodando");
  const b = p1.createTask("esperando");
  p1.flush();
  assert.ok(JSON.parse(readFileSync(stateFile, "utf8")).tasks.length === 2);
  const r2 = new FakeRunner();
  const p2 = new Painel({ repo, model: "m", runner: r2, stateFile });
  assert.equal(p2.detail(a.id)!.activity, "idle");
  assert.equal(p2.list().done.find((t) => t.id === a.id)?.outcome, "failed");
  assert.equal(r2.started[0]?.prompt, "/qubit esperando");
  assert.equal(p2.list().running[0]?.id, b.id);
});
