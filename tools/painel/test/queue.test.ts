import assert from "node:assert/strict";
import { test } from "node:test";
import { RunQueue } from "../src/queue.js";

const make = () => {
  const started: string[] = [];
  const q = new RunQueue<{ id: string }>((i) => started.push(i.id));
  return { q, started };
};

test("o primeiro item começa na hora (posição 0)", () => {
  const { q, started } = make();
  assert.equal(q.enqueue({ id: "a" }), 0);
  assert.deepEqual(started, ["a"]);
  assert.equal(q.running?.id, "a");
});

test("um job por vez: os seguintes esperam, em ordem, e ganham posição", () => {
  const { q, started } = make();
  q.enqueue({ id: "a" });
  assert.equal(q.enqueue({ id: "b" }), 1);
  assert.equal(q.enqueue({ id: "c" }), 2);
  assert.deepEqual(started, ["a"]);
  assert.deepEqual(q.pending.map((x) => x.id), ["b", "c"]);
});

test("finish libera a vaga e começa o próximo; nunca dois ao mesmo tempo", () => {
  const { q, started } = make();
  q.enqueue({ id: "a" }); q.enqueue({ id: "b" }); q.enqueue({ id: "c" });
  q.finish("a");
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(q.running?.id, "b");
  q.finish("b");
  q.finish("c"); // c está rodando
  assert.equal(q.running, null);
  assert.deepEqual(started, ["a", "b", "c"]);
});

test("finish de quem não está rodando é ignorado", () => {
  const { q, started } = make();
  q.enqueue({ id: "a" }); q.enqueue({ id: "b" });
  q.finish("b");
  q.finish("zzz");
  assert.equal(q.running?.id, "a");
  assert.deepEqual(started, ["a"]);
});

test("cancel tira só quem espera", () => {
  const { q, started } = make();
  q.enqueue({ id: "a" }); q.enqueue({ id: "b" }); q.enqueue({ id: "c" });
  assert.equal(q.cancel("b"), true);
  assert.equal(q.cancel("a"), false); // rodando: quem para é o runner
  assert.equal(q.cancel("x"), false);
  q.finish("a");
  assert.deepEqual(started, ["a", "c"]);
});

test("item que termina dentro do onStart não reentra nem pula a vez", () => {
  const order: string[] = [];
  const q: RunQueue<{ id: string }> = new RunQueue((i) => { order.push(i.id); q.finish(i.id); });
  q.enqueue({ id: "a" }); q.enqueue({ id: "b" });
  assert.deepEqual(order, ["a", "b"]);
  assert.equal(q.running, null);
});

test("id duplicado é erro", () => {
  const { q } = make();
  q.enqueue({ id: "a" });
  assert.throws(() => q.enqueue({ id: "a" }));
});
