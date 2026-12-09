/**
 * Texto do Slack é entrada NÃO confiável. Tudo aqui normaliza e limita antes de virar prompt.
 * O prompt final é sempre `/qubit <texto saneado>`: uma linha só, sem menções, sem comando novo.
 */
export const MAX_DESCRIPTION = 1500;
export const MAX_NOTE = 1000;
const JOB_ID = /^\d{3,}-[a-z0-9][a-z0-9-]{0,80}$/;

/** Flags e card que a skill aceita no início do pedido. Qualquer outra `--flag` é rejeitada. */
const ALLOWED_FLAGS = new Set(["--bug", "--refactor", "--feature"]);

export type ParsedMention =
  | { kind: "job"; description: string }
  | { kind: "empty" }
  | { kind: "invalid"; reason: string };

function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Remove controles, junta linhas em uma, comprime espaços. */
export function sanitizeLine(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Tira <@U...>, <!channel>, <#C..|x>, links <url|label> -> label/url. */
function stripSlackMarkup(s: string): string {
  return s
    .replace(/<@[UW][A-Z0-9]+(\|[^>]*)?>/g, " ")
    .replace(/<![^>]*>/g, " ")
    .replace(/<#[C][A-Z0-9]+(\|([^>]*))?>/g, (_m, _g1, name) => (name ? `#${name}` : " "))
    .replace(/<(https?:[^>|]+)(\|([^>]*))?>/g, (_m, url, _g2, label) => (label || url));
}

export function parseMention(text: string): ParsedMention {
  let s = stripSlackMarkup(text);
  s = decodeEntities(s);
  s = sanitizeLine(s);
  if (!s) return { kind: "empty" };
  // Palavras de controle da skill não podem vir do usuário como primeiro token.
  const first = s.split(" ")[0] ?? "";
  if (first.startsWith("/")) return { kind: "invalid", reason: "O texto não pode começar com `/`." };
  if (first.startsWith("--") && !ALLOWED_FLAGS.has(first.toLowerCase())) {
    return { kind: "invalid", reason: `Flag não permitida: \`${first.slice(0, 20)}\`. Use --bug, --refactor ou --feature.` };
  }
  if (/^(approve|rework|cleanup|init|next|status)\b/i.test(s) && !first.startsWith("--")) {
    return { kind: "invalid", reason: "O pedido começa com palavra reservada da fábrica (approve, rework, cleanup, init, next, status). Reescreva a frase; aprovar e rework são pelos botões." };
  }
  if (s.length > MAX_DESCRIPTION) return { kind: "invalid", reason: `Descrição longa demais (máx. ${MAX_DESCRIPTION} caracteres).` };
  return { kind: "job", description: s };
}

export function isValidJobId(id: unknown): id is string {
  return typeof id === "string" && JOB_ID.test(id);
}

export type ParsedNote = { ok: true; note: string } | { ok: false; reason: string };

export function parseNote(raw: string): ParsedNote {
  const note = sanitizeLine(decodeEntities(stripSlackMarkup(raw)));
  if (!note) return { ok: false, reason: "Escreva a nota do rework." };
  if (note.length > MAX_NOTE) return { ok: false, reason: `Nota longa demais (máx. ${MAX_NOTE} caracteres).` };
  return { ok: true, note };
}

/** Prompts finais. Só job-id validado e texto saneado entram. */
export function buildJobPrompt(description: string): string {
  return `/qubit ${description}`;
}
export function buildApprovePrompt(jobId: string): string {
  if (!isValidJobId(jobId)) throw new Error("job-id inválido");
  return `/qubit approve ${jobId}`;
}
export function buildReworkPrompt(jobId: string, note: string): string {
  if (!isValidJobId(jobId)) throw new Error("job-id inválido");
  return `/qubit rework ${jobId} ${note}`;
}

/** Escapa texto não confiável para mrkdwn do Slack (sem menções nem links forjados). */
export function escapeMrkdwn(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
