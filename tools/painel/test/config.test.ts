import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, policyFor } from "../src/config.js";
import { tmpRepo } from "./helpers.js";

test("config mínima: repo obrigatório e existente, defaults para o resto", () => {
  const repo = tmpRepo();
  const c = parseConfig({ agents: { devIos: { repo } } }, { baseDir: "/base" });
  assert.equal(c.port, 4777);
  assert.equal(c.stateFile, "/base/.state/painel.json");
  assert.equal(c.devs[0]!.repo, repo);
  assert.equal(c.devs[0]!.model, "claude-sonnet-5-5");
});

test("formato antigo (agents.devIos) é migrado na leitura para um agente `devIos`", () => {
  const repo = tmpRepo();
  const c = parseConfig({ agents: { devIos: { repo, model: "m1", pluginDirs: ["/p"], extraTools: ["t"] } } });
  assert.deepEqual(c.devs, [{ id: "devIos", name: "Dev iOS", repo, model: "m1", pluginDirs: ["/p"], extraTools: ["t"] }]);
  assert.equal(c.coordinator.model, "claude-haiku-5-5");
});

test("formato novo: lista de agentes com nome, grupo exclusivo e defaults", () => {
  const a = tmpRepo(), b = tmpRepo();
  const c = parseConfig({ agents: { devs: [
    { id: "ios", name: "Dev iOS", repo: a, exclusiveGroup: "ios-simulator" },
    { id: "backend", repo: b, model: "m2" },
  ], coordinator: { model: "barato" } } });
  assert.deepEqual(c.devs.map((d) => [d.id, d.name, d.exclusiveGroup, d.model]), [["ios", "Dev iOS", "ios-simulator", "claude-sonnet-5-5"], ["backend", "backend", undefined, "m2"]]);
  assert.equal(c.coordinator.model, "barato");
});

test("agentes: id repetido, os dois formatos juntos e campos inválidos são recusados", () => {
  const repo = tmpRepo();
  const bad = (devs: unknown, re: RegExp) => assert.throws(() => parseConfig({ agents: { devs } }), re);
  bad([{ id: "a", repo }, { id: "a", repo }], /repetido/);
  bad([{ id: "a b", repo }], /id inválido/);
  bad([{ id: "a", repo: "relativo" }], /absoluto/);
  bad([{ id: "a", repo, exclusiveGroup: "x y" }], /exclusiveGroup/);
  bad([{ id: "a" }], /repo é obrigatório/);
  bad("x", /lista/);
  assert.throws(() => parseConfig({ agents: { devs: [{ id: "a", repo }], devIos: { repo } } }), /não os dois/);
});

test("repositório inexistente não derruba a config: o agente é desabilitado na inicialização (agents.test.ts)", () => {
  assert.doesNotThrow(() => parseConfig({ agents: { devIos: { repo: "/nao/existe/mesmo" } } }));
});

test("config inválida é recusada com mensagem clara", () => {
  assert.throws(() => parseConfig({}), /repo é obrigatório/);
  assert.throws(() => parseConfig({ agents: { devIos: { repo: "relativo" } } }), /absoluto/);
  assert.throws(() => parseConfig({ port: 70000, agents: { devIos: { repo: tmpRepo() } } }), /port/);
  assert.throws(() => parseConfig({ agents: { devIos: { repo: tmpRepo(), pluginDirs: "x" } } }), /pluginDirs/);
  assert.throws(() => parseConfig("texto"), /objeto/);
});

test("replay dispensa o repositório real", () => {
  assert.equal(parseConfig({}, { needRepo: false }).devs.length, 0);
});

test("policyFor usa a mesma regra de worktrees da fábrica (<repo>-factory)", () => {
  const p = policyFor({ pluginDirs: ["/p"], extraTools: ["t"] })("/x/app");
  assert.deepEqual(p, { repo: "/x/app", worktreeRoot: "/x/app-factory", pluginDirs: ["/p"], extraTools: ["t"] });
});

test("agilista: defaults (desligado, modelo barato, mcp) e mapa de colunas por board", () => {
  const boards = { PP: { andamento: "Em andamento", review: "PP Code Review", concluido: "Concluído" } };
  const c = parseConfig({ agents: { devIos: { repo: tmpRepo() }, agilista: { boards } } });
  assert.equal(c.agilista!.enabled, false);
  assert.equal(c.agilista!.client, "mcp");
  assert.equal(c.agilista!.model, "claude-haiku-5-5");
  assert.equal(c.agilista!.mergePollMs, 60_000);
  assert.deepEqual(c.agilista!.boards, boards);
  assert.equal(parseConfig({ agents: { devIos: { repo: tmpRepo() } } }).agilista, undefined);
});

test("agilista: config inválida é recusada", () => {
  const dev = { repo: tmpRepo() };
  const ok = { andamento: "a", review: "b", concluido: "c" };
  const bad = (agilista: unknown, re: RegExp) => assert.throws(() => parseConfig({ agents: { devIos: dev, agilista } }), re);
  bad({}, /boards/);
  bad({ boards: { PP: { andamento: "a", review: "b" } } }, /concluido/);
  bad({ boards: { "pp-1": ok } }, /chave de projeto/);
  bad({ boards: { PP: ok }, client: "rest" }, /client/);
  bad({ boards: { PP: ok }, mergePollMs: 10 }, /mergePollMs/);
  bad({ boards: { PP: ok }, enabled: "sim" }, /enabled/);
  assert.equal(parseConfig({ agents: { devIos: dev, agilista: { boards: { "*": ok }, cloudId: "" } } }).agilista!.cloudId, undefined);
});
