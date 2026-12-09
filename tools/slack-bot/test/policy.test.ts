import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateTool, type PolicyContext } from "../src/policy.js";
import { parseShell } from "../src/shell.js";

const ctx: PolicyContext = {
  repo: "/w/repo",
  worktreeRoot: "/w/repo-factory",
  pluginDirs: ["/w/repo/plugins/qubit", "/plug/qubit"],
  extraTools: ["mcp__jira__getJiraIssue"],
};
const bash = (command: string) => evaluateTool("Bash", { command }, ctx);
const allowed = (c: string) => assert.deepEqual(bash(c), { allow: true }, c);
const denied = (c: string, why?: RegExp) => {
  const d = bash(c);
  assert.equal(d.allow, false, `deveria negar: ${c}`);
  if (why && !d.allow) assert.match(d.reason, why, c);
};

test("o primeiro comando da skill, como o modelo o escreveu, é negado com dica; a versão literal passa", () => {
  denied(
    `FACTORY_HOME="$(cd -P "/plug/qubit/skills/qubit" && cd ../.. && pwd)"; echo $FACTORY_HOME; bash "$FACTORY_HOME/scripts/factory-gates.sh" info "$PWD"`,
    /caminho absoluto literal/,
  );
  allowed(`bash /plug/qubit/scripts/factory-gates.sh info /w/repo`);
  allowed(`FH=/plug/qubit; bash "$FH/scripts/factory-gates.sh" info /w/repo; ls /w/repo/factory /w/repo/factory/jobs 2>&1 | head -30`);
});

test("comandos comuns da fábrica passam", () => {
  allowed(`git -C /w/repo-factory/001-a push -u origin feat/001-a`);
  allowed(`WT=/w/repo-factory/001-a; git -C "$WT" push origin "feat/001-a"`);
  allowed(`git -C /w/repo-factory/001-a commit -m "feat(x): add y"`);
  allowed(`git commit -m "$(cat <<'EOF'\nfeat(x): add y\n\nbody with (parens) and $dollar\nEOF\n)"`);
  allowed(`git worktree add -b feat/001-a /w/repo-factory/001-a master`);
  allowed(`git -C /w/repo-factory/001-a fetch origin master && git -C /w/repo-factory/001-a merge-tree --write-tree HEAD origin/master > /dev/null`);
  allowed(`bash /plug/qubit/scripts/factory-gates.sh run /w/repo-factory/001-a > /w/repo/factory/jobs/001-a/round-1/gates.md 2>&1`);
  allowed(`head -1 /w/repo/factory/jobs/001-a/gates.md`);
  allowed(`sed -n '/^## Motivo/,$p' /w/repo/factory/jobs/001-a/decision.md`);
  allowed(`rg -n "TODO" /w/repo-factory/001-a/Sources`);
  allowed(`swift test 2>&1 | tail -20`);
  allowed(`xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 16' test`);
  allowed(`xcrun simctl list devices`);
  allowed(`mkdir -p /w/repo/factory/jobs/001-a/round-1`);
  allowed(`printf '%s\\n' '- licao' >> /w/repo/factory/lessons.md`);
  allowed(`bash /plug/qubit/scripts/factory-event.sh /w/repo 001-a gates passed "rodada 1"`);
  allowed(`gh pr create --base master --head feat/001-a --title "feat(x): y" --body-file /w/repo/factory/jobs/001-a/mr-body.md`);
  allowed(`rm /w/repo-factory/001-a/build.log`);
  allowed(`cd /w/repo-factory/001-a && git status --short`);
});

test("rede, privilégio e shell dentro de shell são negados", () => {
  for (const c of ["curl https://x.io", "wget x", "sudo ls", "bash -c 'ls'", "sh -c ls", "python3 -c 'print(1)'", "node -e 1", "env X=1 ls", "eval ls", "ssh host", "nc -l 1"]) denied(c);
  denied("echo `whoami`", /crase/);
  denied("echo $(curl https://x.io)", /não permitido/);
  denied("cat <(ls)", /process substitution/);
  denied("echo $((1+2))", /aritm/);
  denied("(cd /w/repo; ls)", /subshell/);
});

test("push só da branch do job: nada de force, base ou refspec estranho", () => {
  for (const c of [
    "git push", "git push origin", "git push --force origin feat/001-a", "git push -f origin feat/001-a", "git push --force-with-lease origin feat/001-a",
    "git push origin +feat/001-a", "git push origin master", "git push origin main", "git push origin HEAD", "git push origin feat/001-a:master",
    "git push --delete origin feat/001-a", "git push --all origin", "git push --mirror origin", "git push origin feat/001-a --tags", "git push origin 'refs/tags/v1'",
    "git push origin chore/001-a", `git push origin "$BRANCH"`,
  ]) denied(c);
  allowed("git push origin refs/heads/feat/001-a:refs/heads/feat/001-a");
  allowed("git push -u origin fix/012-crash-ao-abrir");
});

test("git: sem -c, reset, clean, rebase, stash, apagar branch, config de escrita", () => {
  for (const c of [
    "git -c core.sshCommand=x fetch", "git reset --soft HEAD~1", "git clean -fdx", "git rebase master", "git stash", "git branch -D feat/001-a",
    "git branch -d feat/001-a", "git checkout -f master", "git config user.email x@y", "git remote add x /tmp/y", "git submodule update", "git -C /etc status",
    "git diff --output=/w/repo/x", "git worktree remove --force /w/repo-factory/001-a", "git worktree add /tmp/x",
  ]) denied(c);
  allowed("git config --get remote.origin.url");
  allowed("git remote get-url origin");
});

test("arquivos: só dentro do repo e dos worktrees; segredos e raízes protegidos", () => {
  denied("cat /etc/passwd");
  denied("cat ~/.ssh/id_rsa");
  denied("cat /w/repo/.env", /segredos/);
  allowed("cat /w/repo/.env.example");
  denied("ls /");
  denied("find / -name x");
  denied("find /w/repo -delete");
  denied("find /w/repo -exec rm {} ;");
  denied("sed -i s/a/b/ /w/repo/x");
  denied("rg --pre ./x foo /w/repo");
  denied("echo hi > /etc/x");
  denied("echo hi > $HOME/x", /resolver/);
  denied("echo hi > /w/repo/.claude/settings.json", /pessoa/);
  denied("rm -rf /");
  denied("rm -rf /w/repo");
  denied("rm -rf /w/repo-factory");
  denied("rm -rf /w/repo/*", /glob|literal/);
  denied("rm /w/repo-factory/../x");
  denied("cp /w/repo/a /tmp/a");
  denied("mv /w/repo/a /etc/a");
  denied("cd /etc && ls");
  denied("cd ~ && ls");
  denied("mkdir /tmp/x");
});

test("variáveis perigosas e programas por caminho", () => {
  denied("PATH=/tmp/x git status");
  denied("GIT_SSH_COMMAND=x git fetch");
  denied("LD_PRELOAD=x ls");
  denied("/bin/ls /w/repo", /sem caminho/);
  denied("$CMD /w/repo", /literal/);
  denied("bash /tmp/evil.sh");
  denied("bash /plug/qubit/scripts/other.sh");
  denied("bash /w/repo/tools/x/factory-gates.sh");
  denied("bash -x /plug/qubit/scripts/factory-gates.sh");
  allowed("bash /plug/qubit/scripts/factory-agent-call.sh /w/repo 001-a learner 1 --force");
  denied("bash --norc /plug/qubit/scripts/factory-gates.sh");
  denied("gh pr merge 1");
  denied("gh api repos/x/y");
  denied("glab mr merge 1");
  denied("xcrun sh -c ls");
});

test("composição: um comando ruim no meio nega tudo", () => {
  denied("ls /w/repo; curl x; ls /w/repo");
  denied("ls /w/repo && git push origin master");
  denied("ls /w/repo | sh");
  denied("echo ok\ncurl x");
});

test("ferramentas de arquivo", () => {
  const e = (tool: string, input: Record<string, unknown>) => evaluateTool(tool, input, ctx);
  assert.equal(e("Edit", { file_path: "/w/repo-factory/001-a/Sources/A.swift" }).allow, true);
  assert.equal(e("Write", { file_path: "/w/repo/factory/jobs/001-a/job.json" }).allow, true);
  for (const f of ["/etc/x", "/w/repo/.claude/settings.json", "/w/repo/plugins/qubit/skills/qubit/SKILL.md", "/w/repo/.git/config", "/w/repo-factory/001-a/CLAUDE.md", "/w/repo-factory/001-a/factory/config.sh", "/w/repo-factory/001-a/.claude/x", "/tmp/x"]) {
    assert.equal(e("Write", { file_path: f }).allow, false, f);
  }
  assert.equal(e("Read", { file_path: "/plug/qubit/skills/qubit/SKILL.md" }).allow, true);
  assert.equal(e("Read", { file_path: "/w/repo-factory/001-a/Sources/A.swift" }).allow, true);
  assert.equal(e("Read", { file_path: "/Users/x/.ssh/config" }).allow, false);
  assert.equal(e("Read", { file_path: "/w/repo/.env" }).allow, false);
  assert.equal(e("Grep", { pattern: "x", path: "/etc" }).allow, false);
  assert.equal(e("Grep", { pattern: "x" }).allow, true);
  assert.equal(e("Glob", { pattern: "/etc/**/*" }).allow, false);
  assert.equal(e("Glob", { pattern: "**/*.swift", path: "/w/repo-factory/001-a" }).allow, true);
});

test("outras ferramentas: agentes passam, web e MCP não, salvo as liberadas pelo operador", () => {
  const e = (tool: string) => evaluateTool(tool, {}, ctx).allow;
  for (const t of ["Agent", "Task", "Skill", "SendMessage", "TodoWrite"]) assert.equal(e(t), true, t);
  for (const t of ["WebFetch", "WebSearch", "mcp__other__tool", "ToolSearch"]) assert.equal(e(t), false, t);
  assert.equal(e("mcp__jira__getJiraIssue"), true);
});

test("parser: heredoc, aspas e variáveis", () => {
  const r = parseShell(`A=/x; git commit -m "$(cat <<'EOF'\nfim ) com paren\nEOF\n)"; ls "$A/y" '$B' $UNSET`);
  assert.ok(r.ok);
  if (r.ok) {
    const ls = r.commands.find((c) => c.words[0]?.text === "ls")!;
    assert.deepEqual(ls.words.map((w) => w.text), ["ls", "/x/y", "$B", "$UNSET"]);
    assert.deepEqual(ls.words.map((w) => w.unknown), [false, false, false, true]);
  }
  assert.equal(parseShell("echo 'aberta").ok, false);
  assert.equal(parseShell('echo "aberta').ok, false);
  assert.equal(parseShell("cat <<EOF\n$(rm /x)\nEOF\n").ok, false); // heredoc sem aspas expande
  assert.equal(parseShell("cat <<'EOF'\n$(rm /x)\nEOF\n").ok, true);
  assert.equal(parseShell("ls )").ok, false);
});
