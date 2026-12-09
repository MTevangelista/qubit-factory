import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJobBranch, syncJobBranch } from "../src/push.js";

const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

function repoWithRemote(branch: string) {
  const root = mkdtempSync(join(tmpdir(), "qpush-"));
  const remote = join(root, "remote.git");
  const wt = join(root, "wt");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "master", wt]);
  g(wt, "config", "user.email", "t@t"); g(wt, "config", "user.name", "t");
  g(wt, "remote", "add", "origin", remote);
  writeFileSync(join(wt, "a"), "1"); g(wt, "add", "."); g(wt, "commit", "-qm", "base");
  g(wt, "push", "-q", "origin", "master");
  g(wt, "checkout", "-q", "-b", branch);
  return { wt, remote };
}

test("isJobBranch só aceita <tipo>/<job-id> do próprio job", () => {
  assert.ok(isJobBranch("feat/001-login", "001-login"));
  assert.ok(isJobBranch("fix/001-login", "001-login"));
  for (const b of ["master", "main", "feat/002-outro", "feat/001-login/x", "chore/001-login", "-f"]) {
    assert.equal(isJobBranch(b, "001-login"), false, b);
  }
  assert.equal(isJobBranch("feat/x", "x"), false);
});

test("publica commits novos da branch do job e depois fica up-to-date", async () => {
  const { wt, remote } = repoWithRemote("feat/001-login");
  const first = await syncJobBranch("001-login", "feat/001-login", wt);
  assert.equal(first.kind, "pushed");
  assert.equal(g(remote, "rev-parse", "feat/001-login"), g(wt, "rev-parse", "HEAD"));
  assert.equal((await syncJobBranch("001-login", "feat/001-login", wt)).kind, "up-to-date");
  writeFileSync(join(wt, "b"), "2"); g(wt, "add", "."); g(wt, "commit", "-qm", "dois");
  const r = await syncJobBranch("001-login", "feat/001-login", wt);
  assert.deepEqual(r, { kind: "pushed", commits: 1 });
});

test("nunca publica a base nem branch diferente da registrada", async () => {
  const { wt, remote } = repoWithRemote("feat/001-login");
  assert.equal((await syncJobBranch("001-login", "master", wt)).kind, "skipped");
  g(wt, "checkout", "-q", "master");
  assert.equal((await syncJobBranch("001-login", "feat/001-login", wt)).kind, "skipped"); // worktree em outra branch
  assert.throws(() => g(remote, "rev-parse", "feat/001-login"));
});

test("não força: remoto divergente vira erro, sem sobrescrever", async () => {
  const { wt, remote } = repoWithRemote("feat/001-login");
  await syncJobBranch("001-login", "feat/001-login", wt);
  const before = g(remote, "rev-parse", "feat/001-login");
  g(wt, "reset", "-q", "--hard", "HEAD~0");
  writeFileSync(join(wt, "c"), "3"); g(wt, "add", "."); g(wt, "commit", "-qm", "x");
  g(wt, "push", "-q", "origin", "feat/001-login");
  g(wt, "reset", "-q", "--hard", "master"); // histórico reescrito localmente
  writeFileSync(join(wt, "d"), "4"); g(wt, "add", "."); g(wt, "commit", "-qm", "diverge");
  const r = await syncJobBranch("001-login", "feat/001-login", wt);
  assert.notEqual(r.kind, "pushed");
  assert.notEqual(g(remote, "rev-parse", "feat/001-login"), g(wt, "rev-parse", "HEAD"));
  assert.ok(before);
});
