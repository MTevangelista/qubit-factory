export interface AllowlistConfig {
  allowedUsers: ReadonlySet<string>;
  allowedChannels: ReadonlySet<string>;
  approvers: ReadonlySet<string>;
}

const SLACK_ID = /^[UWC][A-Z0-9]{2,}$/;

/** "U1, U2 ,,U3" -> Set. Ignora vazios; lança se algum item não parecer ID do Slack. */
export function parseIdList(raw: string | undefined, name = "lista"): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const id = part.trim();
    if (!id) continue;
    if (!SLACK_ID.test(id)) throw new Error(`${name}: "${id}" não parece um ID do Slack (ex.: U01ABC23, C01ABC23)`);
    out.add(id);
  }
  return out;
}

/** Fail-closed: lista vazia ou ID ausente = negado. */
export function isAllowed(cfg: AllowlistConfig, userId: string | undefined, channelId: string | undefined): boolean {
  if (!userId || !channelId) return false;
  return cfg.allowedUsers.has(userId) && cfg.allowedChannels.has(channelId);
}

/** Aprovar/Rework: precisa estar num canal permitido e ser aprovador (ou, sem lista própria, usuário permitido). */
export function isApprover(cfg: AllowlistConfig, userId: string | undefined, channelId: string | undefined): boolean {
  if (!userId || !channelId || !cfg.allowedChannels.has(channelId)) return false;
  return cfg.approvers.size > 0 ? cfg.approvers.has(userId) : cfg.allowedUsers.has(userId);
}
