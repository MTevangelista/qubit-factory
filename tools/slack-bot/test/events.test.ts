import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describeEvent, eventLogSize, eventsPath, hasEventLog, parseEventLine, readNewEvents } from "../src/events.js";

const ev = (o: object) => JSON.stringify({ job: "001-a", phase: "gates", status: "passed", summary: "ok", ts: "2026-12-09T10:00:00Z", ...o });

function repo() {
  const r = mkdtempSync(join(tmpdir(), "qev-"));
  mkdirSync(join(r, "factory", "jobs", "001-a"), { recursive: true });
  return r;
}

test("parseEventLine aceita o contrato e rejeita o resto", () => {
  assert.equal(parseEventLine(ev({}), "001-a")?.phase, "gates");
  assert.equal(parseEventLine(ev({ job: "002-b" }), "001-a"), null); // outro job
  assert.equal(parseEventLine(ev({ phase: "hack" }), "001-a"), null);
  assert.equal(parseEventLine(ev({ status: "feito" }), "001-a"), null);
  assert.equal(parseEventLine("{ quebrado", "001-a"), null);
  assert.equal(parseEventLine("42", "001-a"), null);
});

test("summary é saneado e limitado", () => {
  const e = parseEventLine(ev({ summary: `a\nb\u0000${"x".repeat(500)}` }), "001-a");
  assert.ok(e && e.summary.length <= 200 && !e.summary.includes("\n"));
});

test("readNewEvents é incremental e só consome linhas completas", () => {
  const r = repo();
  assert.equal(hasEventLog(r, "001-a"), false);
  assert.deepEqual(readNewEvents(r, "001-a", 0), { events: [], offset: 0 });
  writeFileSync(eventsPath(r, "001-a"), ev({ phase: "init", status: "done" }) + "\n" + ev({ phase: "spec" }).slice(0, 20));
  const a = readNewEvents(r, "001-a", 0);
  assert.deepEqual(a.events.map((e) => e.phase), ["init"]); // a linha pela metade fica para depois
  assert.deepEqual(readNewEvents(r, "001-a", a.offset).events, []);
  appendFileSync(eventsPath(r, "001-a"), ev({ phase: "spec" }).slice(20) + "\n" + ev({ phase: "build", status: "started" }) + "\n");
  const b = readNewEvents(r, "001-a", a.offset);
  assert.deepEqual(b.events.map((e) => e.phase), ["spec", "build"]);
  assert.equal(b.offset, eventLogSize(r, "001-a"));
  assert.deepEqual(readNewEvents(r, "001-a", b.offset).events, []);
});

test("log recriado (menor que o offset) recomeça do zero; linhas ruins são ignoradas", () => {
  const r = repo();
  writeFileSync(eventsPath(r, "001-a"), ev({}) + "\nlixo\n" + ev({ phase: "mr", status: "done" }) + "\n");
  const a = readNewEvents(r, "001-a", 0);
  assert.deepEqual(a.events.map((e) => e.phase), ["gates", "mr"]);
  writeFileSync(eventsPath(r, "001-a"), ev({ phase: "init" }) + "\n");
  assert.deepEqual(readNewEvents(r, "001-a", a.offset).events.map((e) => e.phase), ["init"]);
});

test("describeEvent", () => {
  assert.equal(describeEvent({ job: "j", phase: "review", status: "failed", summary: "reviewer-code: CHANGES", ts: "" }), "revisão · falhou — reviewer-code: CHANGES");
  assert.equal(describeEvent({ job: "j", phase: "approve", status: "waiting", summary: "", ts: "" }), "aprovação · aguardando você");
});

test("integração: lê o que o helper da fábrica grava", () => {
  const r = repo();
  const helper = join(import.meta.dirname, "..", "..", "..", "plugins", "qubit", "scripts", "factory-event.sh");
  execFileSync("bash", [helper, r, "001-a", "gates", "failed", "rodada 1: GATES: FAIL"]);
  execFileSync("bash", [helper, r, "001-a", "approve", "waiting", "APPROVE; aguardando /qubit approve 001-a"]);
  const out = readNewEvents(r, "001-a", 0);
  assert.deepEqual(out.events.map((e) => `${e.phase}:${e.status}`), ["gates:failed", "approve:waiting"]);
});
