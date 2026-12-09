import { execFile } from "node:child_process";

export type MrState = "merged" | "open" | "closed" | "unknown";

export interface MergeChecker {
  state(mrUrl: string): Promise<MrState>;
}

/** Executa um programa sem shell e devolve o stdout. Injetável nos testes. */
export type Exec = (file: string, args: string[], env: Record<string, string>) => Promise<string>;

export const defaultExec: Exec = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: { ...process.env, ...env }, timeout: 20_000, maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

/** URL do MR -> como consultá-lo. GitHub (`/pull/N`) usa `gh`; GitLab (`/-/merge_requests/N`) usa `glab api`. */
export function parseMrUrl(raw: string): { host: "github" | "gitlab"; url: string; hostname: string; project: string; iid: string } | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const gh = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/.exec(u.pathname);
  if (gh) return { host: "github", url: u.origin + u.pathname, hostname: u.hostname, project: gh[1]!, iid: gh[2]! };
  const gl = /^\/((?:[\w.-]+\/)+[\w.-]+)\/-\/merge_requests\/(\d+)\/?$/.exec(u.pathname);
  if (gl) return { host: "gitlab", url: u.origin + u.pathname, hostname: u.hostname, project: gl[1]!, iid: gl[2]! };
  return null;
}

/** Consulta o estado do MR com a CLI do host já autenticada na máquina (`gh` ou `glab`). */
export class CliMergeChecker implements MergeChecker {
  constructor(private readonly exec: Exec = defaultExec) {}

  async state(mrUrl: string): Promise<MrState> {
    const mr = parseMrUrl(mrUrl);
    if (!mr) return "unknown";
    try {
      if (mr.host === "github") {
        const out = await this.exec("gh", ["pr", "view", mr.url, "--json", "state"], {});
        const s = String((JSON.parse(out) as { state?: unknown }).state ?? "").toUpperCase();
        return s === "MERGED" ? "merged" : s === "OPEN" ? "open" : s === "CLOSED" ? "closed" : "unknown";
      }
      const out = await this.exec("glab", ["api", `projects/${encodeURIComponent(mr.project)}/merge_requests/${mr.iid}`], { GITLAB_HOST: mr.hostname });
      const s = String((JSON.parse(out) as { state?: unknown }).state ?? "").toLowerCase();
      return s === "merged" ? "merged" : s === "opened" ? "open" : s === "closed" ? "closed" : "unknown";
    } catch {
      return "unknown"; // CLI ausente, sem login, sem rede: tenta de novo no próximo ciclo
    }
  }
}

/** Para o replay: o MR "é mergeado" `afterMs` depois da primeira consulta. */
export class FakeMergeChecker implements MergeChecker {
  private firstSeen = new Map<string, number>();
  readonly forced = new Map<string, MrState>();
  constructor(private readonly afterMs = 0, private readonly now: () => number = Date.now) {}
  async state(mrUrl: string): Promise<MrState> {
    const f = this.forced.get(mrUrl);
    if (f) return f;
    const t0 = this.firstSeen.get(mrUrl) ?? this.now();
    this.firstSeen.set(mrUrl, t0);
    return this.now() - t0 >= this.afterMs ? "merged" : "open";
  }
}
