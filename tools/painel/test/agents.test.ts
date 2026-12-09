import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspectAgent, readProfile } from "../src/agents.js";
import { parseConfig } from "../src/config.js";
import { Team } from "../src/team.js";
import { factoryRepo, FakeRunner, makeTeam, tmpRepo } from "./helpers.js";

const base = { model: "m", pluginDirs: [], extraTools: [] };

test("agente válido: o perfil vem do factory/config.sh do repositório (sem fixar stack no código)", () => {
  const spec = inspectAgent({ id: "ios", name: "Dev iOS", repo: factoryRepo("ios"), ...base });
  assert.equal(spec.disabledReason, undefined);
  assert.equal(spec.profile, "ios");
});

test("readProfile lê aspas duplas, simples e sem aspas, e não executa o arquivo", () => {
  const dir = tmpRepo();
  const f = join(dir, "config.sh");
  const read = (txt: string) => { writeFileSync(f, txt); return readProfile(f); };
  assert.equal(read('FACTORY_PROFILE="android"\n'), "android");
  assert.equal(read("# comentário\nexport FACTORY_PROFILE='web' # nota\n"), "web");
  assert.equal(read("FACTORY_PROFILE=python\n"), "python");
  assert.equal(read('FACTORY_PROFILE="$(rm -rf /)"\n'), "");
  assert.equal(readProfile(join(dir, "nao-existe.sh")), "");
});

test("repositório inexistente ou sem a fábrica instalada: desabilitado, com o motivo", () => {
  const gone = inspectAgent({ id: "a", name: "A", repo: "/nao/existe/mesmo", ...base });
  assert.match(gone.disabledReason!, /não existe/);
  const bare = inspectAgent({ id: "b", name: "B", repo: tmpRepo(), ...base }); // existe, mas sem factory/config.sh
  assert.match(bare.disabledReason!, /fábrica não está instalada.*factory\/config\.sh/);
  const repo = tmpRepo();
  mkdirSync(join(repo, "factory", "config.sh"), { recursive: true }); // config.sh que é pasta: ilegível, mas nunca lança
  assert.doesNotThrow(() => inspectAgent({ id: "c", name: "C", repo, ...base }));
});

test("um agente inválido sobe desabilitado e os outros sobem e trabalham normalmente", () => {
  const { team, started } = makeTeam([{ id: "ok" }, { id: "quebrado", repo: "/nao/existe/mesmo" }, { id: "semfabrica", repo: tmpRepo() }]);
  const by = Object.fromEntries(team.agents().map((a) => [a.id, a]));
  assert.equal(by.ok!.status, "idle");
  assert.equal(by.quebrado!.status, "disabled");
  assert.match(by.quebrado!.reason!, /não existe/);
  assert.equal(by.semfabrica!.status, "disabled");
  team.createTask("ok", "tarefa");
  assert.equal(started("ok"), 1);
  assert.throws(() => team.createTask("quebrado", "x"), /desabilitado.*não existe/);
  assert.throws(() => team.createTask("nao-sei", "x"), /desconhecido/);
});

test("config antiga (só agents.devIos) vira um time de um agente que funciona", () => {
  const repo = factoryRepo("ios");
  const cfg = parseConfig({ agents: { devIos: { repo } } });
  const runner = new FakeRunner();
  const team = Team.create({ agents: cfg.devs.map((d) => inspectAgent(d)), runnerFor: () => runner });
  assert.deepEqual(team.agents().map((a) => [a.id, a.name, a.status, a.profile]), [["devIos", "Dev iOS", "idle", "ios"]]);
  team.createTask("", "tela de login"); // sem agente informado: o primeiro habilitado
  assert.equal(runner.started[0]!.prompt, "/qubit tela de login");
  assert.equal(runner.started[0]!.cwd, repo);
});
