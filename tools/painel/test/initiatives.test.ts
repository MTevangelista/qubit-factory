import assert from "node:assert/strict";
import { test } from "node:test";
import { CannedDrafter, type DraftRequest, type Drafter } from "../src/agilista/drafter.js";
import { Initiatives, type Group } from "../src/agilista/initiatives.js";
import { FakeJiraClient } from "../src/agilista/jira-client.js";
import { validateContent, type Parsed, type ProposalContent } from "../src/agilista/proposal.js";
import { Painel, UserError } from "../src/service.js";
import { draft, FakeRunner, tmpRepo, until } from "./helpers.js";

const target = { project: "PP", storyType: "Story", subtaskType: "Sub-task" };
const agents = [{ id: "devIos", label: "Dev iOS" }];

class ScriptedDrafter implements Drafter {
  readonly requests: DraftRequest[] = [];
  constructor(private readonly replies: Array<Parsed<ProposalContent>> = []) {}
  async draft(req: DraftRequest): Promise<Parsed<ProposalContent>> {
    this.requests.push(req);
    return this.replies.shift() ?? validateContent(draft(), { agents: ["devIos"], withIds: false });
  }
}

function setup(o: { drafter?: Drafter; initial?: Group[] } = {}) {
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const drafter = o.drafter ?? new ScriptedDrafter();
  const ini = new Initiatives({ client, drafter, agents, target, ...(o.initial ? { initial: o.initial } : {}) });
  return { client, ini, drafter };
}

/** Cria o grupo e espera a proposta ficar pronta. */
async function proposed(ini: Initiatives, text = "Login com biometria") {
  const g = ini.create(text);
  await ini.idle();
  const d = ini.detail(g.id)!;
  return { g, d, p: d.proposals[0]! };
}

const editedContent = (p: { content: ProposalContent }) => {
  const c = structuredClone(p.content);
  c.story.title = "Login com Face ID (editado)";
  c.story.acceptanceCriteria = ["Critério novo"];
  c.subtasks = [{ ...c.subtasks[1]!, title: "Fallback (editado)" }];
  return c;
};

test("proposta: o redator roda sem Jira de escrita; o cartão mostra a prévia exata e nada é criado sozinho", async () => {
  const { ini, client } = setup();
  const { p, d } = await proposed(ini);
  assert.equal(p.status, "draft");
  assert.equal(p.preview.length, 3); // Story + 2 Sub-Tasks
  assert.deepEqual(p.preview.map((i) => i.issueType), ["Story", "Sub-task", "Sub-task"]);
  assert.equal(client.created.length, 0);
  assert.ok(d.messages.some((m) => /Nada é criado antes do seu clique/.test(m.text)));
  // editar e pedir a prévia também não cria nada
  const view = ini.edit(d.id, p.id, editedContent(p));
  assert.equal(view.preview[0]!.summary, "Login com Face ID (editado)");
  assert.equal(client.created.length, 0);
  assert.ok(!client.calls.some((c) => c.startsWith("createIssue")));
});

test("proposta inválida do redator vira aviso visível e nenhuma proposta", async () => {
  const { ini, client } = setup({ drafter: new ScriptedDrafter([{ ok: false, error: "story.acceptanceCriteria: precisa de pelo menos um critério de aceite" }]) });
  const g = ini.create("algo");
  await ini.idle();
  const d = ini.detail(g.id)!;
  assert.equal(d.proposals.length, 0);
  assert.equal(d.drafting, false);
  assert.ok(d.messages.some((m) => m.kind === "warning" && /critério de aceite/.test(m.text) && /Nada foi criado/.test(m.text)));
  assert.equal(client.created.length, 0);
});

test("Criar usa exatamente o conteúdo editado: Story antes das Sub-Tasks, com a Story como pai", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  const edited = editedContent(p);
  ini.approve(g.id, p.id, edited);
  await ini.idle();
  const after = ini.detail(g.id)!.proposals[0]!;
  assert.equal(after.status, "created");
  assert.deepEqual(client.created.map((c) => c.issueType), ["Story", "Sub-task"]); // uma Sub-Task foi removida
  const [st, sb] = client.created;
  assert.equal(st!.summary, "Login com Face ID (editado)");
  assert.match(st!.description, /Critérios de aceite\*\*\n- Critério novo$/);
  assert.equal(st!.parent, undefined);
  assert.equal(sb!.summary, "Fallback (editado)");
  assert.equal(sb!.parent, st!.key);
  assert.equal(sb!.project, "PP");
  for (const c of client.created) assert.ok(c.labels.includes(`qubit-p-${p.id}`));
  // a ordem das chamadas ao Jira: tipos, busca do marcador, Story, Sub-Task
  const ops = client.calls.map((c) => c.split(" ")[0]);
  assert.deepEqual(ops.filter((o) => o === "createIssue"), ["createIssue", "createIssue"]);
  assert.ok(ops.indexOf("getIssueTypes") < ops.indexOf("createIssue"));
  assert.ok(ops.indexOf("searchIssues") < ops.indexOf("createIssue"));
});

test("depois de Criar, mudar o rascunho não muda o que foi aprovado", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  ini.approve(g.id, p.id);
  await ini.idle();
  assert.throws(() => ini.edit(g.id, p.id, editedContent(p)), UserError);
  assert.equal(client.created[0]!.summary, "Login com biometria");
});

test("criação não repete: clicar Criar duas vezes não duplica", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  ini.approve(g.id, p.id);
  assert.throws(() => ini.approve(g.id, p.id), UserError);
  await ini.idle();
  assert.equal(client.created.length, 3);
});

test("retomada: falha no meio e Retomar cria só o que falta, sem duplicar", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  client.failCreateWhenCount = 1; // só a Story passa; a Sub-Task seguinte falha
  ini.approve(g.id, p.id);
  await ini.idle();
  client.failCreateWhenCount = null;
  let cur = ini.detail(g.id)!.proposals[0]!;
  if (cur.status === "created") assert.fail("deveria ter parado no meio");
  assert.equal(cur.status, "partial");
  assert.ok(cur.created.story);
  const storyKey = cur.created.story;
  assert.equal(client.created.length, 1);
  ini.retry(g.id, p.id);
  await ini.idle();
  cur = ini.detail(g.id)!.proposals[0]!;
  assert.equal(cur.status, "created");
  assert.equal(client.created.length, 3); // Story + 2 Sub-Tasks, nenhuma repetida
  assert.equal(client.created.filter((c) => c.issueType === "Story").length, 1);
  assert.ok(client.created.slice(1).every((c) => c.parent === storyKey));
  assert.equal(new Set(client.created.map((c) => c.summary)).size, 3);
});

test("retomada: resposta perdida depois do Jira criar (estado local sem a chave) é achada pelo marcador", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  client.loseNextCreateResponse = true; // a Story é criada no Jira, mas o painel não recebe a chave
  ini.approve(g.id, p.id);
  await ini.idle();
  assert.equal(ini.detail(g.id)!.proposals[0]!.status, "partial");
  assert.equal(ini.detail(g.id)!.proposals[0]!.created.story, undefined);
  assert.equal(client.created.length, 1);
  ini.retry(g.id, p.id);
  await ini.idle();
  const cur = ini.detail(g.id)!.proposals[0]!;
  assert.equal(cur.status, "created");
  assert.equal(client.created.filter((c) => c.issueType === "Story").length, 1); // não recriou a Story
  assert.equal(cur.created.story, client.created[0]!.key);
  assert.equal(client.created.length, 3);
});

test("retomada depois de reiniciar o painel: 'creating' vira 'partial' e Retomar completa", async () => {
  const a = setup();
  const { g, p } = await proposed(a.ini);
  a.client.failOn.add("createIssue");
  a.ini.approve(g.id, p.id);
  await a.ini.idle();
  const saved = JSON.parse(JSON.stringify(a.ini.snapshot())) as Group[];
  saved[0]!.proposals[0]!.status = "creating"; // o processo morreu no meio
  const b = new Initiatives({ client: a.client, drafter: new ScriptedDrafter(), agents, target, initial: saved });
  assert.equal(b.detail(g.id)!.proposals[0]!.status, "partial");
  assert.match(b.detail(g.id)!.proposals[0]!.error!, /reiniciado/);
  a.client.failOn.clear();
  b.retry(g.id, p.id);
  await b.idle();
  assert.equal(b.detail(g.id)!.proposals[0]!.status, "created");
  assert.equal(a.client.created.length, 3);
});

test("se a busca do marcador falha, nada é criado (sem saber o que existe, criar poderia duplicar)", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  client.failOn.add("searchIssues");
  ini.approve(g.id, p.id);
  await ini.idle();
  assert.equal(client.created.length, 0);
  assert.equal(ini.detail(g.id)!.proposals[0]!.status, "partial");
});

test("tipos de issue ausentes no projeto: erro claro e nada criado", async () => {
  const client = new FakeJiraClient({ statuses: ["Backlog"], issueTypes: [{ id: "1", name: "Task", subtask: false }] });
  const ini = new Initiatives({ client, drafter: new ScriptedDrafter(), agents, target });
  const { g, p } = await proposed(ini);
  ini.approve(g.id, p.id);
  await ini.idle();
  assert.equal(client.created.length, 0);
  assert.match(ini.detail(g.id)!.proposals[0]!.error!, /não tem o tipo "Story"/);
});

test("Descartar: nada é criado e a proposta fecha", async () => {
  const { ini, client } = setup();
  const { g, p } = await proposed(ini);
  ini.discard(g.id, p.id);
  await ini.idle();
  assert.equal(ini.detail(g.id)!.proposals[0]!.status, "discarded");
  assert.equal(client.created.length, 0);
  assert.throws(() => ini.approve(g.id, p.id), UserError);
});

test("Pedir outra versão: a nota e a versão anterior (com as edições) vão ao redator; a velha é substituída e nada é criado", async () => {
  const drafter = new ScriptedDrafter();
  const { ini, client } = setup({ drafter });
  const { g, p } = await proposed(ini);
  ini.requestAnother(g.id, p.id, "separe a parte de testes", editedContent(p));
  await ini.idle();
  const d = ini.detail(g.id)!;
  assert.deepEqual(d.proposals.map((x) => x.status), ["superseded", "draft"]);
  assert.equal(d.proposals[1]!.version, 2);
  assert.equal(d.proposals[1]!.note, "separe a parte de testes");
  assert.notEqual(d.proposals[1]!.id, p.id);
  assert.equal(drafter.requests[1]!.note, "separe a parte de testes");
  assert.equal(drafter.requests[1]!.previous!.story.title, "Login com Face ID (editado)");
  assert.equal(client.created.length, 0);
  assert.throws(() => ini.requestAnother(g.id, p.id, "de novo"), UserError); // a antiga não aceita mais decisão
  assert.throws(() => ini.requestAnother(g.id, d.proposals[1]!.id, "   "), /Escreva a nota/);
});

test("edição inválida é recusada (campo vazio, Sub-Task nova, agente trocado) e o rascunho fica como estava", async () => {
  const { ini } = setup();
  const { g, p } = await proposed(ini);
  const bad = structuredClone(p.content);
  bad.story.title = "";
  assert.throws(() => ini.edit(g.id, p.id, bad), /Edição inválida/);
  const add = structuredClone(p.content);
  add.subtasks.push({ id: "s7", agent: "devIos", title: "x", description: "y" });
  assert.throws(() => ini.approve(g.id, p.id, add), /Edição inválida/);
  assert.equal(ini.detail(g.id)!.proposals[0]!.status, "draft");
  assert.equal(ini.detail(g.id)!.proposals[0]!.content.story.title, "Login com biometria");
});

test("cards parecidos aparecem como aviso e não bloqueiam a criação", async () => {
  const { ini, client } = setup();
  client.existing.push({ key: "PP-7", summary: "Fallback para senha", labels: [] });
  const { g, p } = await proposed(ini);
  assert.deepEqual(p.similar.map((s) => s.key), ["PP-7"]);
  ini.approve(g.id, p.id);
  await ini.idle();
  assert.equal(ini.detail(g.id)!.proposals[0]!.status, "created");
});

test("falha na busca de parecidos vira aviso e a proposta segue", async () => {
  const { ini, client } = setup();
  client.failOn.add("searchIssues");
  const { d, p } = await proposed(ini);
  assert.equal(p.status, "draft");
  assert.deepEqual(p.similar, []);
  assert.ok(d.messages.some((m) => m.kind === "warning" && /parecidos/.test(m.text)));
});

test("tarefa na fila: a Sub-Task criada vira `/qubit <CHAVE> <descrição>` do agente dono, uma vez só", async () => {
  const repo = tmpRepo();
  const client = new FakeJiraClient({ statuses: ["Backlog"] });
  const ini = new Initiatives({ client, drafter: new ScriptedDrafter(), agents, target });
  const runner = new FakeRunner();
  const painel = new Painel({ repo, model: "m", runner, initiatives: ini });
  const { g, p } = await proposed(ini);
  assert.throws(() => ini.queueSubtask(g.id, p.id, "s1"), /ainda não foram todos criados/); // antes de criar
  ini.approve(g.id, p.id);
  await ini.idle();
  const cur = ini.detail(g.id)!.proposals[0]!;
  const key = cur.created.subtasks.s1!;
  const taskId = ini.queueSubtask(g.id, p.id, "s1");
  assert.equal(painel.detail(taskId)!.task.title.startsWith(`${key} Tela de biometria no app`), true);
  await until(() => runner.started.length === 1);
  assert.match(runner.started[0]!.prompt, new RegExp(`^/qubit ${key} Tela de biometria no app\\. Implementar a tela\\.$`));
  assert.equal(painel.list().running.length, 1);
  assert.throws(() => ini.queueSubtask(g.id, p.id, "s1"), /já foi para a fila/);
  assert.throws(() => ini.queueSubtask(g.id, p.id, "s9"), /desconhecida/);
  runner.finish("r1");
});

test("replay: o redator de demonstração gera uma proposta válida", async () => {
  const r = await new CannedDrafter("devIos").draft({ initiative: "Notificações push\ncom detalhes" });
  assert.ok(r.ok);
});
