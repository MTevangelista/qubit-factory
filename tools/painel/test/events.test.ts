import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { eventsPath, parseEventLine, readNewEvents } from "../../factory-core/src/events.js";
import { tmpRepo, appendEvent } from "./helpers.js";

const line = (o: object) => JSON.stringify(o);
const ok = { job: "001-a", phase: "build", status: "started", summary: "rodada 1", ts: "2026-12-09T14:00:00Z" };

test("parseEventLine aceita uma linha dentro do contrato", () => {
  assert.deepEqual(parseEventLine(line(ok), "001-a"), ok);
});

test("parseEventLine ignora lixo, outro job, fase ou status fora do contrato", () => {
  assert.equal(parseEventLine("{não é json", "001-a"), null);
  assert.equal(parseEventLine("[]", "001-a"), null);
  assert.equal(parseEventLine("null", "001-a"), null);
  assert.equal(parseEventLine(line({ ...ok, job: "002-b" }), "001-a"), null);
  assert.equal(parseEventLine(line({ ...ok, phase: "deploy" }), "001-a"), null);
  assert.equal(parseEventLine(line({ ...ok, status: "exploded" }), "001-a"), null);
  assert.equal(parseEventLine(line({ ...ok, phase: 3 }), "001-a"), null);
});

test("parseEventLine saneia o resumo (controles, linhas) e limita o tamanho", () => {
  const e = parseEventLine(line({ ...ok, summary: "a\nb\u0000c" + "x".repeat(500) }), "001-a");
  assert.ok(e);
  assert.ok(!/[\n\u0000]/.test(e.summary));
  assert.ok(e.summary.length <= 200);
});

test("readNewEvents: log inexistente devolve vazio e mantém o offset", () => {
  const repo = tmpRepo();
  assert.deepEqual(readNewEvents(repo, "001-a", 0), { events: [], offset: 0 });
  assert.deepEqual(readNewEvents(repo, "001-a", 42), { events: [], offset: 42 });
});

test("readNewEvents lê só o que foi acrescentado", () => {
  const repo = tmpRepo();
  appendEvent(repo, "001-a", "init", "started");
  appendEvent(repo, "001-a", "init", "done");
  const r1 = readNewEvents(repo, "001-a", 0);
  assert.equal(r1.events.length, 2);
  assert.deepEqual(readNewEvents(repo, "001-a", r1.offset).events, []);
  appendEvent(repo, "001-a", "spec", "started");
  const r2 = readNewEvents(repo, "001-a", r1.offset);
  assert.deepEqual(r2.events.map((e) => e.phase), ["spec"]);
});

test("readNewEvents deixa a linha incompleta para o próximo ciclo", () => {
  const repo = tmpRepo();
  appendEvent(repo, "001-a", "init", "started");
  const path = eventsPath(repo, "001-a");
  appendFileSync(path, line({ ...ok, phase: "spec" }).slice(0, 20)); // escrita em andamento, sem \n
  const r1 = readNewEvents(repo, "001-a", 0);
  assert.equal(r1.events.length, 1);
  appendFileSync(path, `${line({ ...ok, phase: "spec" }).slice(20)}\n`);
  const r2 = readNewEvents(repo, "001-a", r1.offset);
  assert.deepEqual(r2.events.map((e) => e.phase), ["spec"]);
});

test("readNewEvents pula linhas inválidas sem perder as boas", () => {
  const repo = tmpRepo();
  const dir = join(repo, "factory", "jobs", "001-a");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `lixo\n${line(ok)}\n${line({ ...ok, job: "999-x" })}\n{"job":\n${line({ ...ok, phase: "gates", status: "passed" })}\n`);
  const r = readNewEvents(repo, "001-a", 0);
  assert.deepEqual(r.events.map((e) => `${e.phase}:${e.status}`), ["build:started", "gates:passed"]);
});

test("readNewEvents recomeça do zero se o log foi recriado (menor que o offset)", () => {
  const repo = tmpRepo();
  appendEvent(repo, "001-a", "init", "started");
  appendEvent(repo, "001-a", "init", "done");
  const r1 = readNewEvents(repo, "001-a", 0);
  rmSync(eventsPath(repo, "001-a"));
  appendEvent(repo, "001-a", "spec", "started");
  const r2 = readNewEvents(repo, "001-a", r1.offset);
  assert.deepEqual(r2.events.map((e) => e.phase), ["spec"]);
});
