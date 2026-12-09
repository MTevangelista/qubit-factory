import assert from "node:assert/strict";
import { test } from "node:test";
import type { FactoryEvent } from "../../factory-core/src/events.js";
import type { JobState } from "../../factory-core/src/jobs.js";
import { buildTimeline } from "../src/timeline.js";

const ev = (phase: string, status: string, summary = ""): FactoryEvent => ({ job: "001-a", phase, status, summary, ts: "2026-12-09T14:00:00Z" });
const job = (status: string, round = 0): JobState => ({
  id: "001-a", type: "feature", title: "", status, round, mr: "", jira: "", branch: "", worktree: "", agentCalls: 0, lastAgent: "", gates: "",
});

test("com events.jsonl, a linha do tempo segue o log na ordem", () => {
  const t = buildTimeline([ev("spec", "started"), ev("spec", "done", "ok")], job("building"));
  assert.equal(t.source, "events");
  assert.deepEqual(t.items.map((i) => `${i.phase}:${i.status}`), ["spec:started", "spec:done"]);
  assert.match(t.items[1]!.label, /ok/);
});

test("o último evento started fica marcado como ao vivo", () => {
  const t = buildTimeline([ev("build", "started"), ev("build", "passed"), ev("gates", "started")], null);
  assert.deepEqual(t.items.map((i) => i.live), [false, false, true]);
});

test("sem log, cai no job.json", () => {
  const t = buildTimeline([], job("approving", 2));
  assert.equal(t.source, "job");
  assert.equal(t.items.length, 1);
  assert.match(t.items[0]!.label, /rodada 2/);
  assert.equal(t.items[0]!.status, "waiting");
});

test("sem log e sem job, vazio", () => {
  assert.deepEqual(buildTimeline([], null), { source: "none", items: [] });
  assert.deepEqual(buildTimeline([], job("")), { source: "none", items: [] });
});

test("o log manda mesmo quando o job.json existe", () => {
  assert.equal(buildTimeline([ev("init", "started")], job("merged")).source, "events");
});
