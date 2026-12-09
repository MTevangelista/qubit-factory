/**
 * Fila de execuções do agente: um item rodando por vez (a fábrica usa o simulador, que é compartilhado).
 * Síncrona e sem I/O: quem usa passa `onStart`, que dispara o trabalho e chama `finish(id)` quando ele acaba.
 */
export class RunQueue<T extends { id: string }> {
  private current: T | null = null;
  private waiting: T[] = [];
  private pumping = false;

  constructor(private readonly onStart: (item: T) => void) {}

  get running(): T | null { return this.current; }
  get pending(): readonly T[] { return this.waiting; }

  /** Entra no fim da fila e começa na hora se ninguém roda. Devolve a posição (0 = rodando agora). */
  enqueue(item: T): number {
    if (this.current?.id === item.id || this.waiting.some((x) => x.id === item.id)) throw new Error(`item duplicado: ${item.id}`);
    this.waiting.push(item);
    this.pump();
    return this.current?.id === item.id ? 0 : this.waiting.findIndex((x) => x.id === item.id) + 1;
  }

  /** O item rodando terminou: libera a vaga e começa o próximo. Ignora ids que não estão rodando. */
  finish(id: string): void {
    if (this.current?.id !== id) return;
    this.current = null;
    this.pump();
  }

  /** Tira um item que ainda espera. Devolve false se ele não estava pendente (rodando ou desconhecido). */
  cancel(id: string): boolean {
    const i = this.waiting.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.waiting.splice(i, 1);
    return true;
  }

  private pump(): void {
    if (this.pumping) return; // onStart que termina na hora não reentra
    this.pumping = true;
    try {
      while (!this.current && this.waiting.length) {
        const next = this.waiting.shift()!;
        this.current = next;
        this.onStart(next);
      }
    } finally {
      this.pumping = false;
    }
  }
}
