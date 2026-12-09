import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RunRecord {
  id: string;
  channel: string;
  threadTs: string;
  kind: "job" | "approve" | "rework";
  jobId?: string;
  startedAt: string;
}

/** Execuções em andamento, em disco, para o bot retomar as threads depois de reiniciar. */
export class RunStore {
  constructor(private readonly path: string) {}

  list(): RunRecord[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((r): r is RunRecord =>
        typeof r === "object" && r !== null &&
        typeof (r as RunRecord).id === "string" && typeof (r as RunRecord).channel === "string" &&
        typeof (r as RunRecord).threadTs === "string");
    } catch {
      return [];
    }
  }

  private save(all: RunRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path); // atômico: nunca fica meio escrito
  }

  add(rec: RunRecord): void {
    this.save([...this.list().filter((r) => r.id !== rec.id), rec]);
  }

  setJob(id: string, jobId: string): void {
    this.save(this.list().map((r) => (r.id === id ? { ...r, jobId } : r)));
  }

  remove(id: string): void {
    this.save(this.list().filter((r) => r.id !== id));
  }
}
