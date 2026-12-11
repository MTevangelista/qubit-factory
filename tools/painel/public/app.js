// Interface do painel. Tudo que vem do servidor (texto de agente, resumo de evento) entra por textContent.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Erro ${r.status}`);
  return j;
};
let selected = null;
let selectedGroup = null;
let selectedMission = null;
let selectedAgent = null;
let showBoard = false;
let agentsById = {};
const pick = (o) => { selected = o.task ?? null; selectedGroup = o.group ?? null; selectedMission = o.mission ?? null; showBoard = !!o.board; if (o.agent) selectedAgent = o.agent; };
let loading = false, again = false;

const OUTCOME = { done: 'concluída', failed: 'falhou', stopped: 'parada' };
const JOB = { approving: 'aguardando você', 'needs-human': 'precisa de você', 'mr-open': 'MR aberto', merged: 'mergeada', failed: 'falhou' };

function renderAgilista(a) {
  const box = $('agilista');
  box.replaceChildren();
  box.hidden = !a.available;
  if (!a.available) return;
  const label = el('label', 'switch');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = a.enabled;
  cb.addEventListener('change', async () => { cb.disabled = true; try { await api('/api/agilista', { enabled: cb.checked }); } catch (e) { alert(e.message); } refresh(); });
  label.append(cb, document.createTextNode(' Agilista (Jira)'));
  box.append(label, el('span', 'muted', a.mode === 'fake' ? ' Jira simulado (replay)' : a.enabled ? ' ligado' : ' desligado'));
}

function renderGroups(s) {
  $('groups-box').hidden = !(s.agilista && s.agilista.creation);
  const nav = $('groups');
  nav.replaceChildren();
  const list = s.initiatives || [];
  if (list.length) nav.append(el('h2', null, 'Iniciativas'));
  for (const g of list) {
    const b = el('button', 'item'); b.type = 'button';
    if (g.id === selectedGroup) b.setAttribute('aria-current', 'true');
    b.append(el('span', 't', g.title));
    const line = el('span', 's', 'agilista');
    if (g.pending) line.append(el('span', 'badge waiting', 'em andamento'));
    b.append(line);
    b.addEventListener('click', () => { pick({ group: g.id }); refresh(); });
    nav.append(b);
  }
}

const STATUS = { draft: 'aguardando sua decisão', creating: 'criando no Jira…', created: 'criada', partial: 'criação parada', discarded: 'descartada', superseded: 'substituída por outra versão' };
const openForms = new Map(); // proposalId -> () => conteúdo atual do cartão

function contentOf(p, box) {
  const val = (name) => box.querySelector(`[data-f="${name}"]`);
  return {
    story: { title: val('title').value, description: val('description').value, acceptanceCriteria: val('criteria').value.split('\n').map((x) => x.trim()).filter(Boolean) },
    subtasks: [...box.querySelectorAll('.sub')].filter((e) => !e.hidden).map((e) => ({ id: e.dataset.id, agent: e.dataset.agent, title: e.querySelector('[data-f=st]').value, description: e.querySelector('[data-f=sd]').value })),
  };
}

function previewText(preview) {
  return preview.map((i) => `${i.issueType} · ${i.project}${i.parentRef ? ' · pai: a Story acima' : ''}\nTítulo: ${i.summary}\nLabels: ${i.labels.join(', ')}\n${i.description}`).join('\n\n──────\n\n');
}

function renderProposal(g, p) {
  const box = el('section', `prop${p.status === 'draft' ? '' : ' closed'}`);
  const head = el('h3', null, `Proposta v${p.version} · ${p.id} · ${STATUS[p.status] || p.status}`);
  box.append(head);
  const editable = p.status === 'draft';
  const src = p.approved ? p.approved.content : p.content;
  const field = (labelText, node, name) => { const l = el('label', null, labelText); node.dataset.f = name; node.disabled = !editable; l.append(node); box.append(l); return node; };
  const input = (v) => { const i = el('input'); i.type = 'text'; i.maxLength = 200; i.value = v; return i; };
  const area = (v, rows) => { const t = el('textarea'); t.rows = rows; t.maxLength = 4000; t.value = v; return t; };
  field('Story · título', input(src.story.title), 'title');
  field('Story · descrição', area(src.story.description, 4), 'description');
  field('Critérios de aceite (um por linha)', area(src.story.acceptanceCriteria.join('\n'), 4), 'criteria');
  const keyOf = (slot) => (p.created && p.created.subtasks && p.created.subtasks[slot]) || '';
  for (const s of src.subtasks) {
    const sub = el('div', 'sub'); sub.dataset.id = s.id; sub.dataset.agent = s.agent;
    const hd = el('header'); hd.append(el('b', null, `Sub-Task ${s.id} · agente ${s.agent}${keyOf(s.id) ? ' · ' + keyOf(s.id) : ''}`));
    if (editable) { const rm = el('button', 'danger', 'Remover'); rm.type = 'button'; rm.addEventListener('click', () => { sub.hidden = true; box.dispatchEvent(new Event('change')); }); hd.append(rm); }
    if (p.status === 'created' && keyOf(s.id)) {
      if (p.queued && p.queued[s.id]) hd.append(el('span', 'badge done', 'na fila do agente'));
      else { const q = el('button', 'primary', 'Colocar na fila'); q.type = 'button'; q.addEventListener('click', async () => { q.disabled = true; try { await api(`/api/groups/${g.id}/proposals/${p.id}/queue`, { slot: s.id }); } catch (e) { alert(e.message); } refresh(); }); hd.append(q); }
    }
    sub.append(hd);
    const l1 = el('label', null, 'Título'); const t = input(s.title); t.dataset.f = 'st'; t.disabled = !editable; l1.append(t);
    const l2 = el('label', null, 'Descrição'); const d = area(s.description, 3); d.dataset.f = 'sd'; d.disabled = !editable; l2.append(d);
    sub.append(l1, l2); box.append(sub);
  }
  if (p.similar && p.similar.length) {
    const w = el('div', 'similar'); w.append(el('b', null, 'Cards parecidos já existentes (não bloqueia a criação): '));
    w.append(document.createTextNode(p.similar.map((x) => `${x.key} "${x.summary}"`).join(' · ')));
    box.append(w);
  }
  if (p.error) box.append(el('p', 'error', p.error));
  const det = el('details'); det.append(el('summary', null, 'O que será enviado ao Jira (exato)'));
  const pre = el('pre', null, previewText(p.preview)); det.append(pre); box.append(det);
  const err = el('p', 'error'); err.hidden = true; box.append(err);
  const keys = Object.entries(p.created && p.created.subtasks || {}).map(([k, v]) => v);
  if (p.created && p.created.story) box.append(el('p', 'keys', `Criados: Story ${p.created.story}${keys.length ? ' · ' + keys.join(', ') : ''}`));
  const bar = el('div', 'buttons');
  const act = (label, cls, fn) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; err.hidden = true; try { await fn(); } catch (e) { err.textContent = e.message; err.hidden = false; b.disabled = false; return; } refresh(); }); bar.append(b); };
  const url = (w) => `/api/groups/${g.id}/proposals/${p.id}/${w}`;
  if (editable) {
    let timer = null;
    box.addEventListener('change', () => { clearTimeout(timer); timer = setTimeout(async () => { try { const v = await api(url('edit'), { content: contentOf(p, box) }); pre.textContent = previewText(v.preview); err.hidden = true; } catch (e) { err.textContent = e.message; err.hidden = false; } }, 250); });
    act('Criar', 'primary', () => api(url('approve'), { content: contentOf(p, box) }));
    act('Pedir outra versão', '', () => askAnother(url('another'), () => contentOf(p, box)));
    act('Descartar', 'danger', () => api(url('discard'), {}));
  }
  if (p.status === 'partial') act('Retomar criação', 'primary', () => api(url('retry'), {}));
  if (p.status === 'created' && !(p.queued && Object.keys(p.queued).length)) act('Distribuir entre os agentes (coordenador)', '', async () => { const r = await api('/api/missions', { description: g.initiative, groupId: g.id, proposalId: p.id }); pick({ mission: r.id }); });
  if (bar.children.length) box.append(bar);
  return box;
}

function renderGroup(d) {
  const main = $('main');
  const keep = main.scrollTop;
  const active = document.activeElement;
  const editing = active && main.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
  if (editing) return; // não atropela quem está digitando; o próximo evento redesenha
  main.replaceChildren();
  const head = el('div', 'head'); const left = el('div');
  left.append(el('h2', null, d.title), el('p', 'muted', `Grupo do agilista${d.drafting ? ' · redigindo…' : ''}`));
  head.append(left); main.append(head);
  const chatCard = el('section', 'card'); chatCard.append(el('h3', null, 'Conversa'));
  const chat = el('div', 'chat'); chat.setAttribute('role', 'log');
  for (const m of d.messages) {
    const b = el('div', `msg ${m.from} ${m.from !== 'pessoa' ? m.kind : ''}`);
    if (m.from === 'agilista') b.append(el('b', null, m.kind === 'warning' ? 'Agilista · aviso ' : 'Agilista '), document.createTextNode(m.text)); else b.textContent = m.text;
    chat.append(b);
  }
  chatCard.append(chat); main.append(chatCard);
  for (const p of d.proposals) if (p.status !== 'superseded' && p.status !== 'discarded') main.append(renderProposal(d, p));
  main.scrollTop = keep;
}

const TASK_STATE = {
  'waiting-deps': 'esperando dependência', blocked: 'bloqueada', queued: 'na fila', 'waiting-group': 'esperando grupo exclusivo', running: 'fazendo',
  'awaiting-person': 'esperando você', 'mr-open': 'MR aberto', failed: 'falhou', cancelled: 'cancelada',
};
const stClass = (st) => (st === 'mr-open' ? 'done' : st === 'failed' || st === 'blocked' || st === 'cancelled' ? 'failed' : st === 'running' ? 'running' : 'waiting');

function openTask(agentId, taskId) { pick({ task: taskId, agent: agentId }); refresh(); }

function renderBoard(b) {
  const main = $('main');
  main.replaceChildren();
  const head = el('div', 'head'); const left = el('div');
  left.append(el('h2', null, 'Time'), el('p', 'muted', 'Tarefas de todos os agentes, por estado'));
  head.append(left); main.append(head);
  const grid = el('div', 'board');
  for (const col of b.columns) {
    const c = el('section', 'col'); c.setAttribute('aria-label', col.label);
    c.append(el('h3', null, `${col.label} (${col.cards.length})`));
    for (const card of col.cards) {
      const x = el('button', 'item card-item'); x.type = 'button';
      x.append(el('span', 't', card.title));
      x.append(el('span', 's', [card.agentName, card.jiraKey, card.missionTitle].filter(Boolean).join(' · ')));
      if (card.reason) x.append(el('span', 's reason', card.reason));
      if (card.taskId) x.addEventListener('click', () => openTask(card.agentId, card.taskId));
      else x.disabled = true;
      c.append(x);
    }
    if (!col.cards.length) c.append(el('p', 'muted', '—'));
    grid.append(c);
  }
  main.append(grid);
}

const planContent = (box) => ({
  tasks: [...box.querySelectorAll('.ptask')].filter((e) => !e.hidden).map((e) => {
    const t = { id: e.dataset.id, agent: e.dataset.agent, title: e.querySelector('[data-f=pt]').value, description: e.querySelector('[data-f=pd]').value, dependsOn: [...e.querySelectorAll('input[data-dep]:checked')].map((i) => i.dataset.dep) };
    if (e.dataset.jira) t.jiraKey = e.dataset.jira;
    return t;
  }),
});

function renderPlan(d, p) {
  const PLAN_STATUS = { draft: 'aguardando sua decisão', approved: 'aprovado', discarded: 'descartado', superseded: 'substituído por outra versão' };
  const box = el('section', `prop${p.status === 'draft' ? '' : p.status === 'approved' ? ' approved' : ' closed'}`);
  box.append(el('h3', null, `Plano v${p.version} · ${p.id} · ${PLAN_STATUS[p.status] || p.status}`));
  const editable = p.status === 'draft';
  const url = (w) => `/api/missions/${d.id}/plans/${p.id}/${w}`;
  const err = el('p', 'error'); err.hidden = true;
  for (const t of p.tasks) {
    const sub = el('div', `sub ptask${editable ? '' : ' state-' + t.state}`); sub.dataset.id = t.id; sub.dataset.agent = t.agent; if (t.jiraKey) sub.dataset.jira = t.jiraKey;
    const hd = el('header');
    hd.append(el('b', null, `${t.id} · ${t.agentName}${t.jiraKey ? ' · ' + t.jiraKey : ''}`));
    if (!editable && p.status === 'approved') {
      hd.append(el('span', `badge ${stClass(t.state)}`, TASK_STATE[t.state] || t.state));
      if (t.mr) { const a = el('a', null, 'MR'); a.href = t.mr; a.target = '_blank'; a.rel = 'noopener noreferrer'; hd.append(a); }
      if (t.panelTaskId) { const o = el('button', null, 'Abrir tarefa'); o.type = 'button'; o.addEventListener('click', () => openTask(t.agent, t.panelTaskId)); hd.append(o); }
      const decide = (label, cls, w) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; err.hidden = true; try { await api(`/api/missions/${d.id}/plans/${p.id}/tasks/${t.id}/${w}`, {}); } catch (e) { err.textContent = e.message; err.hidden = false; } refresh(); }); hd.append(b); };
      if (t.state === 'blocked') decide('Liberar mesmo assim', 'primary', 'release');
      if (!t.panelTaskId && t.state !== 'cancelled') decide('Cancelar', 'danger', 'cancel');
    }
    if (editable) { const rm = el('button', 'danger', 'Remover'); rm.type = 'button'; rm.addEventListener('click', () => { sub.hidden = true; box.dispatchEvent(new Event('change')); }); hd.append(rm); }
    sub.append(hd);
    if (!editable && t.reason) sub.append(el('p', 'reason', t.reason));
    const l1 = el('label', null, 'Título'); const ti = el('input'); ti.type = 'text'; ti.maxLength = 200; ti.value = t.title; ti.dataset.f = 'pt'; ti.disabled = !editable || !!t.jiraKey; l1.append(ti);
    const l2 = el('label', null, 'Descrição'); const de = el('textarea'); de.rows = 3; de.maxLength = 4000; de.value = t.description; de.dataset.f = 'pd'; de.disabled = !editable || !!t.jiraKey; l2.append(de);
    sub.append(l1, l2);
    const deps = el('div', 'deps'); deps.append(el('span', 'muted', 'Só começa depois do MR aberto de: '));
    const others = p.tasks.filter((o) => o.id !== t.id);
    if (!others.length) deps.append(el('span', 'muted', '—'));
    for (const o of others) {
      const l = el('label', 'dep'); const c = el('input'); c.type = 'checkbox'; c.dataset.dep = o.id; c.checked = t.dependsOn.includes(o.id); c.disabled = !editable;
      l.append(c, document.createTextNode(` ${o.id} (${o.agentName})`)); deps.append(l);
    }
    sub.append(deps);
    box.append(sub);
  }
  box.append(err);
  const bar = el('div', 'buttons');
  const act = (label, cls, fn) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; err.hidden = true; try { await fn(); } catch (e) { err.textContent = e.message; err.hidden = false; b.disabled = false; return; } refresh(); }); bar.append(b); };
  if (editable) {
    let timer = null;
    box.addEventListener('change', () => { clearTimeout(timer); timer = setTimeout(async () => { try { await api(url('edit'), { content: planContent(box) }); err.hidden = true; } catch (e) { err.textContent = e.message; err.hidden = false; } }, 250); });
    act('Aprovar e enfileirar', 'primary', () => api(url('approve'), { content: planContent(box) }));
    act('Pedir outra versão', '', () => askAnother(url('another'), () => planContent(box)));
    act('Descartar', 'danger', () => api(url('discard'), {}));
  }
  if (bar.children.length) box.append(bar);
  return box;
}

function renderMission(d) {
  const main = $('main');
  const keep = main.scrollTop;
  const active = document.activeElement;
  if (active && main.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return; // não atropela quem está digitando
  main.replaceChildren();
  const ap = d.plans.find((p) => p.status === 'approved');
  const head = el('div', 'head'); const left = el('div');
  left.append(el('h2', null, d.title), el('p', 'muted', `Iniciativa do coordenador${d.drafting ? ' · redigindo…' : ''}${d.source ? ' · base: Sub-Tasks da proposta do agilista' : ''}`));
  head.append(left);
  if (ap) {
    const sc = ap.score;
    const score = el('div', 'score'); score.setAttribute('role', 'status');
    score.append(el('b', null, `${sc.mrOpen} de ${sc.total} MRs abertos`));
    const bar = el('progress'); bar.max = Math.max(sc.total, 1); bar.value = sc.mrOpen; score.append(bar);
    score.append(el('span', 'muted', `${sc.running} fazendo · ${sc.blocked} bloqueada(s) · ${sc.failed} falhou`));
    head.append(score);
  }
  main.append(head);
  for (const p of d.plans) if (p.status === 'draft' || p.status === 'approved') main.append(renderPlan(d, p));
  if (ap) {
    const act = el('section', 'card'); act.append(el('h3', null, 'Atividade dos agentes'));
    for (const t of ap.tasks) {
      const row = el('div', 'act');
      row.append(el('b', null, `${t.agentName} · ${t.id}`), el('span', `badge ${stClass(t.state)}`, TASK_STATE[t.state] || t.state));
      for (const m of t.recent) row.append(el('div', `msg ${m.from} ${m.kind}`, m.text.slice(0, 300)));
      if (!t.recent.length) row.append(el('div', 'muted', t.reason || 'sem atividade ainda'));
      act.append(row);
    }
    main.append(act);
  }
  const chatCard = el('section', 'card'); chatCard.append(el('h3', null, 'Conversa'));
  const chat = el('div', 'chat'); chat.setAttribute('role', 'log');
  for (const m of d.messages) {
    const b = el('div', `msg ${m.from} ${m.from !== 'pessoa' ? m.kind : ''}`);
    if (m.from === 'coordenador') b.append(el('b', null, m.kind === 'warning' ? 'Coordenador · aviso ' : 'Coordenador '), document.createTextNode(m.text)); else b.textContent = m.text;
    chat.append(b);
  }
  chatCard.append(chat); main.append(chatCard);
  main.scrollTop = keep;
}

function askAnother(url, getContent) {
  const dlg = $('another-dialog'), note = $('another-note'), err = $('another-error');
  note.value = ''; err.hidden = true;
  dlg.showModal();
  return new Promise((resolve) => {
    const form = $('another-form');
    const done = () => { form.onsubmit = null; $('another-cancel').onclick = null; dlg.close(); resolve(); };
    $('another-cancel').onclick = done;
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      try { await api(url, { note: note.value, content: getContent() }); done(); }
      catch (e) { err.textContent = e.message; err.hidden = false; }
    };
  });
}

const AGENT_STATUS = { idle: 'ocioso', running: 'fazendo', 'waiting-group': 'esperando grupo exclusivo', blocked: 'bloqueado', disabled: 'desabilitado' };

function renderAgents(s) {
  agentsById = Object.fromEntries(s.agents.map((a) => [a.id, a]));
  const nav = $('agents');
  nav.replaceChildren();
  for (const a of s.agents) {
    const b = el('button', 'item agent-item'); b.type = 'button';
    if (a.id === selectedAgent && !showBoard && !selectedMission && !selectedGroup) b.setAttribute('aria-current', 'true');
    b.append(el('span', 't', a.name));
    const line = el('span', 's', [a.profile, a.exclusiveGroup ? `grupo ${a.exclusiveGroup}` : ''].filter(Boolean).join(' · ') || a.id);
    line.append(el('span', `badge st-${a.status}`, AGENT_STATUS[a.status] || a.status));
    if (a.queued) line.append(el('span', 'badge', `${a.queued} na fila`));
    b.append(line);
    if (a.reason) { b.append(el('span', 's reason', a.reason)); b.title = a.reason; }
    if (a.status === 'disabled') b.disabled = true; else b.addEventListener('click', () => { pick({ agent: a.id }); refresh(); });
    nav.append(b);
    if (a.status !== 'disabled') {
      // dashboard e escritório do repositório do agente, servidos pelo próprio painel (as ações entram nesta fila)
      const links = el('div', 'agent-links');
      const id = encodeURIComponent(a.id);
      const d = el('a', null, 'Dashboard'); d.href = `/f/${id}/dashboard.html`; d.setAttribute('aria-label', `Dashboard de ${a.name}`);
      const o = el('a', null, 'Escritório'); o.href = `/f/${id}/office.html`; o.setAttribute('aria-label', `Escritório de ${a.name}`);
      links.append(d, document.createTextNode(' · '), o);
      nav.append(links);
    }
  }
  $('desc-label').textContent = `Nova tarefa para ${s.agent.name}`;
  $('send-btn').textContent = `Enviar a ${s.agent.name}`;
  $('send-btn').disabled = !!(agentsById[selectedAgent] && agentsById[selectedAgent].status === 'disabled');
  $('open-board').setAttribute('aria-current', showBoard ? 'true' : 'false');
}

function renderMissions(s) {
  const nav = $('missions');
  nav.replaceChildren();
  const list = s.missions || [];
  $('missions-box').hidden = !(s.agilista && s.agilista.coordinator);
  if (list.length) nav.append(el('h2', null, 'Iniciativas do time'));
  for (const m of list) {
    const b = el('button', 'item'); b.type = 'button';
    if (m.id === selectedMission) b.setAttribute('aria-current', 'true');
    b.append(el('span', 't', m.title));
    const line = el('span', 's', 'coordenador');
    if (m.score) line.append(el('span', 'badge done', `${m.score.mrOpen} de ${m.score.total} MRs`));
    if (m.pending) line.append(el('span', 'badge waiting', 'aguardando você'));
    b.append(line);
    b.addEventListener('click', () => { pick({ mission: m.id }); refresh(); });
    nav.append(b);
  }
}

function renderQueue(s) {
  if (!selectedAgent || !agentsById[selectedAgent]) selectedAgent = s.agent.id;
  renderAgents(s);
  renderMissions(s);
  renderGroups(s);
  renderAgilista(s.agilista || { available: false });
  $('agent-sub').textContent = s.agent.replay ? 'modo replay (demonstração, sem job real)' : 'cada agente roda 1 job por vez';
  const nav = $('queue');
  nav.replaceChildren();
  const group = (title, items, sub) => {
    if (!items.length) return;
    nav.append(el('h2', null, title));
    for (const t of items) {
      const b = el('button', 'item'); b.type = 'button';
      if (t.id === selected) b.setAttribute('aria-current', 'true');
      b.append(el('span', 't', t.title));
      const line = el('span', 's', sub(t));
      if (t.jobStatus && JOB[t.jobStatus] && (t.jobStatus === 'approving' || t.jobStatus === 'needs-human')) line.append(el('span', 'badge waiting', JOB[t.jobStatus]));
      b.append(line);
      b.addEventListener('click', () => { pick({ task: t.id }); refresh(); });
      nav.append(b);
    }
  };
  group('Rodando', s.running, () => 'em execução');
  group('Na fila', s.queued, (t) => t.waitingGroup ? 'esperando o grupo exclusivo' : `posição ${t.position}`);
  group('Concluídas', s.done, (t) => `${OUTCOME[t.outcome] || ''}${t.jobId ? ' · ' + t.jobId : ''}`);
  if (!s.running.length && !s.queued.length && !s.done.length) nav.append(el('p', 'empty', 'Nenhuma tarefa ainda.'));
}

function renderDetail(d) {
  const main = $('main');
  const keep = main.scrollTop;
  const nearEnd = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
  main.replaceChildren();
  if (!d) { main.append(el('p', 'empty', 'Escolha uma tarefa na fila ou envie uma nova.')); return; }
  const head = el('div', 'head');
  const left = el('div');
  left.append(el('h2', null, d.task.title));
  const sub = [d.task.jobId, d.jobLabel, d.activity === 'running' ? 'rodando' : d.activity === 'queued' ? 'na fila' : ''].filter(Boolean).join(' · ');
  const subEl = el('p', 'muted', sub);
  if (d.mr) { subEl.append(' · '); const a = el('a', null, 'Abrir MR'); a.href = d.mr; a.target = '_blank'; a.rel = 'noopener noreferrer'; subEl.append(a); }
  left.append(subEl);
  head.append(left);
  const buttons = el('div', 'buttons');
  const act = (label, cls, fn) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; try { await fn(); } catch (e) { alert(e.message); } refresh(); }); buttons.append(b); };
  if (d.actions.stop) act('Parar', 'danger', () => api(`/api/tasks/${d.task.id}/stop`, {}));
  if (d.actions.approve) act('Aprovar', 'primary', () => api(`/api/tasks/${d.task.id}/approve`, {}));
  if (d.actions.rework) act('Pedir ajuste', '', async () => { await askNote(d.task.id); });
  head.append(buttons);
  main.append(head);

  const grid = el('div', 'grid');
  const chatCard = el('section', 'card'); chatCard.append(el('h3', null, 'Conversa'));
  const chat = el('div', 'chat'); chat.setAttribute('role', 'log');
  for (const m of d.task.messages) {
    const b = el('div', `msg ${m.from} ${m.from !== 'pessoa' ? m.kind : ''}`);
    if (m.from === 'agilista') { b.append(el('b', null, m.kind === 'warning' ? 'Agilista · aviso ' : 'Agilista '), document.createTextNode(m.text)); chat.append(b); continue; }
    if (m.kind === 'tool') { b.append(el('b', null, m.tool + ' '), document.createTextNode(m.text)); } else b.textContent = m.text;
    chat.append(b);
  }
  chatCard.append(chat);
  const side = el('section', 'card'); side.append(el('h3', null, 'Linha do tempo'));
  if (!d.timeline.items.length) side.append(el('p', 'muted', 'Sem eventos ainda.'));
  const ol = el('ol', 'tl');
  for (const it of d.timeline.items) {
    const li = el('li', `${it.status}${it.live ? ' live' : ''}`);
    li.append(el('span', 'dot'));
    const txt = el('span', null, it.label);
    if (it.ts) txt.title = it.ts;
    li.append(txt);
    ol.append(li);
  }
  side.append(ol);
  if (d.timeline.source === 'job') side.append(el('p', 'src', 'Job sem events.jsonl: estado lido do job.json.'));
  grid.append(chatCard, side);
  main.append(grid);
  main.scrollTop = nearEnd ? main.scrollHeight : keep;
}

function askNote(taskId) {
  const dlg = $('rework-dialog'), note = $('note'), err = $('rework-error');
  note.value = ''; err.hidden = true;
  dlg.showModal();
  return new Promise((resolve) => {
    const form = $('rework-form');
    const done = () => { form.onsubmit = null; $('rework-cancel').onclick = null; dlg.close(); resolve(); };
    $('rework-cancel').onclick = done;
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      try { await api(`/api/tasks/${taskId}/rework`, { note: note.value }); done(); }
      catch (e) { err.textContent = e.message; err.hidden = false; }
    };
  });
}

async function refresh() {
  if (loading) { again = true; return; }
  loading = true;
  try {
    const s = await api(`/api/state${selectedAgent ? `?agent=${encodeURIComponent(selectedAgent)}` : ''}`);
    renderQueue(s);
    if (showBoard) {
      renderBoard(await api('/api/board'));
    } else if (selectedMission) {
      try { renderMission(await api(`/api/missions/${selectedMission}`)); } catch { selectedMission = null; renderDetail(null); }
    } else if (selectedGroup) {
      try { renderGroup(await api(`/api/groups/${selectedGroup}`)); } catch { selectedGroup = null; renderDetail(null); }
    } else if (selected) {
      try { const d = await api(`/api/tasks/${selected}`); if (d.agentId && d.agentId !== selectedAgent) { selectedAgent = d.agentId; again = true; } renderDetail(d); } catch { selected = null; renderDetail(null); }
    }
  } catch (e) { console.error(e); }
  loading = false;
  if (again) { again = false; refresh(); }
}

$('new-task').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('new-error'); err.hidden = true;
  try {
    const r = await api('/api/tasks', { agentId: selectedAgent, description: $('desc').value });
    $('desc').value = ''; pick({ task: r.id }); refresh();
  } catch (e) { err.textContent = e.message; err.hidden = false; }
});

$('open-board').addEventListener('click', () => { pick({ board: true }); refresh(); });

$('new-mission').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('mission-error'); err.hidden = true;
  try {
    const r = await api('/api/missions', { description: $('mission-desc').value });
    $('mission-desc').value = ''; pick({ mission: r.id }); refresh();
  } catch (e) { err.textContent = e.message; err.hidden = false; }
});

// Link vindo do dashboard/escritório ("ver no painel"): /?agent=<id>&task=<id> abre a conversa da tarefa.
{
  const q = new URLSearchParams(location.search), t = q.get('task'), a = q.get('agent');
  if (t || a) { pick({ ...(t ? { task: t } : {}), ...(a ? { agent: a } : {}) }); history.replaceState(null, '', '/'); }
}
const es = new EventSource('/api/stream');
es.onmessage = () => refresh();
refresh();

$('new-group').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('group-error'); err.hidden = true;
  try {
    const r = await api('/api/groups', { description: $('initiative').value });
    $('initiative').value = ''; pick({ group: r.id }); refresh();
  } catch (e) { err.textContent = e.message; err.hidden = false; }
});
