import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, policyFor } from "../src/config.js";
import { tmpRepo } from "./helpers.js";

test("config mínima: repo obrigatório e existente, defaults para o resto", () => {
  const repo = tmpRepo();
  const c = parseConfig({ agents: { devIos: { repo } } }, { baseDir: "/base" });
  assert.equal(c.port, 4777);
  assert.equal(c.stateFile, "/base/.state/painel.json");
  assert.equal(c.devIos.repo, repo);
  assert.equal(c.devIos.model, "claude-sonnet-5-5");
});

test("config inválida é recusada com mensagem clara", () => {
  assert.throws(() => parseConfig({}), /repo é obrigatório/);
  assert.throws(() => parseConfig({ agents: { devIos: { repo: "relativo" } } }), /absoluto/);
  assert.throws(() => parseConfig({ agents: { devIos: { repo: "/nao/existe/mesmo" } } }), /não existe/);
  assert.throws(() => parseConfig({ port: 70000, agents: { devIos: { repo: tmpRepo() } } }), /port/);
  assert.throws(() => parseConfig({ agents: { devIos: { repo: tmpRepo(), pluginDirs: "x" } } }), /pluginDirs/);
  assert.throws(() => parseConfig("texto"), /objeto/);
});

test("replay dispensa o repositório real", () => {
  assert.equal(parseConfig({}, { needRepo: false }).devIos.repo, "");
});

test("policyFor usa a mesma regra de worktrees da fábrica (<repo>-factory)", () => {
  const p = policyFor({ repo: "/x/app", model: "m", pluginDirs: ["/p"], extraTools: ["t"] })("/x/app");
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
