import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { ROOT } from "./config.js";
import { Painel, UserError } from "./service.js";
import { Team } from "./team.js";

const PUBLIC = join(ROOT, "public");
const STATIC: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const TASK_ID = /^[0-9a-f-]{36}$/;
const MAX_BODY = 128 * 1024; // uma proposta editada pode ter ~12 Sub-Tasks de 4000 caracteres
const PROPOSAL_ID = /^[0-9a-f]{8}$/;

export interface ServerOptions {
  port: number;
  /** Rótulo mostrado na interface quando o painel roda em modo replay. */
  replay?: boolean;
  agentName?: string;
}

/**
 * Servidor local. Só escuta em 127.0.0.1. Como qualquer página aberta no navegador pode tentar falar com
 * localhost, os POSTs exigem Host local, Origin igual ao Host (quando há) e JSON (que força preflight de CORS).
 */
export function createPainelServer(target: Painel | Team, opts: ServerOptions): Server {
  const team = target instanceof Team ? target : Team.single(target, { name: opts.agentName ?? "Dev iOS" });
  const needIni = () => {
    if (!team.initiatives) throw new UserError("A criação de cards não está configurada (agents.agilista.creation).");
    return team.initiatives;
  };
  const hostOk = (h: string | undefined) => h === `127.0.0.1:${opts.port}` || h === `localhost:${opts.port}`;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new UserError("Corpo grande demais.")); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
          resolve(typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
        } catch { reject(new UserError("JSON inválido.")); }
      });
      req.on("error", reject);
    });

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof UserError) send(res, 400, { error: e.message });
      else { console.error("[http]", e); send(res, 500, { error: "Erro interno." }); }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostOk(req.headers.host)) { send(res, 403, { error: "Host não permitido." }); return; }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const path = url.pathname;

    if (req.method === "GET") {
      const st = STATIC[path];
      if (st) {
        res.writeHead(200, { "content-type": st[1], "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'" });
        res.end(readFileSync(join(PUBLIC, st[0])));
        return;
      }
      if (path === "/api/state") {
        const agents = team.agents();
        const wanted = url.searchParams.get("agent") ?? "";
        const cur = agents.find((a) => a.id === wanted) ?? agents.find((a) => a.id === team.defaultAgentId);
        send(res, 200, {
          agent: { id: cur?.id ?? "", name: cur?.name ?? opts.agentName ?? "Dev iOS", replay: !!opts.replay },
          agents, agilista: team.agilistaInfo(), ...team.list(cur?.id ?? ""),
          initiatives: team.initiatives?.list() ?? [], missions: team.coordinator?.list() ?? [],
        });
        return;
      }
      if (path === "/api/board") { send(res, 200, team.board()); return; }
      const g = /^\/api\/groups\/([^/]+)$/.exec(path);
      if (g) {
        const d = TASK_ID.test(g[1]!) ? needIni().detail(g[1]!) : null;
        if (!d) { send(res, 404, { error: "Grupo não encontrado." }); return; }
        send(res, 200, d);
        return;
      }
      const mi = /^\/api\/missions\/([^/]+)$/.exec(path);
      if (mi) {
        const d = TASK_ID.test(mi[1]!) ? team.needCoordinator().detail(mi[1]!) : null;
        if (!d) { send(res, 404, { error: "Iniciativa não encontrada." }); return; }
        send(res, 200, d);
        return;
      }
      const m = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (m) {
        const d = TASK_ID.test(m[1]!) ? team.detail(m[1]!) : null;
        if (!d) { send(res, 404, { error: "Tarefa não encontrada." }); return; }
        send(res, 200, d);
        return;
      }
      if (path === "/api/stream") { stream(req, res); return; }
      send(res, 404, { error: "Não encontrado." });
      return;
    }

    if (req.method === "POST") {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) { send(res, 403, { error: "Origin não permitido." }); return; }
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) { send(res, 415, { error: "Use application/json." }); return; }
      const body = await readJson(req);
      if (path === "/api/tasks") {
        const task = team.createTask(typeof body.agentId === "string" ? body.agentId : "", typeof body.description === "string" ? body.description : "");
        send(res, 201, { id: task.id });
        return;
      }
      if (path === "/api/agilista") {
        if (typeof body.enabled !== "boolean") throw new UserError("Informe enabled: true ou false.");
        team.setAgilistaEnabled(body.enabled);
        send(res, 200, team.agilistaInfo());
        return;
      }
      if (path === "/api/groups") {
        const g = needIni().create(typeof body.description === "string" ? body.description : "");
        send(res, 201, { id: g.id });
        return;
      }
      const gp = /^\/api\/groups\/([^/]+)\/proposals\/([^/]+)\/(edit|approve|another|discard|retry|queue)$/.exec(path);
      if (gp && TASK_ID.test(gp[1]!) && PROPOSAL_ID.test(gp[2]!)) {
        const [, gid, pid, what] = gp as unknown as [string, string, string, string];
        const ini = needIni();
        if (what === "edit") { send(res, 200, ini.edit(gid, pid, body.content)); return; }
        if (what === "approve") ini.approve(gid, pid, body.content);
        else if (what === "another") ini.requestAnother(gid, pid, typeof body.note === "string" ? body.note : "", body.content);
        else if (what === "discard") ini.discard(gid, pid);
        else if (what === "retry") ini.retry(gid, pid);
        else { send(res, 200, { taskId: ini.queueSubtask(gid, pid, typeof body.slot === "string" ? body.slot : "") }); return; }
        send(res, 200, { ok: true });
        return;
      }
      if (path === "/api/missions") {
        const gid = typeof body.groupId === "string" ? body.groupId : "";
        const pid = typeof body.proposalId === "string" ? body.proposalId : "";
        if (gid && (!TASK_ID.test(gid) || !PROPOSAL_ID.test(pid))) throw new UserError("Proposta inválida.");
        let description = typeof body.description === "string" ? body.description : "";
        if (gid && !description.trim()) description = needIni().detail(gid)?.initiative ?? "";
        const mission = team.createMission(description, gid ? { groupId: gid, proposalId: pid } : undefined);
        send(res, 201, { id: mission.id });
        return;
      }
      const mp = /^\/api\/missions\/([^/]+)\/plans\/([^/]+)\/(edit|approve|another|discard)$/.exec(path);
      if (mp && TASK_ID.test(mp[1]!) && PROPOSAL_ID.test(mp[2]!)) {
        const [, mid, pid, what] = mp as unknown as [string, string, string, string];
        const co = team.needCoordinator();
        if (what === "edit") { send(res, 200, co.edit(mid, pid, body.content)); return; }
        if (what === "approve") co.approve(mid, pid, body.content);
        else if (what === "another") co.requestAnother(mid, pid, typeof body.note === "string" ? body.note : "", body.content);
        else co.discard(mid, pid);
        send(res, 200, { ok: true });
        return;
      }
      const mt = /^\/api\/missions\/([^/]+)\/plans\/([^/]+)\/tasks\/(t\d{1,2})\/(release|cancel)$/.exec(path);
      if (mt && TASK_ID.test(mt[1]!) && PROPOSAL_ID.test(mt[2]!)) {
        const co = team.needCoordinator();
        if (mt[4] === "release") co.release(mt[1]!, mt[2]!, mt[3]!); else co.cancel(mt[1]!, mt[2]!, mt[3]!);
        send(res, 200, { ok: true });
        return;
      }
      const m = /^\/api\/tasks\/([^/]+)\/(stop|approve|rework)$/.exec(path);
      if (m && TASK_ID.test(m[1]!)) {
        const id = m[1]!;
        if (m[2] === "stop") team.stop(id);
        else if (m[2] === "approve") team.approve(id);
        else team.rework(id, typeof body.note === "string" ? body.note : "");
        send(res, 200, { ok: true });
        return;
      }
    }
    send(res, 404, { error: "Não encontrado." });
  }

  /** SSE: avisa "mudou a tarefa X"; a interface busca o estado novo. Agrupa avisos em rajadas de 150 ms. */
  function stream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write("retry: 2000\n\n");
    let dirty = new Set<string | null>();
    let timer: NodeJS.Timeout | null = null;
    const off = team.subscribe((taskId) => {
      dirty.add(taskId);
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const ids = [...dirty];
        dirty = new Set();
        res.write(`data: ${JSON.stringify({ tasks: ids })}\n\n`);
      }, 150);
    });
    const beat = setInterval(() => res.write(": ping\n\n"), 15000);
    req.on("close", () => { off(); clearInterval(beat); if (timer) clearTimeout(timer); });
  }

  return server;
}
