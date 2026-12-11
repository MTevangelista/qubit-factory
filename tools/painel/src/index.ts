import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agilista, Ledger } from "./agilista/agilista.js";
import { FakeJiraClient } from "./agilista/jira-client.js";
import { CliMergeChecker, FakeMergeChecker } from "./agilista/merge.js";
import { createMcpJiraClient } from "./agilista/mcp-jira-client.js";
import { readAgilistaState, readInitiativesState } from "./agilista/state.js";
import { CannedDrafter, createDraftRunner, RunnerDrafter } from "./agilista/drafter.js";
import { Initiatives } from "./agilista/initiatives.js";
import { inspectAgent, type AgentSpec } from "./agents.js";
import { ClaudeCodeRunner } from "./claude-code-runner.js";
import { loadConfig, policyFor, ROOT } from "./config.js";
import { CannedPlanner, createPlanRunner, RunnerPlanner } from "./coordinator/planner.js";
import { ReplayRunner } from "./replay-runner.js";
import { createPainelServer } from "./server.js";
import { Team } from "./team.js";

// Uso: `npm start` (Claude Code) | `npm run replay [-- <job-id>] [--speed N]` (demonstração, sem rodar job real)
const argv = process.argv.slice(2);
const replayAt = argv.indexOf("--replay");
const replay = replayAt >= 0;
const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const next = argv[replayAt + 1];
const replayId = replay && next && !next.startsWith("--") ? next : undefined;

const cfg = loadConfig(undefined, !replay);
const stateFile: string | undefined = replay ? undefined : cfg.stateFile;

let specs: AgentSpec[];
let runnerFor: (spec: AgentSpec) => ClaudeCodeRunner | ReplayRunner;
if (replay) {
  // Demonstração: três agentes simulados (backend, Android e iOS), cada um num repositório temporário com a fábrica
  // "instalada" (só o factory/config.sh, de onde sai o perfil), Android e iOS no mesmo grupo exclusivo (o emulador).
  // Fonte do replay: o fixture do painel (ou um job terminado de um repositório configurado).
  const fromRepo = replayId && cfg.devs[0]?.repo ? join(cfg.devs[0].repo, "factory", "jobs", replayId) : "";
  const source = resolve(fromRepo && existsSync(join(fromRepo, "events.jsonl")) ? fromRepo : join(ROOT, "fixtures", "jobs", replayId ?? "001-exemplo-login"));
  if (!existsSync(join(source, "events.jsonl"))) throw new Error(`Job de replay não encontrado: ${replayId ?? "001-exemplo-login"}`);
  const speed = Number(flag("--speed")) || 20;
  const root = mkdtempSync(join(tmpdir(), "painel-replay-")); // o replay grava aqui, nunca num repositório real
  const demo: Array<[id: string, name: string, profile: string, group?: string]> = [
    ["backend", "Dev Backend", "python"], ["android", "Dev Android", "android", "emulador"], ["ios", "Dev iOS", "ios", "emulador"],
  ];
  specs = demo.map(([id, name, profile, group]) => {
    const repo = join(root, id);
    mkdirSync(join(repo, "factory"), { recursive: true });
    writeFileSync(join(repo, "factory", "config.sh"), `FACTORY_PROFILE="${profile}"\n`);
    return inspectAgent({ id, name, repo, model: "replay", pluginDirs: [], extraTools: [], ...(group ? { exclusiveGroup: group } : {}) });
  });
  const runners = new Map(specs.map((s) => [s.id, new ReplayRunner({ sourceDir: source, speed })]));
  runnerFor = (s) => runners.get(s.id)!;
  console.log(`Replay (fonte: ${source}). Agentes simulados: ${specs.map((s) => s.name).join(", ")}. Escrevendo em ${root}`);
} else {
  specs = cfg.devs.map(inspectAgent);
  runnerFor = (s) => new ClaudeCodeRunner({ policyFor: policyFor(s) });
}
const enabled = specs.filter((s) => !s.disabledReason);

// Agilista: no replay usa SEMPRE o Jira simulado (nunca toca o Jira real), com um mapa de colunas de demonstração
// quando o config não tem um, e um MR que "é mergeado" alguns segundos depois de aparecer.
let team: Team | undefined;
let agilista: Agilista | undefined;
let mergePollMs = 60_000;
const demoCreation = { project: "DEMO", storyType: "Story", subtaskType: "Sub-task", draftModel: "" };
const ac = cfg.agilista ?? (replay ? { enabled: true, client: "fake" as const, model: "", mergePollMs: 3_000, boards: { "*": { andamento: "Em andamento", review: "Code Review", concluido: "Concluído" } }, creation: demoCreation } : undefined);
let initiatives: Initiatives | undefined;
if (ac) {
  const saved = readAgilistaState(stateFile);
  const fake = replay || ac.client === "fake";
  const stages = Object.values(ac.boards).flatMap((b) => [b.andamento, b.review, b.concluido]);
  const client = fake
    ? new FakeJiraClient({ statuses: [...new Set(["Backlog", ...stages])], initialStatus: "Backlog" })
    : createMcpJiraClient({ model: ac.model, ...(ac.cloudId ? { cloudId: ac.cloudId } : {}), ...(ac.mcpServers ? { mcpServers: ac.mcpServers } : {}), ...(ac.creation ? { allowedProjects: [ac.creation.project] } : {}) });
  if (ac.creation) {
    const agents = enabled.map((s) => ({ id: s.id, label: s.name }));
    initiatives = new Initiatives({
      client, agents,
      target: { project: ac.creation.project, storyType: ac.creation.storyType, subtaskType: ac.creation.subtaskType },
      drafter: replay ? new CannedDrafter(agents.map((a) => a.id)) : new RunnerDrafter(createDraftRunner(), { model: ac.creation.draftModel, agents }),
      initial: readInitiativesState(stateFile),
    });
  }
  mergePollMs = ac.mergePollMs;
  agilista = new Agilista({
    client, boards: ac.boards, mode: fake ? "fake" : "mcp",
    enabled: replay ? true : saved.enabled ?? ac.enabled,
    ledger: new Ledger(saved.processed, () => team?.changed()),
    mergeChecker: fake ? new FakeMergeChecker(replay ? 4_000 : 0) : new CliMergeChecker(),
    readJob: () => null, // cada painel de agente passa o seu próprio contexto (repositório e chave do registro)
  });
}
team = Team.create({
  agents: specs, runnerFor,
  planner: replay ? new CannedPlanner() : new RunnerPlanner(createPlanRunner(), { model: cfg.coordinator.model }),
  ...(stateFile ? { stateFile } : {}),
  ...(agilista ? { agilista, mergePollMs } : {}),
  ...(initiatives ? { initiatives } : {}),
  ...(replay ? { pollMs: 300 } : {}),
});
const server = createPainelServer(team, { port: cfg.port, replay });
server.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Painel no ar: http://127.0.0.1:${cfg.port}${replay ? " (modo replay)" : ""}`);
  if (initiatives) console.log("Criação de cards: ligada (sempre com a sua aprovação)");
  if (agilista) console.log(`Agilista: ${agilista.isEnabled ? "ligado" : "desligado"} (${agilista.mode}${cfg.agilista ? "" : ", config de demonstração"})`);
  console.log("Coordenador: ligado (distribui iniciativas, sempre com a sua aprovação)");
  for (const s of specs) {
    console.log(s.disabledReason
      ? `Agente ${s.name} DESABILITADO: ${s.disabledReason}`
      : `Agente ${s.name} · repo: ${s.repo} · perfil: ${s.profile || "?"} · modelo: ${s.model}${s.exclusiveGroup ? ` · grupo exclusivo: ${s.exclusiveGroup}` : ""}`);
  }
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { team?.flush(); server.close(); process.exit(0); });
}
