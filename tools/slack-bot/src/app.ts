import { App, LogLevel } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import type { Config } from "./config.js";
import { isAllowed, isApprover } from "./allowlist.js";
import {
  buildApprovePrompt, buildJobPrompt, buildReworkPrompt, isValidJobId, parseMention, parseNote,
} from "./mention.js";
import {
  describeChange, listJobIds, readJob, signature, REWORK_STATUSES, WAITING_STATUSES, statusLabel, type JobState,
} from "./jobs.js";
import { runQubit, type RunResult } from "./runner.js";
import { actionButtons, reworkModal, safe, truncate } from "./messages.js";
import { RunStore } from "./state.js";
import { describeEvent, eventLogSize, hasEventLog, readNewEvents } from "./events.js";
import { syncJobBranch } from "./push.js";
import { randomUUID } from "node:crypto";

type Run = typeof runQubit;

export function createApp(cfg: Config, run: Run = runQubit, store: RunStore = new RunStore(cfg.stateFile)): App {
  const app = new App({
    token: cfg.botToken,
    appToken: cfg.appToken,
    socketMode: true,
    logLevel: LogLevel.INFO,
  });

  // A fábrica usa um simulador/Xcode: um job por vez.
  let busy: { label: string } | null = null;

  const post = (client: WebClient, channel: string, thread_ts: string, text: string, blocks?: unknown[]) =>
    client.chat.postMessage({ channel, thread_ts, text, blocks: blocks as never, unfurl_links: false, unfurl_media: false });

  async function execute(
    client: WebClient, channel: string, thread_ts: string, prompt: string, knownJobId?: string, runId?: string,
  ): Promise<void> {
    const before = new Set(listJobIds(cfg.repo));
    let jobId = knownJobId;
    let prev: JobState | null = jobId ? readJob(cfg.repo, jobId) : null;
    let ticking = false;
    // Log de eventos da fábrica: leitura incremental. Job que já tem log começa do fim (sem reler o histórico);
    // job novo começa do zero. Sem log (job antigo), cai no polling do job.json.
    let logOffset = knownJobId ? eventLogSize(cfg.repo, knownJobId) : 0;
    let logMode = knownJobId ? hasEventLog(cfg.repo, knownJobId) : false;

    // O agente não pode dar `git push` (deny do projeto); o bot publica a branch do job por ele.
    const publish = async (job: JobState): Promise<void> => {
      if (!job.branch || !job.worktree) return;
      const r = await syncJobBranch(job.id, job.branch, job.worktree);
      if (r.kind === "pushed") await post(client, channel, thread_ts, `\`${job.id}\` · publiquei ${r.commits} commit(s) em \`${safe(job.branch, 120)}\``);
      else if (r.kind === "error") console.error("[push]", job.id, r.message);
    };

    const tick = async (): Promise<void> => {
      if (ticking) return;
      ticking = true;
      try {
        if (!jobId) {
          jobId = listJobIds(cfg.repo).find((id) => !before.has(id));
          if (jobId) {
            if (runId) store.setJob(runId, jobId);
            await post(client, channel, thread_ts, `Job criado: \`${jobId}\``);
          }
        }
        if (!jobId) return;
        const cur = readJob(cfg.repo, jobId);
        if (cur) await publish(cur);
        if (!logMode && hasEventLog(cfg.repo, jobId)) logMode = true; // o log apareceu: passa a valer só ele
        if (logMode) {
          const r = readNewEvents(cfg.repo, jobId, logOffset);
          logOffset = r.offset;
          if (r.events.length) {
            const lines = r.events.map((e) => `\`${jobId}\` · ${safe(describeEvent(e), 300)}`);
            await post(client, channel, thread_ts, truncate(lines.join("\n"))); // cada linha já foi escapada por safe()
          }
          if (cur) prev = cur;
          return;
        }
        if (cur && (!prev || signature(prev) !== signature(cur))) {
          const text = describeChange(prev, cur);
          prev = cur;
          if (text) await post(client, channel, thread_ts, `\`${jobId}\` · ${safe(text, 500)}`);
        }
      } catch (e) {
        console.error("[watch]", e);
      } finally {
        ticking = false;
      }
    };

    const timer = setInterval(() => void tick(), cfg.pollMs);
    let result: RunResult;
    try {
      result = await run(prompt, { repo: cfg.repo, allowedTools: cfg.allowedTools, model: cfg.model });
    } finally {
      clearInterval(timer);
    }
    await tick();

    const job = jobId ? readJob(cfg.repo, jobId) : null;
    const lines = [result.ok ? "Terminei a execução." : "A execução terminou com erro."];
    if (job) lines.push(`Job \`${job.id}\`: ${statusLabel(job.status)}${job.mr ? ` · MR: ${safe(job.mr, 300)}` : ""}`);
    lines.push(safe(result.text, 2000));
    if (result.denials.length) {
      const uniq = [...new Set(result.denials)].join(", ");
      lines.push(`_${result.denials.length} ação(ões) negada(s) pelo modo restrito (${safe(uniq, 200)}). Se travou o job, ajuste QUBIT_ALLOWED_TOOLS._`);
    }
    const waiting = job && WAITING_STATUSES.has(job.status);
    const text = lines.join("\n");
    await post(client, channel, thread_ts, text, [
      { type: "section", text: { type: "mrkdwn", text } },
      ...(waiting && job ? [actionButtons(job.id)] : []),
    ]);
  }

  async function guarded(
    client: WebClient, channel: string, thread_ts: string, label: string, prompt: string, jobId?: string,
  ): Promise<void> {
    if (busy) {
      await post(client, channel, thread_ts, `Já tem um job rodando (${safe(busy.label, 100)}). Um por vez: a fábrica usa o simulador. Tente depois.`);
      return;
    }
    busy = { label };
    const runId = randomUUID();
    const kind = prompt.startsWith("/qubit approve ") ? "approve" : prompt.startsWith("/qubit rework ") ? "rework" : "job";
    try {
      store.add({ id: runId, channel, threadTs: thread_ts, kind, ...(jobId ? { jobId } : {}), startedAt: new Date().toISOString() });
    } catch (e) {
      console.error("[state]", e);
    }
    try {
      await execute(client, channel, thread_ts, prompt, jobId, runId);
    } catch (e) {
      console.error("[run]", e);
      await post(client, channel, thread_ts, "Erro interno ao rodar o job. Veja o log do bot.").catch(() => undefined);
    } finally {
      try { store.remove(runId); } catch (e) { console.error("[state]", e); }
      busy = null;
    }
  }

  app.event("app_mention", async ({ event, client }) => {
    const userId = "user" in event ? event.user : undefined;
    if ("bot_id" in event && event.bot_id) return;
    if (!isAllowed(cfg, userId, event.channel)) {
      console.warn(`[deny] app_mention user=${userId} channel=${event.channel}`);
      return; // silêncio: não confirma a existência do bot para quem não está na lista
    }
    const thread = event.thread_ts ?? event.ts;
    const parsed = parseMention(event.text ?? "");
    if (parsed.kind === "empty") {
      await post(client, event.channel, thread, "Me marque com a descrição do que construir, ex.: `@bot --bug o login crasha com senha vazia`.");
      return;
    }
    if (parsed.kind === "invalid") {
      await post(client, event.channel, thread, safe(parsed.reason, 500));
      return;
    }
    await post(client, event.channel, thread, "Recebi. Vou rodar `/qubit` e aviso as fases aqui na thread.");
    void guarded(client, event.channel, thread, parsed.description.slice(0, 60), buildJobPrompt(parsed.description));
  });

  app.action("qubit_approve", async ({ ack, body, client, action }) => {
    await ack();
    const channel = body.channel?.id;
    const userId = body.user.id;
    const msg = "message" in body ? body.message : undefined;
    const thread = msg?.thread_ts ?? msg?.ts;
    const jobId = "value" in action ? action.value : undefined;
    if (!channel || !thread || !isApprover(cfg, userId, channel)) {
      console.warn(`[deny] approve user=${userId} channel=${channel}`);
      if (channel) await client.chat.postEphemeral({ channel, user: userId, text: "Você não está autorizado a aprovar." });
      return;
    }
    const job = isValidJobId(jobId) ? readJob(cfg.repo, jobId) : null;
    if (!job || !WAITING_STATUSES.has(job.status)) {
      await client.chat.postEphemeral({ channel, user: userId, text: "Esse job não está mais esperando aprovação." });
      return;
    }
    if (busy) {
      await client.chat.postEphemeral({ channel, user: userId, text: `Já tem um job rodando (${safe(busy.label, 100)}).` });
      return;
    }
    if (msg?.ts) {
      await client.chat.update({
        channel, ts: msg.ts, blocks: [], text: `Aprovação pedida por <@${userId}> para \`${job.id}\`. Abrindo o MR…`,
      }).catch((e) => console.error("[update]", e));
    }
    void guarded(client, channel, thread, `approve ${job.id}`, buildApprovePrompt(job.id), job.id);
  });

  app.action("qubit_rework", async ({ ack, body, client, action }) => {
    await ack();
    const channel = body.channel?.id;
    const userId = body.user.id;
    const msg = "message" in body ? body.message : undefined;
    const thread = msg?.thread_ts ?? msg?.ts;
    const jobId = "value" in action ? action.value : undefined;
    if (!channel || !thread || !isApprover(cfg, userId, channel)) {
      console.warn(`[deny] rework user=${userId} channel=${channel}`);
      if (channel) await client.chat.postEphemeral({ channel, user: userId, text: "Você não está autorizado a pedir rework." });
      return;
    }
    const job = isValidJobId(jobId) ? readJob(cfg.repo, jobId) : null;
    if (!job || !REWORK_STATUSES.has(job.status)) {
      await client.chat.postEphemeral({ channel, user: userId, text: "Esse job não aceita rework agora." });
      return;
    }
    const triggerId = "trigger_id" in body ? body.trigger_id : undefined;
    if (!triggerId) return;
    await client.views.open({ trigger_id: triggerId, view: reworkModal(job.id, { channel, threadTs: thread }) as never });
  });

  app.view("qubit_rework_modal", async ({ ack, body, view, client }) => {
    let meta: { jobId?: unknown; channel?: unknown; threadTs?: unknown } = {};
    try { meta = JSON.parse(view.private_metadata) as typeof meta; } catch { /* trata abaixo */ }
    const { jobId, channel, threadTs } = meta;
    if (!isValidJobId(jobId) || typeof channel !== "string" || typeof threadTs !== "string" || !isApprover(cfg, body.user.id, channel)) {
      console.warn(`[deny] rework_submit user=${body.user.id}`);
      await ack({ response_action: "errors", errors: { note_block: "Não autorizado ou pedido inválido." } });
      return;
    }
    const note = parseNote(view.state.values.note_block?.note?.value ?? "");
    if (!note.ok) {
      await ack({ response_action: "errors", errors: { note_block: note.reason } });
      return;
    }
    const job = readJob(cfg.repo, jobId);
    if (!job || !REWORK_STATUSES.has(job.status)) {
      await ack({ response_action: "errors", errors: { note_block: "Esse job não aceita rework agora." } });
      return;
    }
    if (busy) {
      await ack({ response_action: "errors", errors: { note_block: "Já tem um job rodando. Tente depois." } });
      return;
    }
    await ack();
    await post(client, channel, threadTs, `Rework pedido por <@${body.user.id}> em \`${jobId}\`. Devolvendo ao builder.`);
    void guarded(client, channel, threadTs, `rework ${jobId}`, buildReworkPrompt(jobId, note.note), jobId);
  });

  return app;
}

export { RunStore };
