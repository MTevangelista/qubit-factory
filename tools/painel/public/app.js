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

function renderQueue(s) {
  renderAgilista(s.agilista || { available: false });
  $('agent-name').textContent = s.agent.name;
  $('agent-sub').textContent = s.agent.replay ? 'modo replay (demonstração, sem job real)' : '1 job por vez';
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
      b.addEventListener('click', () => { selected = t.id; refresh(); });
      nav.append(b);
    }
  };
  group('Rodando', s.running, () => 'em execução');
  group('Na fila', s.queued, (t) => `posição ${t.position}`);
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
    const s = await api('/api/state');
    renderQueue(s);
    if (selected) {
      try { renderDetail(await api(`/api/tasks/${selected}`)); } catch { selected = null; renderDetail(null); }
    }
  } catch (e) { console.error(e); }
  loading = false;
  if (again) { again = false; refresh(); }
}

$('new-task').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('new-error'); err.hidden = true;
  try {
    const r = await api('/api/tasks', { description: $('desc').value });
    $('desc').value = ''; selected = r.id; refresh();
  } catch (e) { err.textContent = e.message; err.hidden = false; }
});

const es = new EventSource('/api/stream');
es.onmessage = () => refresh();
refresh();
