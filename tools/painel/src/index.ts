import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agilista, Ledger } from "./agilista/agilista.js";
import { FakeJiraClient } from "./agilista/jira-client.js";
import { CliMergeChecker, FakeMergeChecker } from "./agilista/merge.js";
import { createMcpJiraClient } from "./agilista/mcp-jira-client.js";
import { readAgilistaState, readInitiativesState } from "./agilista/state.js";
import { CannedDrafter, createDraftRunner, RunnerDrafter } from "./agilista/drafter.js";
import { Initiatives } from "./agilista/initiatives.js";
import { readJob } from "../../factory-core/src/jobs.js";
import { ClaudeCodeRunner } from "./claude-code-runner.js";
import { loadConfig, policyFor, ROOT } from "./config.js";
import { ReplayRunner } from "./replay-runner.js";
import { createPainelServer } from "./server.js";
import { Painel } from "./service.js";

// Uso: `npm start` (Claude Code) | `npm run replay [-- <job-id>] [--speed N]` (demonstração, sem rodar job real)
const argv = process.argv.slice(2);
const replayAt = argv.indexOf("--replay");
const replay = replayAt >= 0;
const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const next = argv[replayAt + 1];
const replayId = replay && next && !next.startsWith("--") ? next : undefined;

const cfg = loadConfig(undefined, !replay);

let runner;
let repo = cfg.devIos.repo;
let stateFile: string | undefined = cfg.stateFile;
if (replay) {
  // Fonte: um job terminado em <repo>/factory/jobs/<id> (se o repo estiver configurado) ou o fixture do painel.
  const fromRepo = replayId && cfg.devIos.repo ? join(cfg.devIos.repo, "factory", "jobs", replayId) : "";
  const source = fromRepo && existsSync(join(fromRepo, "events.jsonl")) ? fromRepo : join(ROOT, "fixtures", "jobs", replayId ?? "001-exemplo-login");
  if (!existsSync(join(source, "events.jsonl"))) throw new Error(`Job de replay não encontrado: ${replayId ?? "001-exemplo-login"}`);
  repo = mkdtempSync(join(tmpdir(), "painel-replay-")); // o replay grava aqui, nunca no repositório real
  stateFile = undefined;
  runner = new ReplayRunner({ sourceDir: resolve(source), speed: Number(flag("--speed")) || 20 });
  console.log(`Replay do job ${runner.jobId} (fonte: ${source}). Escrevendo em ${repo}`);
} else {
  runner = new ClaudeCodeRunner({ policyFor: policyFor(cfg.devIos) });
}

// Agilista: no replay usa SEMPRE o Jira simulado (nunca toca o Jira real), com um mapa de colunas de demonstração
// quando o config não tem um, e um MR que "é mergeado" alguns segundos depois de aparecer.
let painel: Painel | undefined;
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
    const agents = [{ id: "devIos", label: "Dev iOS" }];
    initiatives = new Initiatives({
      client, agents,
      target: { project: ac.creation.project, storyType: ac.creation.storyType, subtaskType: ac.creation.subtaskType },
      drafter: replay ? new CannedDrafter("devIos") : new RunnerDrafter(createDraftRunner(), { model: ac.creation.draftModel, agents }),
      initial: readInitiativesState(stateFile),
    });
  }
  mergePollMs = ac.mergePollMs;
  agilista = new Agilista({
    client, boards: ac.boards, mode: fake ? "fake" : "mcp",
    enabled: replay ? true : saved.enabled ?? ac.enabled,
    ledger: new Ledger(saved.processed, () => painel?.changed()),
    mergeChecker: fake ? new FakeMergeChecker(replay ? 4_000 : 0) : new CliMergeChecker(),
    readJob: (id) => readJob(repo, id),
  });
}
painel = new Painel({ repo, model: cfg.devIos.model, runner, ...(stateFile ? { stateFile } : {}), ...(agilista ? { agilista, mergePollMs } : {}), ...(initiatives ? { initiatives } : {}) });
const server = createPainelServer(painel, { port: cfg.port, replay });
server.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Painel no ar: http://127.0.0.1:${cfg.port}${replay ? " (modo replay)" : ""}`);
  if (initiatives) console.log("Criação de cards: ligada (sempre com a sua aprovação)");
  if (agilista) console.log(`Agilista: ${agilista.isEnabled ? "ligado" : "desligado"} (${agilista.mode}${cfg.agilista ? "" : ", config de demonstração"})`);
  if (!replay) console.log(`Dev iOS · repo: ${repo} · modelo: ${cfg.devIos.model}`);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { painel.flush(); server.close(); process.exit(0); });
}
