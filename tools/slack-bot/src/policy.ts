import { isAbsolute, resolve, sep } from "node:path";
import { parseShell, type SimpleCommand, type Word } from "./shell.js";

/**
 * Política de permissão do agente (canUseTool). Decide cada chamada de ferramenta olhando a ESTRUTURA do
 * comando, não prefixos: o modo `dontAsk` com lista de prefixos negava comandos legítimos da skill (ex.:
 * `FACTORY_HOME="$(...)"; bash "$FACTORY_HOME/scripts/..."`), e liberar `bash:*` não restringe nada.
 * Aqui: arquivos só dentro do repo e dos worktrees da fábrica, programas de uma lista fechada, `git push` só
 * da branch do job (nunca force, nunca a base), `bash` só para os scripts da fábrica. Tudo o que não dá para
 * analisar é negado, com uma mensagem que o agente consegue seguir.
 */

export interface PolicyContext {
  repo: string;
  /** Pasta dos worktrees da fábrica (`<repo>-factory`). */
  worktreeRoot: string;
  /** Diretórios do plugin da fábrica (leitura e scripts). Além de `<repo>/plugins/qubit`. */
  pluginDirs: string[];
  /** Ferramentas (ex.: do MCP do Jira) liberadas pelo operador, por nome exato. */
  extraTools: string[];
}

export type Decision = { allow: true } | { allow: false; reason: string };
const OK: Decision = { allow: true };
const no = (reason: string): Decision => ({ allow: false, reason });

const JOB_BRANCH = /^(feat|fix|refactor)\/\d{3,}-[a-z0-9][a-z0-9-]*$/;
const FACTORY_SCRIPT = /^factory-[a-z-]+\.sh$/;
const UNKNOWN_HINT = "Cada chamada Bash é um shell novo: use o caminho absoluto literal (ou atribua a variável na mesma chamada).";

const PASS_THROUGH_TOOLS = new Set(["Agent", "Task", "Skill", "SendMessage", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
const DANGEROUS_ENV = /^(PATH|IFS|ENV|BASH_ENV|SHELLOPTS|PS4|LD_.*|DYLD_.*|GIT_.*|PYTHON.*|NODE_OPTIONS|HOME|XDG_.*|SSH_.*)$/;

/** Programas só de leitura ou sem efeito em disco: argumentos que parecem caminho são conferidos. */
const READERS = new Set(["ls", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "diff", "stat", "realpath", "grep", "rg", "sed", "find", "file", "tr", "xxd", "shasum", "md5"]);
/** Sem arquivos como alvo (ou só testam existência): liberados sem conferir argumentos. */
const HARMLESS = new Set(["echo", "printf", "pwd", "date", "true", "false", "test", "[", "basename", "dirname", "sleep", "seq", "which", "command", "type", "uname", "whoami"]);
const XCRUN_TOOLS = new Set(["simctl", "swift", "swiftc", "xcodebuild", "swift-format", "swiftlint"]);

/** Segredos que o agente não deve ler nem mandar para a thread do Slack. */
const SENSITIVE = /(^|\/)(\.env(\.(?!example$)[^/]*)?|[^/]*\.(pem|p12|key)|id_(rsa|ed25519|ecdsa)|credentials[^/]*|\.netrc|\.npmrc)$/;

export function isInside(p: string, root: string): boolean {
  const r = resolve(root);
  const x = resolve(p);
  return x === r || x.startsWith(r.endsWith(sep) ? r : r + sep);
}

class Ctx {
  readonly roots: string[];
  readonly readable: string[];
  constructor(readonly c: PolicyContext) {
    this.roots = [c.repo, c.worktreeRoot];
    this.readable = [...this.roots, ...c.pluginDirs, resolve(c.repo, "plugins", "qubit")];
  }
  inRoots(p: string): boolean { return this.roots.some((r) => isInside(p, r)); }
  inReadable(p: string): boolean { return this.readable.some((r) => isInside(p, r)); }
  /** Diretórios dos scripts da fábrica. */
  get scriptDirs(): string[] { return [...this.c.pluginDirs, resolve(this.c.repo, "plugins", "qubit")].map((d) => resolve(d, "scripts")); }
}

/** Pastas que ferramentas de arquivo não podem alterar (o que `CLAUDE.md` reserva a uma pessoa). */
function writeForbidden(path: string, cx: Ctx): string | null {
  const abs = resolve(path);
  for (const root of cx.roots) {
    if (!isInside(abs, root)) continue;
    const rel = abs.slice(resolve(root).length + 1);
    if (/^\.git(\/|$)/.test(rel) || /^\.claude(\/|$)/.test(rel) || /^plugins\/qubit(\/|$)/.test(rel)) return rel;
    // dentro de um worktree de job (<root>/NNN-slug/...), o mesmo vale
    const m = /^\d{3,}-[^/]+\/(.*)$/.exec(rel);
    if (resolve(root) === resolve(cx.c.worktreeRoot) && m) {
      const inner = m[1] ?? "";
      if (/^\.git(\/|$)/.test(inner) || /^\.claude(\/|$)/.test(inner) || /^plugins\/qubit(\/|$)/.test(inner) || inner === "CLAUDE.md" || inner === "factory/config.sh" || /^factory\/profiles(\/|$)/.test(inner) || inner === "factory/lessons.md") return rel;
    }
  }
  return null;
}

export function evaluateTool(toolName: string, input: Record<string, unknown>, ctx: PolicyContext): Decision {
  const cx = new Ctx(ctx);
  const str = (k: string): string | undefined => (typeof input[k] === "string" ? (input[k] as string) : undefined);

  if (PASS_THROUGH_TOOLS.has(toolName) || ctx.extraTools.includes(toolName)) return OK;

  switch (toolName) {
    case "Read":
    case "Grep":
    case "Glob": {
      const p = str("file_path") ?? str("path");
      if (p !== undefined && SENSITIVE.test(p)) return no(`${p} parece guardar segredos.`);
      if (p !== undefined && !(isAbsolute(p) ? cx.inReadable(p) : cx.inReadable(resolve(ctx.repo, p)))) {
        return no(`Leitura fora do repo, dos worktrees e do plugin da fábrica: ${p}`);
      }
      if (toolName === "Glob") {
        const pat = str("pattern");
        if (pat && isAbsolute(pat)) {
          const prefix = pat.split(/[*?[{]/)[0] ?? "";
          if (!cx.inReadable(prefix || "/")) return no(`Glob fora do repo e dos worktrees: ${pat}`);
        }
      }
      return OK;
    }
    case "Edit":
    case "Write":
    case "NotebookEdit": {
      const p = str("file_path") ?? str("notebook_path");
      if (!p) return no("Caminho do arquivo ausente.");
      const abs = isAbsolute(p) ? p : resolve(ctx.repo, p);
      if (!cx.inRoots(abs)) return no(`Escrita fora do repo e dos worktrees da fábrica: ${p}`);
      const f = writeForbidden(abs, cx);
      if (f) return no(`${f} só uma pessoa altera (CLAUDE.md, .claude/, plugins/qubit/, .git/).`);
      return OK;
    }
    case "Bash": {
      const cmd = str("command");
      if (!cmd) return no("Comando ausente.");
      return evaluateBashIn(cmd, cx);
    }
    default:
      return no(`Ferramenta não permitida ao bot: ${toolName}`);
  }
}

export function evaluateBash(command: string, ctx: PolicyContext): Decision {
  return evaluateBashIn(command, new Ctx(ctx));
}

function evaluateBashIn(command: string, c: Ctx): Decision {
  const parsed = parseShell(command);
  if (!parsed.ok) return no(`Comando que não consigo analisar com segurança (${parsed.reason}). Divida em comandos simples.`);
  const st = { cdSeen: false };
  for (const cmd of parsed.commands) {
    const d = evaluateCommand(cmd, c, st);
    if (!d.allow) return d;
  }
  return OK;
}

interface State { cdSeen: boolean }

/** Caminho de um argumento, resolvido contra o repo (só sem `cd` antes). null = não dá para saber. */
function pathOf(w: Word, cx: Ctx, st: State): string | null {
  if (w.unknown) return null;
  let t = w.text;
  if (!w.literal) { // glob: usa o trecho estático
    const idx = t.search(/[*?[]/);
    t = idx >= 0 ? t.slice(0, idx) : t;
    t = t.includes("/") ? t.slice(0, t.lastIndexOf("/") + 1) || "." : ".";
  }
  if (isAbsolute(t)) return resolve(t);
  if (st.cdSeen) return null;
  return resolve(cx.c.repo, t);
}

function looksLikePath(t: string): boolean {
  return t.includes("/") || t === "." || t === ".." || t.startsWith(".") || t.startsWith("~");
}

function checkPaths(words: Word[], cx: Ctx, st: State, where: "read" | "write", what: string): Decision {
  for (const w of words) {
    if (w.text.startsWith("-") && w.text !== "-") continue;
    if (!w.unknown && !looksLikePath(w.text)) continue;
    const p = pathOf(w, cx, st);
    if (p === null) return no(`${what}: não consigo resolver "${w.text}". ${UNKNOWN_HINT}`);
    if (where === "read" && SENSITIVE.test(p)) return no(`${what}: ${w.text} parece guardar segredos.`);
    const ok = where === "write" ? cx.inRoots(p) : cx.inReadable(p);
    if (!ok) return no(`${what}: ${w.text} fica fora do repo e dos worktrees da fábrica.`);
    if (where === "write") {
      const f = writeForbidden(p, cx);
      if (f) return no(`${what}: ${f} só uma pessoa altera.`);
    }
  }
  return OK;
}

function evaluateCommand(cmd: SimpleCommand, cx: Ctx, st: State): Decision {
  for (const name of cmd.assigns) {
    if (DANGEROUS_ENV.test(name)) return no(`Atribuição de ${name} não é permitida.`);
  }
  for (const r of cmd.redirects) {
    if (r.op === "<" || r.op === "<<") { // leitura de arquivo
      const d = checkPaths([r.target], cx, st, "read", "redirecionamento de entrada");
      if (!d.allow) return d;
      continue;
    }
    if (r.op === ">&" || r.op === "<&") {
      if (!/^(\d+|-)$/.test(r.target.text)) return no("Redirecionamento >& só para descritores (ex.: 2>&1).");
      continue;
    }
    if (r.target.text === "/dev/null" && r.target.literal) continue;
    const p = pathOf(r.target, cx, st);
    if (p === null || !r.target.literal) return no(`Redirecionamento para "${r.target.text}": não consigo resolver o destino. ${UNKNOWN_HINT}`);
    if (!cx.inRoots(p)) return no(`Redirecionamento para fora do repo e dos worktrees: ${r.target.text}`);
    const f = writeForbidden(p, cx);
    if (f) return no(`Redirecionamento para ${f}: só uma pessoa altera.`);
  }
  if (!cmd.words.length) return OK;
  const prog = cmd.words[0]!;
  const args = cmd.words.slice(1);
  if (prog.unknown || !prog.literal) return no(`Programa não literal ("${prog.text}"). ${UNKNOWN_HINT}`);
  if (/[/]/.test(prog.text)) return no(`Chame o programa pelo nome, sem caminho: ${prog.text}`);
  const p = prog.text;

  if (HARMLESS.has(p)) return OK;
  if (p === "cd") {
    const target = args.find((a) => !a.text.startsWith("-"));
    if (!target) return no("cd sem destino.");
    if (target.unknown) return no(`cd para "${target.text}": não consigo resolver o destino. ${UNKNOWN_HINT}`);
    const ap = pathOf(target, cx, st);
    if (ap === null) {
      if (st.cdSeen) return OK; // relativo depois de um cd já conferido
      return no(`cd para "${target.text}": não consigo resolver o destino. ${UNKNOWN_HINT}`);
    }
    if (!cx.inReadable(ap)) return no(`cd para fora do repo, dos worktrees e do plugin: ${target.text}`);
    st.cdSeen = true;
    return OK;
  }
  if (READERS.has(p)) return evalReader(p, args, cx, st);
  switch (p) {
    case "mkdir":
    case "touch":
      return checkPaths(args, cx, st, "write", p);
    case "cp":
    case "mv":
    case "rm": {
      const files = args.filter((a) => !a.text.startsWith("-"));
      if (!files.length) return no(`${p} sem alvo.`);
      for (const w of files) {
        const ap = pathOf(w, cx, st);
        if (ap === null || !w.literal) return no(`${p} "${w.text}": ${UNKNOWN_HINT} Sem glob nem variável desconhecida em ${p}.`);
        if (cx.roots.some((r) => resolve(r) === ap) || cx.roots.some((r) => isInside(r, ap))) return no(`${p} não pode apagar nem mover a raiz do repo ou dos worktrees: ${w.text}`);
      }
      return checkPaths(files, cx, st, "write", p);
    }
    case "git": return evalGit(args, cx, st);
    case "bash":
    case "sh": return evalScript(p, args, cx, st);
    case "swift":
    case "swiftlint":
    case "swift-format":
    case "xcodebuild":
      return OK;
    case "xcrun": {
      const first = args.find((a) => !a.text.startsWith("-"));
      return first && XCRUN_TOOLS.has(first.text) ? OK : no("xcrun só para simctl, swift, swiftc, xcodebuild, swift-format e swiftlint.");
    }
    case "gh": return evalHostCli("gh", ["pr create", "pr view", "pr status", "pr list", "pr checks", "repo view"], args);
    case "glab": return evalHostCli("glab", ["mr create", "mr view", "mr list"], args);
    default:
      return no(`Programa não permitido ao bot: ${p}`);
  }
}

function evalReader(p: string, args: Word[], cx: Ctx, st: State): Decision {
  const flags = args.map((a) => a.text);
  if (p === "find" && flags.some((f) => /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(f))) return no("find sem -exec, -delete nem -fprint.");
  if (p === "rg" && flags.some((f) => /^--pre(-glob)?(=|$)/.test(f))) return no("rg sem --pre.");
  if (p === "sed") {
    if (flags.some((f) => /^-[a-zA-Z]*i|^--in-place|^-[a-zA-Z]*f$|^--file/.test(f))) return no("sed sem -i nem -f.");
    const script = args.find((a) => !a.text.startsWith("-")); // o primeiro argumento é o script; o resto são arquivos
    if (script && (/\/[gpIm0-9]*[ew]$/.test(script.text) || /(^|[;{}\s])[wWeRr]\s/.test(script.text))) return no("sed sem os comandos e, w e r.");
  }
  if (p === "xxd" || p === "file" || p === "tr" || p === "shasum" || p === "md5") { /* leitura simples */ }
  // sed, grep e rg: o primeiro argumento que não é opção é o script/padrão, não um caminho
  let toCheck = args;
  if (p === "sed" || p === "grep" || p === "rg") {
    const k = args.findIndex((a) => !a.text.startsWith("-"));
    if (k >= 0) toCheck = args.filter((_, idx) => idx !== k);
  }
  return checkPaths(toCheck, cx, st, "read", p);
}

function evalHostCli(name: string, allowed: string[], args: Word[]): Decision {
  const words = args.filter((a) => !a.text.startsWith("-")).slice(0, 2).map((a) => a.text);
  const sub = words.join(" ");
  return allowed.includes(sub) ? OK : no(`${name} só para: ${allowed.join(", ")}. O merge é de uma pessoa, no remoto.`);
}

function evalScript(shell: string, args: Word[], cx: Ctx, st: State): Decision {
  // Opções do próprio shell (-c, -x...) vêm antes do script e não são permitidas. Os argumentos DO script,
  // depois dele (ex.: `... learner 1 --force`), são livres.
  if (args[0]?.text.startsWith("-")) return no(`${shell} sem opções (nada de -c): só scripts da fábrica.`);
  const script = args[0];
  if (!script) return no(`${shell} sem script.`);
  if (script.unknown) return no(`Script "${script.text}": ${UNKNOWN_HINT}`);
  const sp = pathOf(script, cx, st);
  if (sp === null || !script.literal) return no(`Script "${script.text}": ${UNKNOWN_HINT}`);
  const name = sp.slice(sp.lastIndexOf(sep) + 1);
  const dir = sp.slice(0, sp.lastIndexOf(sep));
  if (!FACTORY_SCRIPT.test(name) || !cx.scriptDirs.some((d) => resolve(d) === resolve(dir))) {
    return no(`${shell} só roda os scripts da fábrica (factory-*.sh em scripts/ do plugin): ${script.text}`);
  }
  // argumentos do script que parecem caminho de escrita não são conferidos aqui: o script os valida
  return OK;
}

function evalGit(args: Word[], cx: Ctx, st: State): Decision {
  let i = 0;
  while (i < args.length && args[i]!.text.startsWith("-")) {
    const t = args[i]!.text;
    if (t === "-C") {
      const target = args[i + 1];
      if (!target) return no("git -C sem diretório.");
      const ap = pathOf(target, cx, st);
      if (ap === null || target.unknown) return no(`git -C "${target.text}": ${UNKNOWN_HINT}`);
      if (!cx.inRoots(ap)) return no(`git -C fora do repo e dos worktrees: ${target.text}`);
      i += 2;
    } else if (t === "--no-pager" || t === "--no-optional-locks" || t === "-P" || t === "--no-replace-objects") i++;
    else return no(`Opção global do git não permitida: ${t}`);
  }
  const sub = args[i]?.text;
  if (!sub) return no("git sem subcomando.");
  const rest = args.slice(i + 1);
  const flags = rest.map((a) => a.text);
  const hasFlag = (...fs: string[]) => flags.some((f) => fs.some((x) => f === x || (x.length > 2 && f.startsWith(x + "="))));
  const READ = new Set(["status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-remote", "merge-base", "merge-tree", "describe", "blame", "shortlog", "cat-file", "for-each-ref", "name-rev", "grep", "ls-tree", "show-ref", "check-ignore", "diff-tree", "symbolic-ref", "var", "count-objects"]);
  if (READ.has(sub)) {
    if (flags.some((f) => /^--output(=|$)/.test(f) || /^--(ext-diff|textconv)$/.test(f))) return no("git sem --output.");
    return OK;
  }
  switch (sub) {
    case "fetch":
    case "pull":
    case "add":
    case "commit":
    case "merge":
    case "rm":
    case "mv":
    case "restore":
      if (flags.some((f) => /^--(upload-pack|receive-pack|exec)/.test(f))) return no(`git ${sub} com opção não permitida.`);
      return OK;
    case "checkout":
    case "switch":
      if (hasFlag("-f", "--force", "--discard-changes", "-B", "-C")) return no(`git ${sub} sem forçar.`);
      return OK;
    case "tag":
      return hasFlag("-d", "--delete", "-f", "--force") ? no("git tag sem apagar nem forçar.") : OK;
    case "branch":
      return hasFlag("-d", "-D", "--delete", "-m", "-M", "--move", "-f", "--force", "-c", "-C") ? no("Branch só é apagada pelo script de limpeza, depois do merge.") : OK;
    case "remote":
      return flags[0] === "get-url" || flags[0] === "-v" || flags.length === 0 ? OK : no("git remote só get-url e -v.");
    case "config":
      return flags.some((f) => /^(--get|--get-all|--get-regexp|-l|--list)$/.test(f)) ? OK : no("git config só leitura.");
    case "worktree": {
      const op = rest[0]?.text;
      if (op === "list" || op === "prune") return OK;
      if (op === "add" || op === "remove") {
        if (hasFlag("-f", "--force")) return no("git worktree sem --force.");
        const paths = rest.slice(1).filter((a) => !a.text.startsWith("-") );
        const target = op === "add" ? paths.find((a) => looksLikePath(a.text) || isAbsolute(a.text)) : paths[0];
        if (!target) return no(`git worktree ${op} sem caminho.`);
        const ap = pathOf(target, cx, st);
        if (ap === null || target.unknown) return no(`git worktree ${op} "${target.text}": ${UNKNOWN_HINT}`);
        return cx.inRoots(ap) ? OK : no("git worktree só dentro do repo e da pasta de worktrees da fábrica.");
      }
      return no("git worktree só add, remove, list e prune.");
    }
    case "push":
      return evalPush(rest);
    default:
      return no(`git ${sub} não é permitido ao bot.`);
  }
}

function evalPush(rest: Word[]): Decision {
  const pos: Word[] = [];
  for (const a of rest) {
    const t = a.text;
    if (t.startsWith("-")) {
      if (!/^(-u|--set-upstream|-q|--quiet|-v|--verbose|--no-verify|--porcelain|--progress)$/.test(t)) {
        return no(`git push com opção não permitida: ${t} (nada de force, delete, all, mirror ou tags).`);
      }
    } else pos.push(a);
  }
  if (pos.length < 2) return no("git push precisa de remoto e branch explícitos (ex.: git push origin <branch>).");
  const remote = pos[0]!;
  if (remote.unknown || !remote.literal) return no(`git push: ${UNKNOWN_HINT}`);
  for (const ref of pos.slice(1)) {
    if (ref.unknown || !ref.literal) return no(`git push: a branch precisa ser literal. ${UNKNOWN_HINT}`);
    if (ref.text.startsWith("+")) return no("git push com + (force) não é permitido.");
    const sides = ref.text.split(":");
    if (sides.length > 2) return no(`git push: refspec inválido: ${ref.text}`);
    for (const side of sides) {
      const b = side.replace(/^refs\/heads\//, "");
      if (!JOB_BRANCH.test(b)) return no(`git push só da branch do job (feat|fix|refactor/<job-id>), nunca a base: ${side}`);
    }
  }
  return OK;
}
