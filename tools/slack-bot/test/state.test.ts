import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../src/state.js";
import { describeRecovery, recoverRuns } from "../src/recovery.js";
import { findPushDenyRules } from "../src/preflight.js";
import type { JobState } from "../src/jobs.js";

const rec = { id: "r1", channel: "C01AAA", threadTs: "1.1", kind: "job" as const, startedAt: "2026-12-09T00:00:00Z" };
const job = (status: string, mr = ""): JobState => ({
  id: "001-login", type: "feature", title: "", status, round: 1, mr, jira: "", branch: "", worktree: "", agentCalls: 0, lastAgent: "", gates: "",
});

test("RunStore: add, setJob, remove e arquivo ausente/corrompido", () => {
  const dir = mkdtempSync(join(tmpdir(), "qstate-"));
  const path = join(dir, "sub", "runs.json");
  const s = new RunStore(path);
  assert.deepEqual(s.list(), []);
  s.add(rec); s.setJob("r1", "001-login");
  assert.equal(new RunStore(path).list()[0]?.jobId, "001-login"); // sobrevive a "restart"
  s.remove("r1");
  assert.deepEqual(s.list(), []);
  writeFileSync(path, "{ quebrado");
  assert.deepEqual(s.list(), []);
});

test("describeRecovery por estado do job", () => {
  assert.match(describeRecovery(rec, null).text, /antes do job ser criado/);
  const waiting = describeRecovery({ ...rec, jobId: "001-login" }, job("approving"));
  assert.equal(waiting.buttonsFor, "001-login");
  const mid = describeRecovery({ ...rec, jobId: "001-login" }, job("building"));
  assert.equal(mid.buttonsFor, undefined);
  assert.match(mid.text, /interrompida/);
  assert.match(describeRecovery({ ...rec, jobId: "001-login" }, job("mr-open", "https://x/pr/1")).text, /MR: https/);
});

test("recoverRuns posta em cada thread e limpa os registros", async () => {
  const posts: unknown[] = [];
  const removed: string[] = [];
  const client = { chat: { postMessage: async (a: unknown) => { posts.push(a); } } } as never;
  const n = await recoverRuns("/nao-existe", client, () => [rec, { ...rec, id: "r2" }], (id) => removed.push(id));
  assert.equal(n, 2);
  assert.equal(posts.length, 2);
  assert.deepEqual(removed, ["r1", "r2"]);
});

test("findPushDenyRules acha o deny de git push nos settings", () => {
  const repo = mkdtempSync(join(tmpdir(), "qpre-"));
  assert.deepEqual(findPushDenyRules(repo), []);
  execSyncMkdir(repo);
  assert.equal(findPushDenyRules(repo).length, 1);
});

import { mkdirSync } from "node:fs";
function execSyncMkdir(repo: string) {
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(git push:*)", "Bash(ls)"] } }));
}
