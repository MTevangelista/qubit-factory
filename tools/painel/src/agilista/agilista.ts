import type { FactoryEvent } from "../../../factory-core/src/events.js";
import type { JobState } from "../../../factory-core/src/jobs.js";
import type { Boards } from "./boards.js";
import { decideForEvent, decideForMerge, eventId, type JiraAction } from "./decide.js";
import { executeAction } from "./executor.js";
import type { JiraClient } from "./jira-client.js";
import type { MergeChecker } from "./merge.js";

export interface AgilistaLine {
  level: "action" | "warning";
  text: string;
}

/** Eventos já processados por job. Persistido no arquivo de estado do painel; é o que impede comentário repetido. */
export class Ledger {
  private readonly done = new Map<string, Set<string>>();
  constructor(initial: Record<string, string[]> = {}, private readonly onChange: () => void = () => {}) {
    for (const [job, ids] of Object.entries(initial)) if (Array.isArray(ids)) this.done.set(job, new Set(ids.filter((x) => typeof x === "string")));
  }
  has(job: string, id: string): boolean { return this.done.get(job)?.has(id) ?? false; }
  add(job: string, id: string): void {
    let s = this.done.get(job);
    if (!s) { s = new Set(); this.done.set(job, s); }
    s.add(id);
    this.onChange();
  }
  snapshot(): Record<string, string[]> {
    return Object.fromEntries([...this.done].map(([j, s]) => [j, [...s]]));
  }
}

/**
 * De onde vem um job. Com vários agentes (cada um num repositório), o id do job pode se repetir entre repositórios:
 * `ns` prefixa a chave do registro de eventos já processados (vazio para o agente `devIos`, que mantém as chaves
 * antigas), `readJob` lê o job.json do repositório certo e `onLine` entrega a linha à conversa certa.
 */
export interface AgentCtx {
  ns: string;
  readJob: (jobId: string) => JobState | null;
  onLine?: (jobId: string, line: AgilistaLine) => void;
}

export interface AgilistaOptions {
  client: JiraClient;
  boards: Boards;
  ledger: Ledger;
  mergeChecker: MergeChecker;
  /** Rótulo para a interface: "fake" (replay) ou "mcp". */
  mode: string;
  enabled: boolean;
  /** Lê o job.json no momento de decidir (a chave do card vem dele). */
  readJob: (jobId: string) => JobState | null;
  onLine?: (jobId: string, line: AgilistaLine) => void;
  /** Quanto esperar o `mr` aparecer no job.json depois do evento `mr done` (o log e o job.json não são gravados no mesmo instante). */
  mrWaitMs?: number;
}

/**
 * Agilista: reage aos eventos da fábrica e mexe no card do Jira. Não toca em código nem em git. Tudo passa por
 * uma cadeia de promessas (um efeito por vez, em ordem), e uma falha nunca sobe para quem chamou.
 */
export class Agilista {
  private chain: Promise<void> = Promise.resolve();
  private enabled: boolean;
  onLine: (jobId: string, line: AgilistaLine) => void;
  readonly mode: string;

  constructor(private readonly o: AgilistaOptions) {
    this.enabled = o.enabled;
    this.mode = o.mode;
    this.onLine = o.onLine ?? (() => {});
  }

  get isEnabled(): boolean { return this.enabled; }
  setEnabled(v: boolean): void { this.enabled = v; }
  snapshot(): Record<string, string[]> { return this.o.ledger.snapshot(); }

  /** Evento novo do events.jsonl. Resolve quando o processamento acabou (testes); o painel não espera. */
  onEvent(e: FactoryEvent, ctx?: AgentCtx): Promise<void> {
    const ns = ctx?.ns ?? "";
    const readJob = ctx?.readJob ?? this.o.readJob;
    return this.enqueue(async () => {
      if (!this.enabled) return;
      const id = eventId(e);
      if (this.o.ledger.has(ns + e.job, id)) return;
      let job = readJob(e.job);
      if (e.phase === "mr" && e.status === "done" && job && !job.mr) {
        for (let waited = 0; waited < (this.o.mrWaitMs ?? 3000) && !job.mr; waited += 200) {
          await new Promise((r) => setTimeout(r, 200));
          job = readJob(e.job) ?? job;
        }
      }
      const actions = decideForEvent(e, job);
      this.o.ledger.add(ns + e.job, id); // antes de executar: no máximo uma vez, mesmo se o painel cair no meio
      await this.run(e.job, actions, ctx);
    });
  }

  /** Job em mr-open: se o MR já foi mergeado, o card vai para concluído (uma vez só). Falha de consulta ou do Jira tenta de novo no próximo ciclo. */
  checkMerge(jobId: string, ctx?: AgentCtx): Promise<void> {
    const ns = ctx?.ns ?? "";
    return this.enqueue(async () => {
      if (!this.enabled) return;
      const job = (ctx?.readJob ?? this.o.readJob)(jobId);
      if (!job || job.status !== "mr-open" || !/^https?:\/\//i.test(job.mr)) return;
      const id = `merge|${job.mr}`;
      if (this.o.ledger.has(ns + jobId, id)) return;
      const actions = decideForMerge(job);
      if (!actions.length) return;
      if ((await this.o.mergeChecker.state(job.mr)) !== "merged") return;
      const failed = await this.run(jobId, actions, ctx);
      if (!failed) this.o.ledger.add(ns + jobId, id);
    });
  }

  /** @returns true se alguma ação falhou. */
  private async run(jobId: string, actions: JiraAction[], ctx?: AgentCtx): Promise<boolean> {
    let failed = false;
    for (const a of actions) {
      const r = await executeAction(this.o.client, a, this.o.boards);
      if (r.outcome === "warning") failed = true;
      (ctx?.onLine ?? this.onLine)(jobId, { level: r.outcome === "warning" ? "warning" : "action", text: r.text });
    }
    return failed;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn, fn).catch((e) => { console.error("[agilista]", e); });
    this.chain = next;
    return next;
  }
}
