import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createPainelServer } from "../src/server.js";
import { Painel } from "../src/service.js";
import { FakeRunner, tmpRepo, writeJob, until } from "./helpers.js";

const runner = new FakeRunner();
const painel = new Painel({ repo: tmpRepo(), model: "m", runner, pollMs: 20 });
const json = { "content-type": "application/json" };
let base = "";
let server: Server;

before(async () => {
  // O servidor confere o Host com a porta: descobre uma porta livre e sobe nela.
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  server = createPainelServer(painel, { port });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

test("fluxo: cria tarefa, lista, detalha, para", async () => {
  const r = await fetch(`${base}/api/tasks`, { method: "POST", headers: json, body: JSON.stringify({ description: "tela de login" }) });
  assert.equal(r.status, 201);
  const { id } = (await r.json()) as { id: string };
  const state = (await (await fetch(`${base}/api/state`)).json()) as { running: Array<{ id: string }> };
  assert.equal(state.running[0]?.id, id);
  const d = (await (await fetch(`${base}/api/tasks/${id}`)).json()) as { actions: { stop: boolean } };
  assert.equal(d.actions.stop, true);
  assert.equal((await fetch(`${base}/api/tasks/${id}/stop`, { method: "POST", headers: json, body: "{}" })).status, 200);
  await until(() => painel.detail(id)!.activity === "idle");
});

test("Aprovar sem o job esperando devolve 400 com a razão", async () => {
  const { id } = painel.createTask("outra");
  writeJob((painel as unknown as { o: { repo: string } }).o.repo, "001-a", { status: "building" });
  await until(() => !!painel.detail(id)!.task.jobId);
  const r = await fetch(`${base}/api/tasks/${id}/approve`, { method: "POST", headers: json, body: "{}" });
  assert.equal(r.status, 400);
  assert.match(((await r.json()) as { error: string }).error, /não está esperando/);
  runner.finish(runner.started.at(-1)!.id);
});

test("defesas: Host estranho, Origin de outro site, sem JSON, id malformado", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const u = new URL(base);
    // fetch não deixa trocar o Host; o http cru deixa (é o que um ataque de DNS rebinding manda)
    httpRequest({ host: u.hostname, port: u.port, path: "/api/state", headers: { host: "evil.com" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on("error", reject).end();
  });
  assert.equal(status, 403);
  assert.equal((await fetch(`${base}/api/tasks`, { method: "POST", headers: { ...json, origin: "http://evil.com" }, body: "{}" })).status, 403);
  assert.equal((await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 415);
  assert.equal((await fetch(`${base}/api/tasks/..%2F..%2Fetc`)).status, 404);
  assert.equal((await fetch(`${base}/api/tasks`, { method: "POST", headers: json, body: "{ruim" })).status, 400);
  assert.equal((await fetch(`${base}/api/tasks`, { method: "POST", headers: json, body: JSON.stringify({ description: "approve 001-a" }) })).status, 400);
});

test("serve a interface estática com CSP", async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/../package.json`)).status, 404);
});
