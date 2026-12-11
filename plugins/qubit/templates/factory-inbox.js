// Painel "Esperando por você", compartilhado por dashboard.html e office.html (carregue depois de factory-data.js).
// Lista os jobs que esperam pela pessoa e oferece Aprovar (/qubit approve) e Ajustar (/qubit rework <nota>).
// Servida pelo painel de agentes (/f/<agente>/), Aprovar e Ajustar entram na fila do agente; com factory-serve.py chamam
// o Claude em segundo plano; com o http.server puro (sem /api) copiam o comando.
// Limpar (job em mr-open, depois do merge) roda factory-cleanup-finish.sh, sem Claude: confere o merge e só então apaga.
// Uso: const inbox = FactoryInbox.mount(document.getElementById('inbox'));
//      inbox.render([{ id, job, key, idx }])   // key muda quando o job muda (relê o decision.md); idx = cor do job (opcional)
const FactoryInbox = (() => {
const { get, text, ms, fmtDur } = FactoryData;
const $ = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));
const setHTML = (el, html) => { if (el._h !== html) { el._h = html; el.innerHTML = html; } };
const WAITING = ['approving', 'needs-human', 'failed'];
const MAX_NOTE = 2000;

const CSS = `
  .inbox { background:var(--card); border:2px solid var(--warn); border-radius:10px; padding:10px 12px; min-width:0; }
  .inbox.calm { border-color:var(--bd); }
  .inbox > h2 { font-size:15px; margin:0 0 6px; display:flex; align-items:center; gap:8px; }
  .inbox .count { display:inline-block; min-width:20px; padding:0 6px; border-radius:99px; background:var(--warn); color:#fff; font-size:12px; text-align:center; }
  .inbox.calm .count { background:var(--mut); }
  .inbox .ib-mode { color:var(--mut); font-size:12px; margin:0 0 8px; }
  .inbox .ib-mode a { color:var(--run); }
  .inbox .ib-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr)); gap:8px; }
  .inbox .empty { color:var(--mut); margin:0; }
  .ib { background:var(--bg); border:1px solid var(--bd); border-left:4px solid var(--jt, var(--warn)); border-radius:8px; padding:8px 10px; min-width:0; }
  .ib h3 { font-size:14px; margin:0; display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; word-break:break-word; }
  .ib .pill { display:inline-block; padding:1px 8px; border-radius:99px; font-size:12px; border:1px solid currentColor; white-space:nowrap; font-weight:400; }
  .ib .i-ok { color:var(--ok); } .ib .i-bad { color:var(--bad); } .ib .i-run { color:var(--run); } .ib .i-wait { color:var(--warn); }
  .ib .ttl { color:var(--mut); font-size:12px; margin:2px 0 4px; word-break:break-word; }
  .ib .why { margin:4px 0; font-size:13px; }
  .ib blockquote { margin:4px 0; padding:4px 8px; border-left:3px solid var(--bd); color:var(--mut); font-size:12px; white-space:pre-line; word-break:break-word; }
  .ib .links { font-size:12px; } .ib .links a, .ib .res a { color:var(--run); }
  .ib .acts { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
  .ib .acts[hidden], .ib .panel[hidden], .ib [hidden] { display:none; }
  .ib button { font:inherit; font-size:13px; border-radius:6px; padding:4px 12px; cursor:pointer; border:1px solid var(--bd); background:var(--card); color:var(--fg); min-height:30px; }
  .ib button.primary { background:var(--ok); border-color:var(--ok); color:#fff; font-weight:600; }
  .ib button:disabled { opacity:.55; cursor:not-allowed; }
  .ib .panel { margin-top:8px; padding:8px; border:1px dashed var(--bd); border-radius:6px; }
  .ib .panel p { margin:0 0 6px; font-size:13px; }
  .ib label { display:block; font-size:13px; font-weight:600; margin-bottom:4px; }
  .ib textarea { width:100%; box-sizing:border-box; min-height:80px; resize:vertical; font:inherit; font-size:13px; padding:6px; border-radius:6px; border:1px solid var(--bd); background:var(--bg); color:var(--fg); }
  .ib .hint { font-size:12px; color:var(--mut); margin:4px 0 0; }
  .ib .res { font-size:12px; margin:6px 0 0; } .ib .res:empty { display:none; }
  .inbox details.mrs { margin-top:8px; } .inbox details.mrs summary { cursor:pointer; color:var(--mut); font-size:13px; }
  .inbox details.mrs .ib-list { margin-top:6px; }
  .inbox :focus-visible { outline:2px solid var(--run); outline-offset:2px; }`;

// estado compartilhado: servidor, ações em andamento, decision.md lidos
let api = null, actions = {};
let allowed = { approve:['approving', 'needs-human'], rework:['approving', 'mr-open', 'needs-human'], cleanup:[] };
const decisions = new Map();
const live = () => !!(api && api.claude);
const canRun = (action) => action === 'cleanup' ? !!(api && (allowed.cleanup || []).length) : live();
const CMD = { approve:'/qubit approve', rework:'/qubit rework', cleanup:'/qubit cleanup' };
const CLEANUP_TXT = { 'CLEANUP: DONE':'✓ Limpo: worktree e branches removidos.', 'CLEANUP: PENDING':'⏸ Merge ainda não confirmado: nada foi apagado. Faça o merge (ou, com squash merge sem CLI do host, rode /qubit cleanup no Claude).', 'CLEANUP: CLOSED':'✕ MR fechado sem merge: nada foi apagado.' };

async function checkApi() {
  try { const r = await fetch('api/health', { cache:'no-store' }); if (!r.ok) throw 0; api = await r.json(); if (api.allowed) allowed = api.allowed; }
  catch { api = false; }
}
async function loadActions() {
  if (!api) return;
  try { actions = (await (await get('api/actions')).json()).actions || {}; } catch {}
}
// decision.md: primeira linha (APPROVE/ESCALATE), placar de ACs e a seção ## Motivo
async function decisionOf(id, key) {
  const c = decisions.get(id); if (c && c.key === key) return c.d;
  const t = await text(`jobs/${id}/decision.md`);
  let d = null;
  if (t != null) {
    const lines = t.split('\n'), acs = lines.filter(l => /^\s*-\s*AC-\d+/i.test(l));
    const ok = acs.filter(l => /atendido/i.test(l) && !/não atendido|nao atendido/i.test(l)).length;
    const mi = lines.findIndex(l => /^##\s*Motivo/i.test(l));
    let motivo = mi < 0 ? '' : lines.slice(mi + 1).join('\n').split(/\n##\s/)[0].trim();
    if (motivo.length > 320) motivo = motivo.slice(0, 319) + '…';
    d = { verdict: (lines[0] || '').trim(), acs: acs.length ? `${ok}/${acs.length} critérios atendidos` : '', motivo };
  }
  decisions.set(id, { key, d }); return d;
}
async function copy(txt, out) {
  try { await navigator.clipboard.writeText(txt); out.textContent = 'Comando copiado. Cole no Claude: ' + txt; }
  catch { out.textContent = 'Copie e cole no Claude: ' + txt; }
}
async function send(id, action, note, c) {
  const cmd = action === 'rework' ? `/qubit rework ${id} ${note}` : `${CMD[action]} ${id}`;
  if (!canRun(action)) { copy(cmd, c.res); c.closePanels(); return; }
  c.busy(true); c.res.textContent = 'Enviando…';
  try {
    const r = await fetch('api/action', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ job:id, action, note }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { c.res.textContent = '✕ ' + (b.error || 'falhou (' + r.status + ')'); c.busy(false); return; }
    actions[id] = b; c.closePanels(); if (action === 'rework') c.ta.value = '';
    c.update(c.s);
  } catch (e) { c.res.textContent = '✕ Sem resposta do servidor: ' + e.message; c.busy(false); }
}

function makeCard(id) {
  const el = $('article', 'ib'), h = $('h3'), ttl = $('div', 'ttl'), why = $('p', 'why'), quote = $('blockquote'), links = $('div', 'links');
  const acts = $('div', 'acts'), res = $('p', 'res'); res.setAttribute('role', 'status');
  const bA = $('button', 'primary', 'Aprovar'), bR = $('button', null, 'Ajustar'), bC = $('button', 'primary', 'Já mergeei: limpar'); bA.type = bR.type = bC.type = 'button';
  // aprovar: confirmação, porque abre o MR (sai daqui para o remoto)
  const pA = $('div', 'panel'); pA.hidden = true;
  const pAt = $('p'), bAok = $('button', 'primary', 'Abrir o MR'), bAno = $('button', null, 'Cancelar'); bAok.type = bAno.type = 'button';
  const pAa = $('div', 'acts'); pAa.append(bAok, bAno); pA.append(pAt, pAa);
  // ajustar: o que a pessoa quer mudar vira a nota do /qubit rework
  const pR = $('div', 'panel'); pR.hidden = true;
  const tid = 'nota-' + id.replace(/[^\w-]/g, '_'), lab = $('label', null, 'O que deve ser ajustado?'); lab.htmlFor = tid;
  const ta = $('textarea'); ta.id = tid; ta.maxLength = MAX_NOTE; ta.placeholder = 'Ex.: o botão de login precisa de estado de carregamento; trocar o texto do erro para …';
  const hint = $('p', 'hint'); hint.id = tid + '-h'; ta.setAttribute('aria-describedby', hint.id);
  const bRok = $('button', 'primary', 'Enviar ajuste'), bRno = $('button', null, 'Cancelar'); bRok.type = bRno.type = 'button';
  const pRa = $('div', 'acts'); pRa.append(bRok, bRno); pR.append(lab, ta, hint, pRa);
  // limpar: depois do merge no remoto; o script confere o merge antes de apagar qualquer coisa
  const pC = $('div', 'panel'); pC.hidden = true;
  const pCt = $('p'), bCok = $('button', 'primary', 'Limpar'), bCno = $('button', null, 'Cancelar'); bCok.type = bCno.type = 'button';
  const pCa = $('div', 'acts'); pCa.append(bCok, bCno); pC.append(pCt, pCa);
  acts.append(bA, bR, bC); el.append(h, ttl, why, quote, links, acts, pA, pR, pC, res);
  const c = { el, ta, res, s:null, running:false };
  const setHint = () => { hint.textContent = `${ta.value.trim().length}/${MAX_NOTE} · vai como nota para o builder (/qubit rework).`; bRok.disabled = !ta.value.trim() || c.running; };
  ta.addEventListener('input', setHint);
  c.closePanels = () => { pA.hidden = pR.hidden = pC.hidden = true; [bA, bR, bC].forEach(b => b.setAttribute('aria-expanded', 'false')); };
  c.busy = (on) => { [bA, bR, bC, bAok, bRok, bCok].forEach(b => { b.disabled = on; }); if (!on) setHint(); };
  bC.addEventListener('click', () => { const o = pC.hidden; c.closePanels(); pC.hidden = !o; bC.setAttribute('aria-expanded', String(o)); if (o) bCok.focus(); });
  bCno.addEventListener('click', () => { c.closePanels(); bC.focus(); });
  bCok.addEventListener('click', () => send(id, 'cleanup', '', c));
  bA.addEventListener('click', () => { const o = pA.hidden; c.closePanels(); pA.hidden = !o; bA.setAttribute('aria-expanded', String(o)); if (o) bAok.focus(); });
  bR.addEventListener('click', () => { const o = pR.hidden; c.closePanels(); pR.hidden = !o; bR.setAttribute('aria-expanded', String(o)); if (o) ta.focus(); });
  bAno.addEventListener('click', () => { c.closePanels(); bA.focus(); });
  bRno.addEventListener('click', () => { c.closePanels(); bR.focus(); });
  bAok.addEventListener('click', () => send(id, 'approve', '', c));
  bRok.addEventListener('click', () => { const n = ta.value.trim(); if (n) send(id, 'rework', n, c); });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) bRok.click(); if (e.key === 'Escape') bRno.click(); });
  c.update = (s) => {
    c.s = s; const j = s.job, st = j.status, d = s.decision, on = live();
    el.className = s.idx != null ? `ib j${s.idx}` : 'ib';
    const pill = st === 'approving' ? 'i-wait' : st === 'mr-open' ? 'i-ok' : 'i-bad';
    setHTML(h, `${esc(s.id)} <span class="pill ${pill}">${esc(st)}</span>`);
    ttl.textContent = j.title || ''; ttl.hidden = !j.title;
    const escalated = st === 'needs-human' && d && /^ESCALATE/.test(d.verdict);
    const [w, wc] = st === 'approving' ? [`✓ O approver aprovou${d && d.acs ? ' (' + d.acs + ')' : ''}. Falta você liberar o MR.`, 'i-wait']
      : st === 'needs-human' ? [escalated ? '◆ ESCALATE: o approver pede uma decisão sua.' : '✕ Job parado: precisa de decisão humana.', 'i-bad']
      : st === 'failed' ? ['✕ O job falhou. Veja o log e rode de novo pelo Claude.', 'i-bad']
      : ['MR aberto: revise e faça o merge no remoto. Depois do merge, use Limpar para apagar worktree e branches.', ''];
    why.textContent = w; why.className = 'why ' + wc;
    quote.textContent = d && d.motivo ? d.motivo : ''; quote.hidden = !(d && d.motivo);
    const enc = encodeURIComponent(s.id), ls = [`<a href="jobs/${enc}/spec.md" target="_blank" rel="noopener">spec.md</a>`];
    if (d) ls.push(`<a href="jobs/${enc}/decision.md" target="_blank" rel="noopener">decision.md</a>`);
    if (j.mr && /^https?:\/\//.test(j.mr)) ls.push(`<a href="${esc(j.mr)}" target="_blank" rel="noopener">abrir o MR</a>`);
    setHTML(links, ls.join(' · '));
    const canA = (allowed.approve || []).includes(st), canR = (allowed.rework || []).includes(st), canC = (allowed.cleanup || []).includes(st) || (!api && st === 'mr-open');
    bA.hidden = !canA; bR.hidden = !canR; bC.hidden = !canC; acts.hidden = !canA && !canR && !canC;
    bC.textContent = 'Já mergeei: limpar' + (canRun('cleanup') ? '' : ' (copiar comando)');
    bCok.textContent = canRun('cleanup') ? 'Limpar' : 'Copiar /qubit cleanup';
    pCt.textContent = `Confere se o MR de ${j.branch || s.id} foi mergeado e só então apaga o worktree, a branch local e a remota. Se não estiver mergeado, nada é apagado. A pasta do job fica como histórico.`;
    if (!canC) pC.hidden = true;
    // ESCALATE: o caminho esperado é ajustar; aprovar continua possível, mas sem destaque
    bA.className = escalated ? '' : 'primary'; bR.className = escalated ? 'primary' : '';
    if (escalated) acts.insertBefore(bR, bA); else acts.insertBefore(bA, bR);
    bA.textContent = (escalated ? 'Aprovar mesmo assim' : 'Aprovar') + (on ? '' : ' (copiar comando)');
    bRok.textContent = on ? 'Enviar ajuste' : 'Copiar comando';
    bAok.textContent = on ? 'Abrir o MR' : 'Copiar /qubit approve';
    pAt.textContent = `Isso roda /qubit approve ${s.id}: a fábrica publica a branch ${j.branch || 'do job'} e abre o MR para a branch base. O merge continua sendo seu, no remoto.`;
    if (!canA) pA.hidden = true; if (!canR) pR.hidden = true;
    const a = actions[s.id];
    c.running = !!(a && a.running);
    if (a) {
      const what = CMD[a.action] || a.action, inPainel = /^\//.test(a.log || '');
      const log = a.log ? ` · <a href="${esc(a.log)}"${inPainel ? '' : ' target="_blank" rel="noopener"'}>${inPainel ? 'ver no painel' : 'ver log'}</a>` : '';
      const who = api && api.painel ? `${esc(api.agent.name)} rodando` : 'Claude rodando';
      let html;
      if (a.action === 'cleanup') html = a.running ? `<span class="i-run">● Limpando (conferindo o merge)…</span>`
        : a.exit === 0 ? `<span class="i-ok">${esc(CLEANUP_TXT[a.result] || a.result || '✓ Limpo')}</span>`
        : `<span class="${a.result === 'CLEANUP: PENDING' ? 'i-wait' : 'i-bad'}">${esc(CLEANUP_TXT[a.result] || ('✕ Limpeza falhou: ' + (a.result || 'código ' + a.exit)))}</span>`;
      else html = a.queued ? `<span class="i-wait">⏸ ${what} na fila do agente</span>`
        : a.running ? `<span class="i-run">● ${who} ${what}</span> · <span data-ib-since="${ms(a.started)}"></span>`
        : a.exit === 0 ? `<span class="i-ok">✓ ${what} terminou</span>` : `<span class="i-bad">✕ ${what} terminou com erro${a.exit > 1 ? ' (código ' + esc(a.exit) + ')' : ''}</span>`;
      setHTML(res, html + log);
    } else if (res._h) setHTML(res, '');
    c.busy(c.running);
  };
  setHint();
  return c;
}

function tick(root) {
  const n = Date.now();
  root.querySelectorAll('[data-ib-since]').forEach(e => { const t = +e.dataset.ibSince; e.textContent = isFinite(t) ? 'há ' + fmtDur(n - t) : ''; });
}

function mount(box) {
  if (!document.getElementById('factory-inbox-css')) { const st = $('style'); st.id = 'factory-inbox-css'; st.textContent = CSS; document.head.append(st); }
  box.classList.add('inbox', 'calm');
  box.setAttribute('aria-labelledby', 'inbox-t');
  const n = $('span', 'count', '0'), h = $('h2', null, 'Esperando por você '); h.id = 'inbox-t'; h.append(n);
  const mode = $('p', 'ib-mode', 'Verificando o servidor…'), list = $('div', 'ib-list');
  const mrs = $('details', 'mrs'), mrsSum = $('summary'), mrList = $('div', 'ib-list'); mrs.hidden = true; mrs.append(mrsSum, mrList);
  box.replaceChildren(h, mode, list, mrs);
  const cards = new Map();
  setInterval(() => tick(box), 1000);
  const showMode = () => {
    mode.replaceChildren();
    const back = document.getElementById('to-painel'); if (back) back.hidden = !(api && api.painel);
    if (api && api.painel) mode.append(`Painel de agentes · ${api.agent.name}: Aprovar e Ajustar entram na fila do agente (um job por vez); Limpar roda na hora.`);
    else if (live()) mode.append('Os botões chamam o Claude em segundo plano; o job volta a andar sozinho aqui.');
    else if (api) mode.append('Servidor sem o CLI ', $('code', null, 'claude'), ' no PATH: os botões só copiam o comando.');
    else mode.append('Modo só leitura: os botões copiam o comando. Para eles rodarem o Claude, sirva com ', $('code', null, 'python3 plugins/qubit/scripts/factory-serve.py'), '.');
  };
  async function render(items) {
    if (api === null) { await checkApi(); showMode(); }
    await loadActions();
    const keep = new Set();
    const wait = items.filter(s => WAITING.includes(s.job.status)), open = items.filter(s => s.job.status === 'mr-open');
    await Promise.all([...wait, ...open].map(async s => { s.decision = await decisionOf(s.id, s.job.status + '|' + (s.key ?? '')); }));
    const place = (into, arr) => arr.forEach((s, i) => {
      let c = cards.get(s.id); if (!c) { c = makeCard(s.id); cards.set(s.id, c); }
      c.update(s); keep.add(s.id);
      if (into.children[i] !== c.el) into.insertBefore(c.el, into.children[i] || null);
    });
    list.querySelector('.empty')?.remove();
    place(list, wait); place(mrList, open);
    cards.forEach((c, id) => { if (!keep.has(id)) { c.el.remove(); cards.delete(id); } });
    if (!wait.length) list.append($('p', 'empty', 'Nada esperando por você agora. ✓'));
    n.textContent = wait.length; box.classList.toggle('calm', !wait.length);
    mrs.hidden = !open.length; mrsSum.textContent = `MRs abertos (${open.length}): limpar depois do merge${(allowed.rework || []).includes('mr-open') ? ' ou pedir ajuste' : ''}`;
    tick(box);
  }
  return { render, hide: () => { box.hidden = true; } };
}

return { mount, WAITING };
})();
