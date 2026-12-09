import assert from "node:assert/strict";
import { test } from "node:test";
import { availableActions } from "../src/actions.js";

test("aprovar e pedir ajuste só com o job esperando a pessoa e a tarefa ociosa", () => {
  for (const st of ["approving", "needs-human"]) {
    assert.deepEqual(availableActions(st, "idle"), { approve: true, rework: true, stop: false });
  }
});

test("nenhum botão de decisão nos outros estados do job", () => {
  for (const st of ["spec", "building", "gates", "reviewing", "mr-open", "failed", "merged", "", "desconhecido", null]) {
    const a = availableActions(st, "idle");
    assert.equal(a.approve, false, `approve em ${st}`);
    assert.equal(a.rework, false, `rework em ${st}`);
    assert.equal(a.stop, false);
  }
});

test("Parar aparece enquanto a tarefa está na fila ou rodando", () => {
  assert.equal(availableActions("building", "running").stop, true);
  assert.equal(availableActions(null, "queued").stop, true);
  assert.equal(availableActions(null, "idle").stop, false);
});

test("com execução em andamento, aprovar e ajustar somem mesmo com o job esperando", () => {
  assert.deepEqual(availableActions("approving", "running"), { approve: false, rework: false, stop: true });
  assert.deepEqual(availableActions("needs-human", "queued"), { approve: false, rework: false, stop: true });
});
