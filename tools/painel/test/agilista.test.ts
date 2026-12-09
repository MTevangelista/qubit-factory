import assert from "node:assert/strict";
import { test } from "node:test";
import { Agilista, Ledger, type AgilistaLine } from "../src/agilista/agilista.js";
import type { Boards } from "../src/agilista/boards.js";
import { executeAction } from "../src/agilista/executor.js";
import { FakeJiraClient } from "../src/agilista/jira-client.js";
import { CliMergeChecker, FakeMergeChecker, parseMrUrl, type Exec } from "../src/agilista/merge.js";
import type { FactoryEvent } from "../../factory-core/src/events.js";
import type { JobState } from "../../factory-core/src/jobs.js";

const boards: Boards = { PP: { andamento: "Em andamento", review: "PP Code Review", concluido: "Concluído" } };
const STATUSES = ["Backlog", "Em andamento", "PP Code Review", "Concluído"];
const MR = "https://gitlab.example.com/g/p/-/merge_requests/7";
const ev = (phase: string, status: string, summary = "", ts = "2026-12-09T14:00:00Z"): FactoryEvent => ({ job: "001-a", phase, status, summary, ts });
const jobState = (o: Partial<JobState> = {}): JobState => ({ id: "001-a", type: "feature", title: "", status: "building", round: 1, mr: "", jira: "PP-12", branch: "", worktree: "", agentCalls: 0, lastAgent: "", gates: "", ...o });

function make(opts: { job?: Partial<JobState>; ledger?: Ledger; merge?: FakeMergeChecker; enabled?: boolean; client?: FakeJiraClient } = {}) {
  const client = opts.client ?? new FakeJiraClient({ statuses: STATUSES });
  const lines: AgilistaLine[] = [];
  const merge = opts.merge ?? new FakeMergeChecker();
  const job = jobState(opts.job);
  const ledger = opts.ledger ?? new Ledger();
  const ag = new Agilista({ client, boards, ledger, mergeChecker: merge, mode: "fake", enabled: opts.enabled ?? true, readJob: () => job, onLine: (_j, l) => lines.push(l) });
  return { client, lines, ag, ledger, job, merge };
}

test("spec started move o card; a linha do painel mostra card e transição", async () => {
  const { ag, client, lines } = make();
  await ag.onEvent(ev("spec", "started"));
  assert.equal(client.issues.get("PP-12")!.status, "Em andamento");
  assert.deepEqual(lines, [{ level: "action", text: "PP-12: Backlog → Em andamento" }]);
});

test("mr done: card para review e comentário com o link", async () => {
  const { ag, client } = make({ job: { status: "mr-open", mr: MR } });
  await ag.onEvent(ev("mr", "done"));
  const i = client.issues.get("PP-12")!;
  assert.equal(i.status, "PP Code Review");
  assert.deepEqual(i.comments, [`MR aberto: ${MR}`]);
});

test("idempotência: o mesmo evento duas vezes não repete a ação nem o comentário", async () => {
  const { ag, client } = make({ job: { status: "mr-open", mr: MR } });
  await ag.onEvent(ev("mr", "done"));
  const calls = client.calls.length;
  await ag.onEvent(ev("mr", "done"));
  assert.equal(client.calls.length, calls);
  assert.equal(client.issues.get("PP-12")!.comments.length, 1);
});

test("idempotência com reinício: o registro salvo impede reprocessar o log inteiro", async () => {
  const a = make({ job: { status: "mr-open", mr: MR } });
  for (const e of [ev("spec", "started"), ev("mr", "done")]) await a.ag.onEvent(e);
  const saved = JSON.parse(JSON.stringify(a.ledger.snapshot())) as Record<string, string[]>; // o que vai para o arquivo de estado
  const client2 = new FakeJiraClient({ statuses: STATUSES });
  const b = make({ job: { status: "mr-open", mr: MR }, ledger: new Ledger(saved), client: client2 });
  for (const e of [ev("spec", "started"), ev("mr", "done")]) await b.ag.onEvent(e); // releitura do log
  assert.deepEqual(client2.calls, []);
  assert.deepEqual(b.lines, []);
});

test("card que já está no destino: nada a fazer (sem transição nem aviso)", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  client.seed("PP-12", "Em andamento");
  const { ag, lines } = make({ client });
  await ag.onEvent(ev("spec", "started"));
  assert.deepEqual(client.calls, ["getStatus PP-12"]);
  assert.match(lines[0]!.text, /já está em "Em andamento"/);
  assert.equal(lines[0]!.level, "action");
});

test("job sem chave de card: nenhuma chamada ao Jira", async () => {
  const { ag, client, lines } = make({ job: { jira: "" } });
  await ag.onEvent(ev("spec", "started"));
  await ag.onEvent(ev("mr", "done"));
  assert.deepEqual(client.calls, []);
  assert.deepEqual(lines, []);
});

test("falha do Jira vira aviso, não lança e não repete o evento depois", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  client.failOn.add("getStatus");
  const { ag, lines } = make({ client });
  await ag.onEvent(ev("spec", "started")); // não lança
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.level, "warning");
  assert.match(lines[0]!.text, /não consegui mover/);
  assert.match(lines[0]!.text, /Dev não foi afetado/);
  client.failOn.clear();
  await ag.onEvent(ev("spec", "started")); // mesmo evento: no máximo uma vez
  assert.equal(lines.length, 1);
});

test("falha ao comentar vira aviso, mas a transição do mesmo evento acontece", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  client.failOn.add("comment");
  const { ag, lines } = make({ client, job: { status: "mr-open", mr: MR } });
  await ag.onEvent(ev("mr", "done"));
  assert.equal(client.issues.get("PP-12")!.status, "PP Code Review");
  assert.deepEqual(lines.map((l) => l.level), ["action", "warning"]);
});

test("desligado: não toca no Jira e não registra o evento (ao ligar, não reprocessa o passado)", async () => {
  const { ag, client, ledger } = make({ enabled: false });
  await ag.onEvent(ev("spec", "started"));
  assert.deepEqual(client.calls, []);
  assert.deepEqual(ledger.snapshot(), {});
});

test("board sem mapa de colunas no config: aviso, nada é movido", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  const r = await executeAction(client, { kind: "transition", key: "XX-1", stage: "andamento" }, boards);
  assert.equal(r.outcome, "warning");
  assert.deepEqual(client.calls, []);
});

test("sem transição disponível para a coluna: aviso", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const r = await executeAction(client, { kind: "transition", key: "PP-1", stage: "review" }, boards);
  assert.equal(r.outcome, "warning");
  assert.match(r.text, /não há transição/);
});

test("o nome da coluna vem do config: outro board, outros nomes", async () => {
  const client = new FakeJiraClient({ statuses: ["To Do", "Doing"] });
  const r = await executeAction(client, { kind: "transition", key: "AB-1", stage: "andamento" }, { "*": { andamento: "Doing", review: "R", concluido: "D" } });
  assert.equal(r.outcome, "done");
  assert.equal(client.issues.get("AB-1")!.status, "Doing");
});

// ---------- merge ----------

test("merge: job em mr-open com MR mergeado leva o card para concluído, uma vez só", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  client.seed("PP-12", "PP Code Review");
  const merge = new FakeMergeChecker();
  const { ag, lines } = make({ client, merge, job: { status: "mr-open", mr: MR } });
  merge.forced.set(MR, "open");
  await ag.checkMerge("001-a");
  assert.equal(client.issues.get("PP-12")!.status, "PP Code Review");
  merge.forced.set(MR, "merged");
  await ag.checkMerge("001-a");
  assert.equal(client.issues.get("PP-12")!.status, "Concluído");
  const calls = client.calls.length;
  await ag.checkMerge("001-a");
  assert.equal(client.calls.length, calls);
  assert.equal(lines.length, 1);
});

test("merge: job que não está em mr-open, sem MR ou sem chave é ignorado", async () => {
  for (const job of [{ status: "building", mr: MR }, { status: "mr-open", mr: "" }, { status: "mr-open", mr: MR, jira: "" }]) {
    const merge = new FakeMergeChecker();
    merge.forced.set(MR, "merged");
    const { ag, client } = make({ job, merge });
    await ag.checkMerge("001-a");
    assert.deepEqual(client.calls, []);
  }
});

test("merge: falha do Jira avisa e tenta de novo no próximo ciclo", async () => {
  const client = new FakeJiraClient({ statuses: STATUSES });
  client.seed("PP-12", "PP Code Review");
  client.failOn.add("transition");
  const merge = new FakeMergeChecker();
  merge.forced.set(MR, "merged");
  const { ag, lines } = make({ client, merge, job: { status: "mr-open", mr: MR } });
  await ag.checkMerge("001-a");
  assert.equal(lines[0]!.level, "warning");
  client.failOn.clear();
  await ag.checkMerge("001-a");
  assert.equal(client.issues.get("PP-12")!.status, "Concluído");
});

test("CliMergeChecker com a CLI simulada: gh e glab", async () => {
  const seen: Array<[string, string[], Record<string, string>]> = [];
  const exec = (out: string): Exec => async (f, a, e) => { seen.push([f, a, e]); return out; };
  const gh = "https://github.com/acme/app/pull/42";
  assert.equal(await new CliMergeChecker(exec('{"state":"MERGED"}')).state(gh), "merged");
  assert.deepEqual(seen[0], ["gh", ["pr", "view", gh, "--json", "state"], {}]);
  assert.equal(await new CliMergeChecker(exec('{"state":"OPEN"}')).state(gh), "open");
  assert.equal(await new CliMergeChecker(exec('{"state":"CLOSED"}')).state(gh), "closed");
  assert.equal(await new CliMergeChecker(exec('{"state":"merged"}')).state(MR), "merged");
  assert.deepEqual(seen[3], ["glab", ["api", "projects/g%2Fp/merge_requests/7"], { GITLAB_HOST: "gitlab.example.com" }]);
  assert.equal(await new CliMergeChecker(exec('{"state":"opened"}')).state(MR), "open");
});

test("CliMergeChecker: CLI ausente, saída ruim ou URL estranha viram unknown (nunca merged)", async () => {
  const boom: Exec = async () => { throw new Error("gh: command not found"); };
  assert.equal(await new CliMergeChecker(boom).state("https://github.com/acme/app/pull/42"), "unknown");
  assert.equal(await new CliMergeChecker(async () => "não é json").state(MR), "unknown");
  for (const u of ["", "ftp://x/y", "https://evil.example.com/a;rm -rf/pull/1", "https://github.com/acme/app/issues/1"]) {
    assert.equal(await new CliMergeChecker(async () => '{"state":"MERGED"}').state(u), "unknown", u);
  }
  assert.equal(parseMrUrl("https://github.com/acme/app/pull/42?x=1")!.url, "https://github.com/acme/app/pull/42");
});
