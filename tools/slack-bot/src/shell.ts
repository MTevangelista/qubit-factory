/**
 * Parser mínimo de shell, só para a política de permissão (policy.ts). Não executa nada.
 * Quebra um comando Bash em comandos simples (separados por ; && || | & e quebra de linha), resolve
 * atribuições e variáveis do próprio comando, entra em `$(...)` e rejeita o que não dá para analisar
 * com segurança (crase, `$((`, `<(`, `${...}` com substituição, heredoc com expansão, aspas abertas).
 */

export interface Word {
  /** Texto com aspas removidas e variáveis conhecidas substituídas. */
  text: string;
  /** false se tem variável desconhecida, `$(...)`, glob ou `~` não resolvidos: o valor real é incerto. */
  literal: boolean;
  /** true se o valor é desconhecido (variável sem valor conhecido, `$(...)`, `~`); false para glob. */
  unknown: boolean;
}

export interface Redirect {
  op: string; // >, >>, <, >&, &>, ...
  target: Word;
}

export interface SimpleCommand {
  /** Nomes das atribuições iniciais (`NOME=valor cmd ...`). */
  assigns: string[];
  /** Palavras depois das atribuições iniciais (words[0] é o programa). */
  words: Word[];
  redirects: Redirect[];
}

export type ParseResult = { ok: true; commands: SimpleCommand[] } | { ok: false; reason: string };

class Reject extends Error {}
const fail = (m: string): never => {
  throw new Reject(m);
};

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseShell(src: string): ParseResult {
  try {
    const commands: SimpleCommand[] = [];
    const p = new Parser(src, new Map(), commands);
    p.parseList(false);
    if (p.i < src.length) fail("texto depois do fim do comando");
    return { ok: true, commands };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.message };
    throw e;
  }
}

class Parser {
  i = 0;
  constructor(
    private readonly s: string,
    private readonly vars: Map<string, string | null>,
    private readonly out: SimpleCommand[],
  ) {}

  /** Lê uma lista de comandos. Em `$(...)` (sub=true) para no `)` que fecha. */
  parseList(sub: boolean): void {
    const s = this.s;
    let words: Word[] = [];
    let redirects: Redirect[] = [];
    let cur = "";
    let has = false;
    let lit = true;
    let unk = false;
    const pendingHeredocs: { delim: string; quoted: boolean; strip: boolean }[] = [];
    let wantRedirect: string | null = null;

    const endWord = (): void => {
      if (!has) return;
      const w: Word = { text: cur, literal: lit, unknown: unk };
      cur = ""; has = false; lit = true; unk = false;
      if (wantRedirect !== null) {
        redirects.push({ op: wantRedirect, target: w });
        wantRedirect = null;
      } else words.push(w);
    };
    const endCommand = (): void => {
      endWord();
      if (wantRedirect !== null) fail("redirecionamento sem destino");
      if (words.length || redirects.length) {
        // atribuições iniciais: NAME=valor
        let k = 0;
        const assigns: string[] = [];
        while (k < words.length) {
          const w = words[k]!;
          const eq = w.text.indexOf("=");
          if (eq > 0 && NAME.test(w.text.slice(0, eq))) {
            assigns.push(w.text.slice(0, eq));
            this.vars.set(w.text.slice(0, eq), w.literal ? w.text.slice(eq + 1) : null);
            k++;
          } else break;
        }
        const rest = words.slice(k);
        if (assigns.length || rest.length || redirects.length) this.out.push({ assigns, words: rest, redirects });
      }
      words = []; redirects = [];
    };

    while (this.i < s.length) {
      const c = s[this.i]!;
      if (c === " " || c === "\t") { endWord(); this.i++; continue; }
      if (c === "\n") {
        endCommand();
        this.i++;
        for (const h of pendingHeredocs.splice(0)) this.readHeredoc(h);
        continue;
      }
      if (c === "&" && s[this.i + 1] === ">") {
        // `&>` e `&>>`: redireciona stdout e stderr
        endWord();
        this.i += 2;
        let op = "&>";
        if (s[this.i] === ">") { op += ">"; this.i++; }
        wantRedirect = op;
        continue;
      }
      if (c === ";" || c === "|" || c === "&") {
        // `;`, `&`, `&&`, `|`, `||` separam comandos
        endCommand();
        this.i++;
        if ((c === "&" || c === "|") && s[this.i] === c) this.i++;
        continue;
      }
      if (c === ")" ) {
        if (!sub) fail("parêntese solto");
        endCommand();
        this.i++;
        return;
      }
      if (c === "(" || (c === "{" && !has && /[\s;]/.test(s[this.i + 1] ?? " "))) fail("subshell ou grupo de comandos não é analisável");
      if (c === "`") fail("crase (substituição de comando) não é permitida; use $(...)");
      if (c === "<" || c === ">") {
        // redirecionamento (com fd opcional já em `cur`, ex.: 2>)
        if (has && !/^\d+$/.test(cur)) endWord();
        if (has) { cur = ""; has = false; }
        let op = c;
        this.i++;
        const n = s[this.i];
        if (c === "<" && n === "(") fail("process substitution não é permitida");
        if (c === ">" && n === "(") fail("process substitution não é permitida");
        if (c === "<" && n === "<") {
          this.i++;
          if (s[this.i] === "<") fail("here-string não é permitida");
          const strip = s[this.i] === "-";
          if (strip) this.i++;
          while (s[this.i] === " " || s[this.i] === "\t") this.i++;
          const d = this.readHeredocDelimiter();
          pendingHeredocs.push({ delim: d.text, quoted: d.quoted, strip });
          continue;
        }
        if (n === c) { op += n; this.i++; } else if (n === "&") { op += n; this.i++; } else if (c === ">" && n === "|") { op += n; this.i++; }
        wantRedirect = op;
        continue;
      }
      // palavra
      has = true;
      if (c === "'") {
        const j = s.indexOf("'", this.i + 1);
        if (j < 0) fail("aspas simples abertas");
        cur += s.slice(this.i + 1, j);
        this.i = j + 1;
      } else if (c === '"') {
        this.i++;
        if (!this.readDouble((t) => (cur += t))) { lit = false; unk = true; }
      } else if (c === "\\") {
        const n = s[this.i + 1] ?? fail("barra no fim");
        if (n !== "\n") cur += n;
        this.i += 2;
      } else if (c === "$") {
        if (!this.readDollar((t) => (cur += t))) { lit = false; unk = true; }
      } else if (c === "~" && cur === "") {
        cur += c; lit = false; unk = true; this.i++;
      } else {
        if (c === "*" || c === "?" || c === "[") lit = false;
        cur += c;
        this.i++;
      }
    }
    if (sub) fail("$( sem fechamento");
    if (pendingHeredocs.length) fail("heredoc sem fim");
    endCommand();
  }

  private readHeredocDelimiter(): { text: string; quoted: boolean } {
    const s = this.s;
    let text = "";
    let quoted = false;
    const start = this.i;
    while (this.i < s.length && !/[\s;&|()<>]/.test(s[this.i]!)) {
      const c = s[this.i]!;
      if (c === "'") { quoted = true; const j = s.indexOf("'", this.i + 1); if (j < 0) fail("aspas abertas no heredoc"); text += s.slice(this.i + 1, j); this.i = j + 1; }
      else if (c === '"') { quoted = true; const j = s.indexOf('"', this.i + 1); if (j < 0) fail("aspas abertas no heredoc"); text += s.slice(this.i + 1, j); this.i = j + 1; }
      else if (c === "\\") { quoted = true; text += s[this.i + 1] ?? ""; this.i += 2; }
      else { text += c; this.i++; }
    }
    if (this.i === start || !text) fail("heredoc sem delimitador");
    return { text, quoted };
  }

  private readHeredoc(h: { delim: string; quoted: boolean; strip: boolean }): void {
    const lines: string[] = [];
    for (;;) {
      if (this.i >= this.s.length) fail("heredoc sem a linha final");
      let end = this.s.indexOf("\n", this.i);
      if (end < 0) end = this.s.length;
      let line = this.s.slice(this.i, end);
      this.i = Math.min(end + 1, this.s.length);
      if (h.strip) line = line.replace(/^\t+/, "");
      if (line === h.delim) break;
      lines.push(line);
    }
    // Corpo sem aspas no delimitador sofre expansão: não aceitamos `$(`, crase ou `${`.
    if (!h.quoted && /\$\(|`|\$\{/.test(lines.join("\n"))) fail("heredoc com expansão ($(), crase ou ${}) não é permitido; use <<'EOF'");
  }

  /** Dentro de aspas duplas. Devolve false se o valor ficou incerto. */
  private readDouble(append: (t: string) => void): boolean {
    const s = this.s;
    let lit = true;
    for (;;) {
      if (this.i >= s.length) fail("aspas duplas abertas");
      const c = s[this.i]!;
      if (c === '"') { this.i++; return lit; }
      if (c === "\\") {
        const n = s[this.i + 1] ?? fail("barra no fim");
        if ('"\\$`'.includes(n)) append(n); else if (n !== "\n") append("\\" + n);
        this.i += 2;
      } else if (c === "`") fail("crase (substituição de comando) não é permitida");
      else if (c === "$") lit = this.readDollar(append) && lit;
      else { append(c); this.i++; }
    }
  }

  /** Em `$`: variável, `${NOME}` simples ou `$(...)`. Devolve false se o valor ficou incerto. */
  private readDollar(append: (t: string) => void): boolean {
    const s = this.s;
    const n = s[this.i + 1];
    if (n === "(") {
      if (s[this.i + 2] === "(") fail("aritmética $(( )) não é permitida");
      this.i += 2;
      const child = new Parser(s, new Map(this.vars), this.out);
      child.i = this.i;
      child.parseList(true);
      this.i = child.i;
      append("$(…)");
      return false;
    }
    if (n === "{") {
      const j = s.indexOf("}", this.i);
      if (j < 0) fail("${ sem fechamento");
      const inner = s.slice(this.i + 2, j);
      if (/[`$(]/.test(inner)) fail("${...} com substituição não é permitido");
      this.i = j + 1;
      if (NAME.test(inner) && this.vars.get(inner) != null) { append(this.vars.get(inner)!); return true; }
      append("${" + inner + "}");
      return false;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i + 1));
    if (m) {
      this.i += 1 + m[0].length;
      const v = this.vars.get(m[0]);
      if (v != null) { append(v); return true; }
      append("$" + m[0]);
      return false;
    }
    // $?, $#, $$, $1... e `$` solto
    if (n !== undefined && /[?#$!@*0-9-]/.test(n)) { append("$" + n); this.i += 2; return true; }
    append("$"); this.i++;
    return true;
  }
}
