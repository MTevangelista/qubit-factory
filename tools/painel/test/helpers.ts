import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Feed, type ActivityEvent, type AgentRunner, type RunId } from "../src/runner.js";

export const tmpRepo = () => mkdtempSync(join(tmpdir(), "painel-test-"));

export function writeJob(repo: string, id: string, job: Record<string, unknown>): void {
  const dir = join(repo, "factory", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify({ id, ...job }));
}

export function appendEvent(repo: string, id: string, phase: string, status: string, summary = ""): void {
  const dir = join(repo, "factory", "jobs", id);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ job: id, phase, status, summary, ts: "2026-12-09T14:00:00Z" })}\n`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout esperando a condição");
    await sleep(5);
  }
}

/** Runner de mentira: cada start fica pendente até o teste chamar `finish`. */
export class FakeRunner implements AgentRunner {
  readonly started: Array<{ id: RunId; prompt: string; cwd: string; model?: string }> = [];
  readonly stopped: RunId[] = [];
  private feeds = new Map<RunId, Feed>();
  private n = 0;
  start(_papel: string, tarefa: string, cwd: string, modelo?: string): RunId {
    const id = `r${++this.n}`;
    this.feeds.set(id, new Feed());
    this.started.push({ id, prompt: tarefa, cwd, ...(modelo ? { model: modelo } : {}) });
    return id;
  }
  events(id: RunId, from = 0): AsyncIterable<ActivityEvent> { return this.feeds.get(id)!.iterate(from); }
  stop(id: RunId): void {
    this.stopped.push(id);
    this.emit(id, { type: "result", ok: false, text: "Parado pela pessoa.", stopped: true });
  }
  resume(): void { throw new Error("não usado"); }
  emit(id: RunId, ev: ActivityEvent): void { this.feeds.get(id)!.push(ev); }
  finish(id: RunId, ok = true): void { this.emit(id, { type: "result", ok, text: ok ? "pronto" : "falhou" }); }
}

export const draft = () => ({
  story: { title: "Login com biometria", description: "Permitir entrar com Face ID.", acceptanceCriteria: ["Face ID autentica", "Falha cai na senha"] },
  subtasks: [
    { agent: "devIos", title: "Tela de biometria no app", description: "Implementar a tela." },
    { agent: "devIos", title: "Fallback para senha", description: "Cair na senha quando falhar." },
  ],
});

// ---------- fase 4: vários agentes ----------
import { mkdirSync as mkdirSyncP4, writeFileSync as writeFileSyncP4 } from "node:fs";
import { inspectAgent, type AgentSpec } from "../src/agents.js";
import { Team, type TeamOptions } from "../src/team.js";

/** Repositório de teste com a fábrica "instalada" (só o factory/config.sh, de onde sai o perfil). */
export function factoryRepo(profile = "generic"): string {
  const repo = tmpRepo();
  mkdirSyncP4(join(repo, "factory"), { recursive: true });
  writeFileSyncP4(join(repo, "factory", "config.sh"), `FACTORY_PROFILE="${profile}"\n`);
  return repo;
}

export interface TeamAgent { id: string; name?: string; group?: string; profile?: string; repo?: string }

/** Time de teste: um FakeRunner e um repositório por agente. */
export function makeTeam(agents: TeamAgent[], extra: Partial<TeamOptions> = {}) {
  const runners = new Map<string, FakeRunner>();
  const specs: AgentSpec[] = agents.map((a) => inspectAgent({
    id: a.id, name: a.name ?? a.id, repo: a.repo ?? factoryRepo(a.profile), model: "m", pluginDirs: [], extraTools: [],
    ...(a.group ? { exclusiveGroup: a.group } : {}),
  }));
  const team = Team.create({ agents: specs, runnerFor: (s) => { const r = new FakeRunner(); runners.set(s.id, r); return r; }, pollMs: 15, ...extra });
  const repo = (id: string) => specs.find((s) => s.id === id)!.repo;
  const started = (id: string) => runners.get(id)?.started.length ?? 0;
  return { team, runners, specs, repo, started };
}
