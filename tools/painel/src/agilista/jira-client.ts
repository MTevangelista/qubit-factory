export interface JiraTransition {
  id: string;
  /** Nome da transição (o botão no board). */
  name: string;
  /** Status de destino. */
  to: string;
}

/** O agilista só fala com o Jira por aqui: ler status, listar transições, aplicar uma, comentar. */
export interface JiraClient {
  getStatus(key: string): Promise<string>;
  listTransitions(key: string): Promise<JiraTransition[]>;
  transition(key: string, transitionId: string): Promise<void>;
  comment(key: string, text: string): Promise<void>;
}

export interface FakeIssue {
  status: string;
  comments: string[];
}

export interface FakeJiraOptions {
  /** Status de destino alcançáveis de qualquer status (nome da transição = nome do status). */
  statuses: string[];
  /** Status inicial de cards que o fake ainda não conhece. */
  initialStatus?: string;
}

/** Jira em memória (testes e replay). Registra as chamadas e pode falhar sob demanda. */
export class FakeJiraClient implements JiraClient {
  readonly issues = new Map<string, FakeIssue>();
  readonly calls: string[] = [];
  /** Nomes de operação que devem falhar (ex.: "transition"). */
  readonly failOn = new Set<string>();

  constructor(private readonly o: FakeJiraOptions) {}

  seed(key: string, status: string): void {
    this.issues.set(key, { status, comments: [] });
  }

  private issue(key: string): FakeIssue {
    let i = this.issues.get(key);
    if (!i) { i = { status: this.o.initialStatus ?? "Backlog", comments: [] }; this.issues.set(key, i); }
    return i;
  }

  private enter(op: string, key: string): void {
    this.calls.push(`${op} ${key}`);
    if (this.failOn.has(op)) throw new Error(`Jira indisponível (${op})`);
  }

  async getStatus(key: string): Promise<string> { this.enter("getStatus", key); return this.issue(key).status; }

  async listTransitions(key: string): Promise<JiraTransition[]> {
    this.enter("listTransitions", key);
    return this.o.statuses.map((s, i) => ({ id: String(i + 1), name: s, to: s }));
  }

  async transition(key: string, transitionId: string): Promise<void> {
    this.enter("transition", key);
    const t = this.o.statuses[Number(transitionId) - 1];
    if (t === undefined) throw new Error(`transição inválida: ${transitionId}`);
    this.issue(key).status = t;
  }

  async comment(key: string, text: string): Promise<void> { this.enter("comment", key); this.issue(key).comments.push(text); }
}
