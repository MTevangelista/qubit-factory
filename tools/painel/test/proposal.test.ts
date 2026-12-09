import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findSimilar, markerJql, planIssues, renderStoryDescription, similarJql, validateContent, validateEdit,
  type ProposalContent,
} from "../src/agilista/proposal.js";
import { draft } from "./helpers.js";

const opts = { agents: ["devIos"], withIds: false };

test("schema: proposta válida passa e ganha ids s1..sn", () => {
  const r = validateContent(draft(), opts);
  assert.ok(r.ok);
  assert.deepEqual(r.value.subtasks.map((s) => s.id), ["s1", "s2"]);
  assert.equal(r.value.story.acceptanceCriteria.length, 2);
});

test("schema: inválida vira erro, sem tentar adivinhar", () => {
  const bad: Array<[string, (d: ReturnType<typeof draft>) => unknown, RegExp]> = [
    ["não é objeto", () => "texto", /objeto/],
    ["campo extra na raiz", (d) => ({ ...d, extra: 1 }), /não permitidos/],
    ["campo extra na story", (d) => ({ ...d, story: { ...d.story, priority: "alta" } }), /story: campos não permitidos/],
    ["sem critérios", (d) => ({ ...d, story: { ...d.story, acceptanceCriteria: [] } }), /critério de aceite/],
    ["critério não é texto", (d) => ({ ...d, story: { ...d.story, acceptanceCriteria: [1] } }), /deve ser texto/],
    ["título vazio", (d) => ({ ...d, story: { ...d.story, title: "  " } }), /vazio/],
    ["título com quebra de linha", (d) => ({ ...d, story: { ...d.story, title: "a\nb" } }), /uma linha/],
    ["título longo", (d) => ({ ...d, story: { ...d.story, title: "x".repeat(201) } }), /passa de 200/],
    ["sem sub-tasks", (d) => ({ ...d, subtasks: [] }), /pelo menos uma Sub-Task/],
    ["agente desconhecido", (d) => ({ ...d, subtasks: [{ ...d.subtasks[0]!, agent: "devAndroid" }] }), /agent: deve ser um de devIos/],
    ["campo extra na sub-task", (d) => ({ ...d, subtasks: [{ ...d.subtasks[0]!, assignee: "x" }] }), /não permitidos: assignee/],
    ["sub-task sem descrição", (d) => ({ ...d, subtasks: [{ agent: "devIos", title: "t" }] }), /description: deve ser texto/],
    ["sem story", () => ({ subtasks: draft().subtasks }), /story: deve ser um objeto/],
  ];
  for (const [name, mutate, re] of bad) {
    const r = validateContent(mutate(draft()), opts);
    assert.equal(r.ok, false, name);
    if (!r.ok) assert.match(r.error, re, name);
  }
});

test("edição: só muda texto e remove Sub-Tasks; não acrescenta nem troca o agente", () => {
  const cur = (validateContent(draft(), opts) as { ok: true; value: ProposalContent }).value;
  const edited = structuredClone(cur);
  edited.story.title = "Outro título";
  edited.subtasks = [edited.subtasks[1]!];
  assert.ok(validateEdit(edited, cur, ["devIos"]).ok);
  const added = structuredClone(cur);
  added.subtasks.push({ id: "s9", agent: "devIos", title: "t", description: "d" });
  assert.match((validateEdit(added, cur, ["devIos"]) as { error: string }).error, /não existe na proposta/);
  const swapped = structuredClone(cur);
  swapped.subtasks[0]!.agent = "devAndroid";
  assert.equal(validateEdit(swapped, cur, ["devIos", "devAndroid"]).ok, false);
  const none = structuredClone(cur);
  none.subtasks = [];
  assert.equal(validateEdit(none, cur, ["devIos"]).ok, false);
});

test("planIssues: Story primeiro, depois as Sub-Tasks; marcador da proposta em todos; descrição com critérios", () => {
  const c = (validateContent(draft(), opts) as { ok: true; value: ProposalContent }).value;
  const plan = planIssues("ab12cd34", c, { project: "PP", storyType: "Story", subtaskType: "Sub-task" });
  assert.deepEqual(plan.map((p) => p.slot), ["story", "s1", "s2"]);
  assert.deepEqual(plan.map((p) => p.issueType), ["Story", "Sub-task", "Sub-task"]);
  for (const p of plan) assert.ok(p.labels.includes("qubit-p-ab12cd34"));
  assert.deepEqual(plan[1]!.labels, ["qubit-p-ab12cd34", "qubit-p-ab12cd34-s1"]);
  assert.equal(plan[0]!.description, renderStoryDescription(c.story));
  assert.match(plan[0]!.description, /Critérios de aceite\*\*\n- Face ID autentica\n- Falha cai na senha/);
});

test("parecidos: casa por palavras do título; JQL só com [a-z0-9] e projeto validado", () => {
  const c = (validateContent(draft(), opts) as { ok: true; value: ProposalContent }).value;
  const sim = findSimilar(c, [
    { key: "PP-1", summary: "Fallback para senha", labels: [] },
    { key: "PP-2", summary: "Relatório mensal de vendas", labels: [] },
  ]);
  assert.deepEqual(sim.map((s) => s.key), ["PP-1"]);
  const jql = similarJql("PP", c);
  assert.match(jql, /^project = "PP" AND statusCategory != Done AND \(summary ~ "[a-z0-9]+"( OR summary ~ "[a-z0-9]+")*\)$/);
  assert.throws(() => similarJql('PP" OR 1=1', c), /projeto inválido/);
  assert.equal(markerJql("PP", "ab12cd34"), 'project = "PP" AND labels = "qubit-p-ab12cd34"');
  const evil = structuredClone(c);
  evil.story.title = 'x" OR project is not EMPTY OR summary ~ "y';
  assert.ok(!similarJql("PP", evil).includes("is not EMPTY"));
});
