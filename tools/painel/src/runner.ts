/**
 * Interface de runner: o painel fala só com isto, nunca com um provedor. Hoje só existe o adaptador do Claude
 * Code (claude-code-runner.ts) e o de replay (replay-runner.ts, para demonstração). Outros provedores ficam
 * para fases futuras.
 */

/** Atividade de um agente, já normalizada (nada do provedor vaza para fora do adaptador). */
export type ActivityEvent =
  | { type: "text"; text: string }
  | { type: "tool"; tool: string; summary: string }
  | { type: "status"; text: string }
  /** Fim de um turno. `stopped` = parado pela pessoa. */
  | { type: "result"; ok: boolean; text: string; stopped?: boolean; costUsd?: number }
  | { type: "error"; message: string };

export const isTerminal = (e: ActivityEvent): boolean => e.type === "result" || e.type === "error";

export type RunId = string;

export interface AgentRunner {
  /** Começa a rodar `tarefa` (prompt enviado como está) no `cwd`. Devolve na hora; a atividade vem de `events`. */
  start(papel: string, tarefa: string, cwd: string, modelo?: string): RunId;
  /**
   * Stream da atividade. Entrega o que já aconteceu a partir de `from` (índice) e depois acompanha ao vivo,
   * até o fim do turno atual (evento `result` ou `error`).
   */
  events(id: RunId, from?: number): AsyncIterable<ActivityEvent>;
  /** Interrompe o turno em andamento. Sem efeito se já terminou. */
  stop(id: RunId): void;
  /** Novo turno na mesma sessão (o agente lembra do contexto). Depois, `events(id, from)` acompanha. */
  resume(id: RunId, mensagem: string): void;
}

/** Buffer de eventos com iteração assíncrona: base comum dos adaptadores. */
export class Feed {
  readonly events: ActivityEvent[] = [];
  private waiters: Array<() => void> = [];

  push(e: ActivityEvent): void {
    this.events.push(e);
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** O turno em andamento já emitiu o evento final? */
  get settled(): boolean {
    const last = this.events[this.events.length - 1];
    return last ? isTerminal(last) : false;
  }

  async *iterate(from = 0): AsyncGenerator<ActivityEvent> {
    let i = Math.max(0, from);
    for (;;) {
      if (i < this.events.length) {
        const ev = this.events[i++]!;
        yield ev;
        if (isTerminal(ev)) return;
      } else {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    }
  }
}
