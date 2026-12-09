import type { WebClient } from "@slack/web-api";
import { readJob, statusLabel, WAITING_STATUSES, type JobState } from "./jobs.js";
import { actionButtons, safe } from "./messages.js";
import type { RunRecord } from "./state.js";

export interface RecoveryMessage {
  text: string;
  buttonsFor?: string;
}

/** O que dizer na thread de uma execução que estava em andamento quando o bot caiu. */
export function describeRecovery(rec: RunRecord, job: JobState | null): RecoveryMessage {
  if (!rec.jobId || !job) {
    return { text: "O bot reiniciou antes do job ser criado, então ele não foi adiante. Me marque de novo com a descrição." };
  }
  const head = `O bot reiniciou. Job \`${job.id}\`: ${statusLabel(job.status)}.`;
  if (WAITING_STATUSES.has(job.status)) {
    return { text: `${head} Ele terminou antes da queda e está esperando você.`, buttonsFor: job.id };
  }
  if (job.status === "mr-open" || job.status === "merged") {
    return { text: `${head}${job.mr ? ` MR: ${safe(job.mr, 300)}` : ""}` };
  }
  return {
    text: `${head} A execução foi interrompida na queda e o job não continua sozinho. ` +
      `Veja o estado com \`/qubit status\` no Claude Code; se ficou em \`needs-human\`, o botão de Rework volta a valer.`,
  };
}

/** Roda uma vez na subida: avisa cada thread que ficou pendente e limpa o registro. */
export async function recoverRuns(
  repo: string, client: WebClient, list: () => RunRecord[], remove: (id: string) => void,
): Promise<number> {
  const pending = list();
  for (const rec of pending) {
    try {
      const msg = describeRecovery(rec, rec.jobId ? readJob(repo, rec.jobId) : null);
      await client.chat.postMessage({
        channel: rec.channel,
        thread_ts: rec.threadTs,
        text: msg.text,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: msg.text } },
          ...(msg.buttonsFor ? [actionButtons(msg.buttonsFor)] : []),
        ] as never,
        unfurl_links: false,
      });
    } catch (e) {
      console.error("[recovery]", rec.id, e);
    } finally {
      remove(rec.id);
    }
  }
  return pending.length;
}
