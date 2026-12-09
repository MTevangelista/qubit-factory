import assert from "node:assert/strict";
import { test } from "node:test";
import { cardKey, decideForEvent, decideForMerge, eventId } from "../src/agilista/decide.js";
import type { FactoryEvent } from "../../factory-core/src/events.js";

const ev = (phase: string, status: string, summary = ""): FactoryEvent => ({ job: "001-a", phase, status, summary, ts: "2026-12-09T14:00:00Z" });
const job = (o: Partial<{ jira: string; status: string; mr: string }> = {}) => ({ jira: "PP-12", status: "building", mr: "", ...o });

test("spec started: o card vai para andamento", () => {
  assert.deepEqual(decideForEvent(ev("spec", "started"), job()), [{ kind: "transition", key: "PP-12", stage: "andamento" }]);
});

test("mr done: card para review e comentário com o link do MR", () => {
  const mr = "https://gitlab.example.com/g/p/-/merge_requests/7";
  assert.deepEqual(decideForEvent(ev("mr", "done"), job({ mr, status: "mr-open" })), [
    { kind: "transition", key: "PP-12", stage: "review" },
    { kind: "comment", key: "PP-12", text: `MR aberto: ${mr}` },
  ]);
});

test("mr done sem link no job.json: só move o card (não comenta link vazio nem não-http)", () => {
  assert.deepEqual(decideForEvent(ev("mr", "done"), job()), [{ kind: "transition", key: "PP-12", stage: "review" }]);
  assert.equal(decideForEvent(ev("mr", "done"), job({ mr: "javascript:alert(1)" })).length, 1);
});

test("ESCALATE comenta o motivo e não move o card (approve error e approve waiting)", () => {
  for (const e of [ev("approve", "error", "ESCALATE"), ev("approve", "waiting", "ESCALATE: critério 3 não atendido")]) {
    const a = decideForEvent(e, job());
    assert.equal(a.length, 1);
    assert.equal(a[0]!.kind, "comment");
    assert.match((a[0] as { text: string }).text, /ESCALATE/);
  }
});

test("approve waiting com job needs-human comenta; APPROVE aguardando a pessoa não faz nada", () => {
  assert.equal(decideForEvent(ev("approve", "waiting", "aguardando"), job({ status: "needs-human" })).length, 1);
  assert.deepEqual(decideForEvent(ev("approve", "waiting", "APPROVE: 4 de 4 critérios atendidos"), job({ status: "approving" })), []);
});

test("job sem chave (ou com chave inválida) não gera nenhuma ação", () => {
  for (const jira of ["", "  ", "login", "pp-12; DROP", "PP-"]) {
    assert.deepEqual(decideForEvent(ev("spec", "started"), job({ jira })), [], jira);
    assert.deepEqual(decideForMerge(job({ jira })), [], jira);
  }
  assert.deepEqual(decideForEvent(ev("spec", "started"), null), []);
  assert.equal(cardKey(job({ jira: " pp-3 " })), "PP-3");
});

test("eventos sem regra não geram ação", () => {
  for (const [p, s] of [["build", "started"], ["gates", "passed"], ["spec", "done"], ["mr", "started"], ["learn", "done"]] as const) {
    assert.deepEqual(decideForEvent(ev(p, s), job()), [], `${p} ${s}`);
  }
});

test("merge confirmado: card para concluído", () => {
  assert.deepEqual(decideForMerge(job({ status: "mr-open" })), [{ kind: "transition", key: "PP-12", stage: "concluido" }]);
});

test("o motivo do comentário é saneado e limitado", () => {
  const a = decideForEvent(ev("approve", "error", `ESCALATE\n${"x".repeat(2000)}`), job())[0] as { text: string };
  assert.ok(!a.text.includes("\n"));
  assert.ok(a.text.length < 700);
});

test("eventId distingue eventos com o mesmo tipo mas ts ou resumo diferentes", () => {
  assert.notEqual(eventId(ev("spec", "started")), eventId({ ...ev("spec", "started"), ts: "2026-12-09T15:00:00Z" }));
});
