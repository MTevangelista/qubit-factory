import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const painel = new Painel({ repo, model: cfg.devIos.model, runner, ...(stateFile ? { stateFile } : {}) });
const server = createPainelServer(painel, { port: cfg.port, replay });
server.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Painel no ar: http://127.0.0.1:${cfg.port}${replay ? " (modo replay)" : ""}`);
  if (!replay) console.log(`Dev iOS · repo: ${repo} · modelo: ${cfg.devIos.model}`);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { painel.flush(); server.close(); process.exit(0); });
}
