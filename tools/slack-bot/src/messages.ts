import { escapeMrkdwn } from "./mention.js";

const MAX_TEXT = 2800; // limite de um bloco de texto do Slack é 3000

export function truncate(s: string, max = MAX_TEXT): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Texto vindo do agente ou de arquivos: escapa e limita. Nunca entra cru em mrkdwn. */
export function safe(s: string, max = MAX_TEXT): string {
  return escapeMrkdwn(truncate(s, max));
}

export function actionButtons(jobId: string) {
  return {
    type: "actions" as const,
    block_id: "qubit_job_actions",
    elements: [
      {
        type: "button" as const,
        action_id: "qubit_approve",
        text: { type: "plain_text" as const, text: "Aprovar" },
        style: "primary" as const,
        value: jobId,
        confirm: {
          title: { type: "plain_text" as const, text: "Abrir o MR?" },
          text: { type: "mrkdwn" as const, text: `Roda \`/qubit approve ${jobId}\` e abre o MR. O merge continua sendo seu, no remoto.` },
          confirm: { type: "plain_text" as const, text: "Aprovar" },
          deny: { type: "plain_text" as const, text: "Cancelar" },
        },
      },
      {
        type: "button" as const,
        action_id: "qubit_rework",
        text: { type: "plain_text" as const, text: "Rework" },
        value: jobId,
      },
    ],
  };
}

export function reworkModal(jobId: string, meta: { channel: string; threadTs: string }) {
  return {
    type: "modal" as const,
    callback_id: "qubit_rework_modal",
    private_metadata: JSON.stringify({ jobId, ...meta }),
    title: { type: "plain_text" as const, text: "Rework" },
    submit: { type: "plain_text" as const, text: "Enviar" },
    close: { type: "plain_text" as const, text: "Cancelar" },
    blocks: [
      { type: "section" as const, text: { type: "mrkdwn" as const, text: `Job \`${jobId}\`: o builder recebe a sua nota e refaz.` } },
      {
        type: "input" as const,
        block_id: "note_block",
        label: { type: "plain_text" as const, text: "Nota para o builder" },
        element: { type: "plain_text_input" as const, action_id: "note", multiline: true, max_length: 1000 },
      },
    ],
  };
}
