/**
 * Grupos exclusivos: agentes do mesmo grupo nunca rodam ao mesmo tempo (ex.: dois agentes que usam o mesmo
 * simulador). Agentes sem grupo, ou de grupos diferentes, rodam em paralelo.
 *
 * Justiça: a vaga vai para quem pediu há mais tempo (FIFO por grupo). Cada agente tem no máximo um pedido por
 * vez (a fila dele roda um job por vez); quando ele termina e já tem outro job, o novo pedido entra no FIM da fila
 * do grupo, atrás de quem já esperava. Assim ninguém fica para trás para sempre (sem starvation).
 *
 * Síncrono e sem I/O, como a RunQueue.
 */
export class ExclusiveGroups {
  private readonly holders = new Map<string, string>();
  private readonly waiters = new Map<string, Array<{ agent: string; grant: () => void }>>();

  /**
   * Pede a vaga do grupo. `grant` é chamada quando o agente passa a ter a vaga (na hora, se estiver livre).
   * Devolve true se já foi concedida.
   */
  acquire(group: string, agent: string, grant: () => void): boolean {
    if (this.holders.get(group) === agent || this.queueOf(group).some((w) => w.agent === agent)) {
      throw new Error(`o agente ${agent} já tem pedido no grupo ${group}`);
    }
    if (!this.holders.has(group)) {
      this.holders.set(group, agent);
      grant();
      return true;
    }
    this.queueOf(group).push({ agent, grant });
    return false;
  }

  /** Devolve a vaga (ou desiste do pedido que ainda espera) e passa para o próximo da fila. */
  release(group: string, agent: string): void {
    const q = this.queueOf(group);
    const i = q.findIndex((w) => w.agent === agent);
    if (i >= 0) { q.splice(i, 1); return; }
    if (this.holders.get(group) !== agent) return;
    this.holders.delete(group);
    const next = q.shift();
    if (next) {
      this.holders.set(group, next.agent);
      next.grant();
    }
  }

  holder(group: string): string | null { return this.holders.get(group) ?? null; }
  waiting(group: string): string[] { return this.queueOf(group).map((w) => w.agent); }

  private queueOf(group: string): Array<{ agent: string; grant: () => void }> {
    let q = this.waiters.get(group);
    if (!q) { q = []; this.waiters.set(group, q); }
    return q;
  }
}
