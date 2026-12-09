import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeChange, listJobIds, readJob, signature } from "../src/jobs.js";

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "qbot-"));
  const dir = join(repo, "factory", "jobs", "001-login");
  mkdirSync(join(dir, "round-1"), { recursive: true });
  mkdirSync(join(repo, "factory", "jobs", "lixo"), { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify({
    id: "001-login", type: "feature", title: "Login", status: "reviewing", round: 1, mr: "",
    events: [{ agent: "builder" }, { agent: "reviewer-code" }],
  }));
  writeFileSync(join(dir, "round-1", "gates.md"), "GATES: PASS\nresto\n");
  return repo;
}

test("lista só pastas com id válido e lê o estado do job", () => {
  const repo = fixture();
  assert.deepEqual(listJobIds(repo), ["001-login"]);
  const j = readJob(repo, "001-login");
  assert.equal(j?.status, "reviewing");
  assert.equal(j?.agentCalls, 2);
  assert.equal(j?.lastAgent, "reviewer-code");
  assert.equal(j?.gates, "GATES: PASS");
});

test("job.json ausente, corrompido ou id inválido => null", () => {
  const repo = fixture();
  writeFileSync(join(repo, "factory", "jobs", "001-login", "job.json"), "{ meio");
  assert.equal(readJob(repo, "001-login"), null);
  assert.equal(readJob(repo, "002-nao-existe"), null);
  assert.equal(readJob(repo, "../../etc"), null);
});

test("describeChange e signature acompanham a mudança de fase", () => {
  const repo = fixture();
  const a = readJob(repo, "001-login")!;
  const b = { ...a, status: "approving" };
  assert.notEqual(signature(a), signature(b));
  assert.match(describeChange(a, b), /aprovado pelo approver/);
  assert.match(describeChange(null, a), /em revisão.*rodada 1.*reviewer-code.*GATES: PASS/);
});
