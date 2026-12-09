export interface JiraTransition {
  id: string;
  /** Nome da transição (o botão no board). */
  name: string;
  /** Status de destino. */
  to: string;
}

export interface JiraIssueSummary {
  key: string;
  summary: string;
  labels: string[];
  /** Chave do pai (Sub-Task). */
  parent?: string;
  issueType?: string;
}

export interface JiraIssueType {
  id: string;
  name: string;
  /** Tipo de Sub-Task (precisa de pai). */
  subtask: boolean;
}

/** Tudo que vai num card novo. O guard do MCP confere cada campo contra isto. */
export interface CreateIssueInput {
  project: string;
  issueType: string;
  summary: string;
  description: string;
  labels: string[];
  /** Chave da Story (só Sub-Tasks). */
  parent?: string;
}

/**
 * O agilista só fala com o Jira por aqui: ler status, listar transições, aplicar uma, comentar (fase 2) e, na
 * fase 3, buscar, criar card e ler os tipos de issue do projeto.
 */
export interface JiraClient {
  getStatus(key: string): Promise<string>;
  listTransitions(key: string): Promise<JiraTransition[]>;
  transition(key: string, transitionId: string): Promise<void>;
  comment(key: string, text: string): Promise<void>;
  searchIssues(jql: string): Promise<JiraIssueSummary[]>;
  createIssue(input: CreateIssueInput): Promise<{ key: string }>;
  getIssueTypes(project: string): Promise<JiraIssueType[]>;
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
  /** Tipos de issue de qualquer projeto (padrão: Story, Task e Sub-task). */
  issueTypes?: JiraIssueType[];
}

const DEFAULT_TYPES: JiraIssueType[] = [
  { id: "10001", name: "Story", subtask: false },
  { id: "10002", name: "Task", subtask: false },
  { id: "10003", name: "Sub-task", subtask: true },
];

/** Jira em memória (testes e replay). Registra as chamadas e pode falhar sob demanda. */
export class FakeJiraClient implements JiraClient {
  readonly issues = new Map<string, FakeIssue>();
  readonly calls: string[] = [];
  /** Nomes de operação que devem falhar (ex.: "transition"). */
  readonly failOn = new Set<string>();
  /** Operações que falham só na próxima vez (ex.: "createIssue"). */
  readonly failOnce = new Set<string>();
  /** Próximo createIssue cria o card no Jira mas a resposta se perde (erro para quem chamou). */
  loseNextCreateResponse = false;
  /** createIssue falha enquanto já houver exatamente N cards criados (simula queda no meio da criação). */
  failCreateWhenCount: number | null = null;
  /** Cards criados por `createIssue`, na ordem. */
  readonly created: Array<CreateIssueInput & { key: string }> = [];
  /** Cards "já existentes" no projeto (para a busca de parecidos). */
  readonly existing: JiraIssueSummary[] = [];
  private seq = 100;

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
    if (this.failOnce.delete(op)) throw new Error(`Jira indisponível (${op}, uma vez)`);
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

  /** Entende só o que o painel pergunta: `labels = "x"` (marcador) e `summary ~ "palavra"` (parecidos). */
  async searchIssues(jql: string): Promise<JiraIssueSummary[]> {
    this.enter("searchIssues", jql);
    const label = /labels = "([^"]+)"/.exec(jql)?.[1];
    const all: JiraIssueSummary[] = [
      ...this.created.map((c): JiraIssueSummary => ({ key: c.key, summary: c.summary, labels: c.labels, issueType: c.issueType, ...(c.parent ? { parent: c.parent } : {}) })),
      ...this.existing,
    ];
    if (label) return all.filter((i) => i.labels.includes(label));
    const terms = [...jql.matchAll(/summary ~ "([^"]+)"/g)].map((m) => m[1]!);
    return all.filter((i) => terms.some((t) => i.summary.toLowerCase().includes(t)));
  }

  async createIssue(input: CreateIssueInput): Promise<{ key: string }> {
    this.enter("createIssue", input.summary);
    if (this.failCreateWhenCount === this.created.length) throw new Error("Jira caiu no meio da criação");
    const key = `${input.project}-${++this.seq}`;
    this.created.push({ ...input, key });
    this.issues.set(key, { status: this.o.initialStatus ?? "Backlog", comments: [] });
    if (this.loseNextCreateResponse) { this.loseNextCreateResponse = false; throw new Error("conexão perdida depois de criar"); }
    return { key };
  }

  async getIssueTypes(project: string): Promise<JiraIssueType[]> {
    this.enter("getIssueTypes", project);
    return this.o.issueTypes ?? DEFAULT_TYPES;
  }
}
