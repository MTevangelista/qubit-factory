import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { isValidJobId } from "./mention.js";

const run = promisify(execFile);

export type PushResult =
  | { kind: "pushed"; commits: number }
  | { kind: "up-to-date" }
  | { kind: "skipped"; reason: string }
  | { kind: "error"; message: string };

/** `feat|fix|refactor/<job-id>`: exatamente a branch do job, nunca a base. */
export function isJobBranch(branch: string, jobId: string): boolean {
  return isValidJobId(jobId) && new RegExp(`^(feat|fix|refactor)/${jobId}$`).test(branch);
}

async function git(wt: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", wt, ...args], { timeout: 60_000 });
  return stdout.trim();
}

/**
 * Publica os commits do job no remoto. Existe porque o `.claude/settings.json` do projeto nega
 * `Bash(git push:*)` ao agente (a regra de deny vence qualquer allow), e o builder publica com
 * `git push origin <branch>`. Aqui quem faz o push é o bot, com as mesmas garantias da guarda da
 * fábrica: só a branch do job (conferida contra o job-id), só avanço (nunca force), sem shell.
 */
export async function syncJobBranch(jobId: string, branch: string, worktree: string): Promise<PushResult> {
  if (!isJobBranch(branch, jobId)) return { kind: "skipped", reason: "branch fora do padrão do job" };
  if (!worktree || !existsSync(worktree)) return { kind: "skipped", reason: "sem worktree" };
  try {
    const current = await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current !== branch) return { kind: "skipped", reason: `worktree está em ${current}, não em ${branch}` };
    let ahead: number;
    try {
      ahead = Number(await git(worktree, ["rev-list", "--count", `refs/remotes/origin/${branch}..HEAD`]));
    } catch {
      ahead = Number(await git(worktree, ["rev-list", "--count", "HEAD"])); // remota ainda não existe
    }
    if (!Number.isFinite(ahead) || ahead <= 0) return { kind: "up-to-date" };
    await git(worktree, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    return { kind: "pushed", commits: ahead };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { kind: "error", message: msg.split("\n")[0]?.slice(0, 200) ?? "erro" };
  }
}
