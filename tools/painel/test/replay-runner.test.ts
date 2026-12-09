import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEventLine } from "../../factory-core/src/events.js";
import { readJob } from "../../factory-core/src/jobs.js";
import { ReplayRunner, statusAfter } from "../src/replay-runner.js";
import { Painel } from "../src/service.js";
import { tmpRepo, until } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../fixtures/jobs/001-exemplo-login", import.meta.url));
const fast = { sourceDir: FIXTURE, speed: 1_000_000, minGapMs: 1, maxGapMs: 2 };
const ev = (phase: string, status: string) => ({ job: "x", phase, status, summary: "", ts: "" });

test("o fixture do replay segue o contrato do log", () => {
  const lines = readFileSync(join(FIXTURE, "events.jsonl"), "utf8").trim().split("\n");
  assert.ok(lines.every((l) => parseEventLine(l, "001-exemplo-login") !== null));
  assert.equal(new ReplayRunner(fast).jobId, "001-exemplo-login");
});

test("statusAfter acompanha o ciclo do job", () => {
  assert.equal(statusAfter(ev("spec", "started"), ""), "spec");
  assert.equal(statusAfter(ev("build", "passed"), ""), "building");
  assert.equal(statusAfter(ev("review", "passed"), ""), "reviewing");
  assert.equal(statusAfter(ev("approve", "waiting"), ""), "approving");
  assert.equal(statusAfter(ev("mr", "done"), "approving"), "mr-open");
  assert.equal(statusAfter(ev("gates", "error"), ""), "needs-human");
  assert.equal(statusAfter(ev("spec", "error"), ""), "failed");
});

test("replay ponta a ponta pelo painel: roda até esperar, aprova, abre o MR; segundo job ganha id novo", async () => {
  const repo = tmpRepo();
  const runner = new ReplayRunner(fast);
  const painel = new Painel({ repo, model: "m", runner, pollMs: 10 });
  const t = painel.createTask("tela de login");
  await until(() => painel.detail(t.id)!.activity === "idle");
  let d = painel.detail(t.id)!;
  assert.equal(d.task.jobId, "001-exemplo-login");
  assert.equal(d.job?.status, "approving");
  assert.deepEqual(d.actions, { approve: true, rework: true, stop: false });
  assert.equal(d.timeline.source, "events");
  assert.equal(d.timeline.items.at(-1)?.phase, "approve");
  assert.equal(readJob(repo, "001-exemplo-login")?.mr, "");

  painel.approve(t.id);
  await until(() => painel.detail(t.id)!.activity === "idle");
  d = painel.detail(t.id)!;
  assert.equal(d.job?.status, "mr-open");
  assert.match(d.mr, /^https:\/\//);
  assert.equal(d.timeline.items.at(-1)?.phase, "learn");
  assert.deepEqual(d.actions, { approve: false, rework: false, stop: false });

  const t2 = painel.createTask("outra");
  await until(() => painel.detail(t2.id)!.activity === "idle");
  assert.equal(painel.detail(t2.id)!.task.jobId, "002-exemplo-login");
});

test("replay: Pedir ajuste toca uma segunda rodada e volta a esperar aprovação", async () => {
  const repo = tmpRepo();
  const painel = new Painel({ repo, model: "m", runner: new ReplayRunner(fast), pollMs: 10 });
  const t = painel.createTask("tela");
  await until(() => painel.detail(t.id)!.activity === "idle");
  painel.rework(t.id, "mais contraste");
  await until(() => painel.detail(t.id)!.activity === "idle");
  const d = painel.detail(t.id)!;
  assert.equal(d.job?.status, "approving");
  assert.match(d.timeline.items.at(-1)!.label, /rodada 2/);
});

test("replay: Parar no meio devolve o resultado `stopped`", async () => {
  const repo = tmpRepo();
  const painel = new Painel({ repo, model: "m", runner: new ReplayRunner({ ...fast, minGapMs: 200, maxGapMs: 200 }), pollMs: 10 });
  const t = painel.createTask("tela");
  await until(() => painel.detail(t.id)!.activity === "running");
  painel.stop(t.id);
  await until(() => painel.detail(t.id)!.activity === "idle");
  assert.equal(painel.list().done[0]?.outcome, "stopped");
});
