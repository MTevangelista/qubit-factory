import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createPainelServer } from "../src/server.js";
import { Painel } from "../src/service.js";
import { appendEvent, FakeRunner, tmpRepo, until, writeJob } from "./helpers.js";

// Dashboard e escritório servidos pelo painel em /f/<agente>/, com Aprovar/Ajustar pela fila e Limpar pelo script.
const runner = new FakeRunner();
const repo = tmpRepo();
// Plugin falso: o script de limpeza só registra os argumentos e responde DONE.
const home = tmpRepo();
mkdirSync(join(home, "scripts"), { recursive: true });
const script = join(home, "scripts", "factory-cleanup-finish.sh");
writeFileSync(script, `#!/usr/bin/env bash\necho "$@" > "${home}/args.txt"\necho "CLEANUP: DONE"\necho "- worktree removido"\n`);
chmodSync(script, 0o755);
const painel = new Painel({ repo, model: "m", runner, pollMs: 20, factoryHome: home });
const json = { "content-type": "application/json" };
let base = "";
let server: Server;
const post = (body: unknown, headers: Record<string, string> = json) =>
  fetch(`${base}/f/devIos/api/action`, { method: "POST", headers, body: JSON.stringify(body) });

before(async () => {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  server = createPainelServer(painel, { port });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test("serve as páginas da fábrica (do template) e os dados do repositório do agente", async () => {
  writeJob(repo, "001-pagina", { status: "building", title: "Página" });
  const page = await fetch(`${base}/f/devIos/office.html`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /factory-inbox\.js/);
  assert.match(page.headers.get("content-security-policy") ?? "", /connect-src 'self'/);
  assert.equal((await fetch(`${base}/f/devIos/factory-inbox.js`)).status, 200);
  const list = await (await fetch(`${base}/f/devIos/jobs/`)).text();
  assert.match(list, /href="001-pagina\/"/);
  const job = (await (await fetch(`${base}/f/devIos/jobs/001-pagina/job.json`)).json()) as { title: string };
  assert.equal(job.title, "Página");
  const r = await fetch(`${base}/f/devIos/`, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/f/devIos/dashboard.html");
});

test("defesas das rotas /f: agente desconhecido, ../, arquivo de tipo não servido, Origin de outro site", async () => {
  assert.equal((await fetch(`${base}/f/outro/dashboard.html`)).status, 404);
  assert.equal((await fetch(`${base}/f/devIos/jobs/..%2F..%2Fpackage.json`)).status, 404);
  // ".." codificado é normalizado pela URL antes da rota: sair de jobs/ cai fora de /f/<agente>/
  assert.equal((await fetch(`${base}/f/devIos/jobs/%2E%2E/%2E%2E/%2E%2E/package.json`, { redirect: "manual" })).status, 404);
  writeFileSync(join(repo, "factory", "jobs", "001-pagina", "segredo.sh"), "echo x");
  assert.equal((await fetch(`${base}/f/devIos/jobs/001-pagina/segredo.sh`)).status, 404);
  assert.equal((await post({ job: "001-pagina", action: "approve" }, { ...json, origin: "http://evil.com" })).status, 403);
  assert.equal((await post({ job: "001-pagina", action: "approve" }, { "content-type": "text/plain" })).status, 415);
});

test("health diz que é o painel e quais ações valem em cada status", async () => {
  const h = (await (await fetch(`${base}/f/devIos/api/health`)).json()) as { painel: boolean; allowed: Record<string, string[]> };
  assert.equal(h.painel, true);
  assert.deepEqual(h.allowed.cleanup, ["mr-open"]);
  assert.deepEqual(h.allowed.approve, ["approving", "needs-human"]);
});

test("Aprovar de um job feito fora do painel: adota numa tarefa e entra na fila do agente", async () => {
  writeJob(repo, "002-fora", { status: "approving", title: "Feito no terminal" });
  appendEvent(repo, "002-fora", "approve", "waiting", "APPROVE");
  const r = await post({ job: "002-fora", action: "approve" });
  assert.equal(r.status, 202);
  const body = (await r.json()) as { taskId: string; action: string; running: boolean };
  assert.equal(body.action, "approve");
  assert.equal(body.running, true);
  const d = painel.detail(body.taskId)!;
  assert.equal(d.task.jobId, "002-fora");
  assert.equal(d.task.title, "Feito no terminal");
  assert.equal(d.task.events.length, 1); // a linha do tempo que já existia vem junto
  await until(() => runner.started.some((s) => s.prompt.includes("/qubit approve 002-fora")));
  // segundo clique com a execução em andamento: recusa (sem aprovar duas vezes)
  assert.equal((await post({ job: "002-fora", action: "approve" })).status, 400);
  const acts = (await (await fetch(`${base}/f/devIos/api/actions`)).json()) as { actions: Record<string, { log: string; running: boolean }> };
  assert.equal(acts.actions["002-fora"]?.running, true);
  assert.equal(acts.actions["002-fora"]?.log, `/?agent=devIos&task=${body.taskId}`);
  runner.finish(runner.started.at(-1)!.id);
  await until(() => painel.jobActions()["002-fora"]?.exit === 0);
});

test("Ajustar reusa a tarefa do job e exige nota; status errado é recusado", async () => {
  writeJob(repo, "002-fora", { status: "needs-human", title: "Feito no terminal" });
  assert.equal((await post({ job: "002-fora", action: "rework", note: "" })).status, 400);
  const r = (await (await post({ job: "002-fora", action: "rework", note: "trocar o texto do erro" })).json()) as { taskId: string };
  assert.equal(painel.allTasks().filter((t) => t.jobId === "002-fora").length, 1);
  await until(() => runner.started.some((s) => s.prompt.includes("/qubit rework 002-fora") && s.prompt.includes("trocar o texto do erro")));
  runner.finish(runner.started.at(-1)!.id);
  await until(() => painel.detail(r.taskId)!.activity === "idle");
  writeJob(repo, "003-rodando", { status: "building" });
  const bad = await post({ job: "003-rodando", action: "approve" });
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /building/);
  assert.equal((await post({ job: "../x", action: "approve" })).status, 400);
  assert.equal((await post({ job: "999-nao-existe", action: "approve" })).status, 400);
});

test("Limpar: só em mr-open, roda o script de limpeza com o repositório e o job, e mostra o resultado", async () => {
  writeJob(repo, "004-mr", { status: "approving" });
  assert.equal((await post({ job: "004-mr", action: "cleanup" })).status, 400);
  writeJob(repo, "004-mr", { status: "mr-open", branch: "feat/004-mr" });
  const r = await post({ job: "004-mr", action: "cleanup" });
  assert.equal(r.status, 202);
  await until(() => painel.jobActions()["004-mr"]?.running === false);
  const a = painel.jobActions()["004-mr"]!;
  assert.equal(a.action, "cleanup");
  assert.equal(a.exit, 0);
  assert.equal(a.result, "CLEANUP: DONE");
  assert.equal(a.log, "jobs/004-mr/cleanup.md");
  assert.equal(readFileSync(join(home, "args.txt"), "utf8").trim(), `${repo} 004-mr`);
});
