import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Agilista, Ledger } from "../src/agilista/agilista.js";
import { FakeJiraClient } from "../src/agilista/jira-client.js";
import { FakeMergeChecker } from "../src/agilista/merge.js";
import { readAgilistaState } from "../src/agilista/state.js";
import { readJob } from "../../factory-core/src/jobs.js";
import { ReplayRunner } from "../src/replay-runner.js";
import { Painel } from "../src/service.js";
import { appendEvent, FakeRunner, tmpRepo, until, writeJob } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../fixtures/jobs/001-exemplo-login", import.meta.url));
const boards = { "*": { andamento: "Em andamento", review: "Code Review", concluido: "Concluído" } };
const STATUSES = ["Backlog", "Em andamento", "Code Review", "Concluído"];
const MR = "https://gitlab.example.com/g/p/-/merge_requests/7";

function setup(repo: string, o: { stateFile?: string; enabled?: boolean; ledger?: Ledger } = {}) {
  const client = new FakeJiraClient({ statuses: STATUSES });
  const merge = new FakeMergeChecker(Infinity); // só vira merged quando o teste força
  let painel: Painel | undefined;
  const agilista = new Agilista({
    client, boards, mode: "fake", enabled: o.enabled ?? true, mergeChecker: merge, mrWaitMs: 0,
    ledger: o.ledger ?? new Ledger({}, () => painel?.changed()), readJob: (id) => readJob(repo, id),
  });
  const runner = new FakeRunner();
  painel = new Painel({ repo, model: "m", runner, pollMs: 15, mergePollMs: 20, agilista, ...(o.stateFile ? { stateFile: o.stateFile } : {}) });
  return { client, merge, agilista, runner, painel };
}

const agilistaMsgs = (painel: Painel, id: string) => painel.detail(id)!.task.messages.filter((m) => m.from === "agilista").map((m) => `${m.kind}:${m.text}`);

test("cada ação do agilista vira uma linha no grupo da tarefa, a partir dos eventos do log", async () => {
  const repo = tmpRepo();
  const { painel, runner, client } = setup(repo);
  const t = painel.createTask("login");
  writeJob(repo, "001-a", { status: "spec", jira: "PP-1" });
  appendEvent(repo, "001-a", "spec", "started");
  await until(() => agilistaMsgs(painel, t.id).length === 1);
  assert.deepEqual(agilistaMsgs(painel, t.id), ["jira:PP-1: Backlog → Em andamento"]);
  writeJob(repo, "001-a", { status: "mr-open", jira: "PP-1", mr: MR });
  appendEvent(repo, "001-a", "mr", "done");
  await until(() => agilistaMsgs(painel, t.id).length === 3);
  assert.equal(client.issues.get("PP-1")!.status, "Code Review");
  runner.finish("r1");
});

test("falha do Jira aparece como aviso no grupo e o Dev segue normalmente", async () => {
  const repo = tmpRepo();
  const { painel, runner, client } = setup(repo);
  client.failOn.add("getStatus");
  const t = painel.createTask("login");
  writeJob(repo, "001-a", { status: "spec", jira: "PP-1" });
  appendEvent(repo, "001-a", "spec", "started");
  await until(() => agilistaMsgs(painel, t.id).length === 1);
  assert.match(agilistaMsgs(painel, t.id)[0]!, /^warning:PP-1: não consegui mover/);
  runner.finish("r1");
  await until(() => painel.detail(t.id)!.activity === "idle");
  assert.equal(painel.list().done[0]!.outcome, "done");
});

test("reiniciar o painel e reler o log não repete ação nem comentário (estado salvo em disco)", async () => {
  const repo = tmpRepo();
  const stateFile = join(tmpRepo(), "estado.json");
  const a = setup(repo, { stateFile });
  const t = a.painel.createTask("login");
  writeJob(repo, "001-a", { status: "mr-open", jira: "PP-1", mr: MR });
  appendEvent(repo, "001-a", "mr", "done");
  await until(() => agilistaMsgs(a.painel, t.id).length === 2);
  a.painel.flush();
  const saved = readAgilistaState(stateFile);
  assert.equal(Object.values(saved.processed).flat().length, 1);

  // "reinício": painel novo, ledger carregado do arquivo, Jira que lembra de tudo; o mesmo log é lido de novo do início
  const client2 = new FakeJiraClient({ statuses: STATUSES });
  const ag2 = new Agilista({ client: client2, boards, mode: "fake", enabled: true, mergeChecker: new FakeMergeChecker(), mrWaitMs: 0, ledger: new Ledger(saved.processed), readJob: (id) => readJob(repo, id) });
  const { readNewEvents } = await import("../../factory-core/src/events.js");
  for (const e of readNewEvents(repo, "001-a", 0).events) await ag2.onEvent(e);
  assert.deepEqual(client2.calls, []);
});

test("a chave liga/desliga: desligado, o painel não toca no Jira; a escolha vai para o arquivo de estado", async () => {
  const repo = tmpRepo();
  const stateFile = join(tmpRepo(), "estado.json");
  const { painel, client } = setup(repo, { stateFile, enabled: false });
  assert.deepEqual(painel.agilistaInfo(), { available: true, enabled: false, mode: "fake", creation: false });
  const t = painel.createTask("login");
  writeJob(repo, "001-a", { status: "spec", jira: "PP-1" });
  appendEvent(repo, "001-a", "spec", "started");
  await until(() => painel.detail(t.id)!.task.jobId === "001-a");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(client.calls, []);
  painel.setAgilistaEnabled(true);
  painel.flush();
  assert.equal(readAgilistaState(stateFile).enabled, true);
  assert.equal(new Painel({ repo, model: "m", runner: new FakeRunner() }).agilistaInfo().available, false);
});

test("o painel confere o MR dos jobs em mr-open e leva o card para concluído", async () => {
  const repo = tmpRepo();
  const { painel, client, merge } = setup(repo);
  const t = painel.createTask("login");
  writeJob(repo, "001-a", { status: "spec", jira: "PP-1" });
  appendEvent(repo, "001-a", "spec", "started");
  await until(() => agilistaMsgs(painel, t.id).length === 1);
  writeJob(repo, "001-a", { status: "mr-open", jira: "PP-1", mr: MR });
  merge.forced.set(MR, "open");
  await painel.checkMerges();
  assert.equal(client.issues.get("PP-1")!.status, "Em andamento");
  merge.forced.set(MR, "merged");
  await painel.checkMerges();
  assert.equal(client.issues.get("PP-1")!.status, "Concluído");
  assert.match(agilistaMsgs(painel, t.id).at(-1)!, /Em andamento → Concluído|→ Concluído/);
});

test("replay: as ações do agilista aparecem com o JiraClient fake (spec, MR e merge)", async () => {
  const repo = tmpRepo();
  const client = new FakeJiraClient({ statuses: STATUSES });
  const merge = new FakeMergeChecker(Infinity); // só vira merged quando o teste força
  const agilista = new Agilista({ client, boards, mode: "fake", enabled: true, mergeChecker: merge, mrWaitMs: 1000, ledger: new Ledger(), readJob: (id) => readJob(repo, id) });
  const runner = new ReplayRunner({ sourceDir: FIXTURE, speed: 1_000_000, minGapMs: 1, maxGapMs: 2 });
  const painel = new Painel({ repo, model: "m", runner, pollMs: 10, mergePollMs: 20, agilista });
  const t = painel.createTask("tela de login");
  await until(() => painel.detail(t.id)!.activity === "idle");
  await until(() => agilistaMsgs(painel, t.id).length === 1);
  painel.approve(t.id);
  await until(() => painel.detail(t.id)!.activity === "idle");
  await until(() => client.issues.get("DEMO-1")?.status === "Code Review");
  merge.forced.set(JSON.parse(readFileSync(join(FIXTURE, "job.json"), "utf8")).mr, "merged");
  await until(() => client.issues.get("DEMO-1")?.status === "Concluído", 3000);
  const msgs = agilistaMsgs(painel, t.id);
  assert.ok(msgs.some((m) => m.includes("Backlog → Em andamento")));
  assert.ok(msgs.some((m) => m.includes("comentário adicionado — MR aberto: https://")));
  assert.ok(msgs.some((m) => m.includes("→ Concluído")));
  assert.equal(client.issues.get("DEMO-1")!.comments.length, 1);
});
