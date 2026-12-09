// Leitura e interpretação dos dados da fábrica (job.json, events.jsonl), compartilhada por dashboard.html e office.html.
// Só lógica de dados: nada de DOM. Sirva a pasta factory/ (http.server) e carregue com <script src="factory-data.js">.
const FactoryData = (() => {
const get = async (u) => { const r = await fetch(u, {cache:'no-store'}); if (!r.ok) throw new Error(u + ' ' + r.status); return r; };
const text = async (u) => { try { return await (await get(u)).text(); } catch { return null; } };
const verdict = (t) => (t || '').split('\n', 1)[0].replace(/^(VERDICT|GATES):/, '').trim();

// Listagem de diretório do http.server → { dirs, files }
async function listDir(url) {
  const html = await text(url); if (html == null) return { dirs: [], files: [] };
  // só entradas diretas (sem "/" no meio), ignorando ocultos
  const hrefs = [...html.matchAll(/href="([^"?#]+)"/g)].map(m => decodeURIComponent(m[1]))
    .filter(h => !h.startsWith('.') && !h.slice(0, -1).includes('/'));
  return { dirs: hrefs.filter(h => h.endsWith('/')).map(h => h.slice(0, -1)),
           files: hrefs.filter(h => !h.endsWith('/')) };
}

const DONE = ['mr-open', 'merged'];   // merged: MR mergeado e job limpo (/qubit cleanup)
// approving = o approver deu APPROVE e o job espera /qubit approve: é a vez da pessoa.
const ATTN = ['needs-human', 'failed', 'approving'];
const groupOf = (s) => ATTN.includes(s) ? 'attn' : DONE.includes(s) ? 'done' : 'run';

const ms = (iso) => { const t = Date.parse(iso); return isNaN(t) ? null : t; };
function fmtDur(d) {
  const s = Math.max(0, Math.round(d / 1000)); if (s < 60) return s + ' s';
  const m = Math.floor(s / 60); if (m < 60) return m + ' min';
  const h = Math.floor(m / 60); if (h < 24) return h + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  const dd = Math.floor(h / 24); return dd + ' d' + (h % 24 ? ' ' + (h % 24) + ' h' : '');
}

const sortedEvents = (job) => [...(job.events || [])].sort((a, b) => String(a.at).localeCompare(String(b.at)));
const lastEventAt = (job) => Math.max(-Infinity, ...(job.events || []).map(e => ms(e.at)).filter(t => t != null));

function stageFromAgent(a) {
  if (!a) return 0;
  if (a === 'spec-writer') return 1;
  if (a === 'builder') return 2;
  if (a === 'gates') return 3;
  if (a.startsWith('reviewer')) return 4;
  if (a === 'approver') return 5;
  return null;
}

function fmtTime(iso) {
  const d = new Date(iso); if (isNaN(d)) return iso || '?';
  const t = d.toLocaleTimeString('pt-BR', { hour:'2-digit', minute:'2-digit', second:'2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString('pt-BR', { day:'2-digit', month:'2-digit' }) + ' ' + t;
}

const PHASE_NAME = { init:'Início', spec:'Spec', build:'Build', gates:'Gates', review:'Reviews', approve:'Aprovação', mr:'MR', learn:'Aprendizado', cleanup:'Limpeza' };
// O que cada fase é, em linguagem simples, para quem vê o painel pela primeira vez.
const PHASE_DESC = {
  init: 'O job chega: a fábrica cria a branch e uma cópia isolada do projeto (worktree) para trabalhar sem mexer no seu código.',
  spec: 'O spec-writer transforma o pedido em um documento: o que fazer e os critérios de aceitação.',
  build: 'O builder escreve o código e os testes do spec, na branch do job.',
  gates: 'Verificações automáticas, sem IA: compila, roda os testes e o lint. Se algo falha, o job volta ao builder.',
  review: 'Revisores independentes (código, segurança, testes, UI e UX) conferem o resultado. PASS aprova; CHANGES pede ajustes.',
  approve: 'O approver confere cada critério do spec contra as evidências e decide APPROVE ou ESCALATE. Depois do APPROVE, uma pessoa roda /qubit approve.',
  learn: 'O learner compara com jobs anteriores e propõe lições, para a fábrica não repetir os mesmos erros.',
  mr: 'A fábrica abre o merge request da branch do job. O merge em si é sempre de uma pessoa.',
  cleanup: 'Limpeza depois do merge: remove a cópia isolada do projeto. O histórico do job fica.',
};
const PHASE_AGENT = { spec:'spec-writer', build:'builder', approve:'approver', learn:'learner' };
const STATUS_PHASE = { init:'init', spec:'spec', building:'build', gates:'gates', reviewing:'review', approving:'approve', 'mr-open':'mr', merged:'mr' };
const AGENT_PHASE = a => !a ? null : a === 'spec-writer' ? 'spec' : a === 'builder' ? 'build' : a === 'gates' ? 'gates'
  : a.startsWith('reviewer') ? 'review' : a === 'approver' ? 'approve' : a === 'learner' ? 'learn' : null;

// events.jsonl → [{phase,status,summary,t}]; null se o arquivo não existe (job anterior ao log)
async function loadPhaseEvents(id) {
  const raw = await text(`jobs/${id}/events.jsonl`); if (raw == null) return null;
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line), t = ms(e.ts);
      if (e && PHASE_NAME[e.phase] && t != null) out.push({ phase:e.phase, status:String(e.status), summary:String(e.summary || ''), t }); } catch {}
  }
  return out.sort((a, b) => a.t - b.t);
}
// Sem events.jsonl: reconstrói das chamadas de agente do job.json (modelo/effort entram no resumo).
function legacyPhaseEvents(job) {
  const evs = sortedEvents(job).map(e => ({ phase:AGENT_PHASE(e.agent), status:'done', t:ms(e.at),
    summary:[e.agent, e.model, e.effort].filter(Boolean).join(' · ') + (e.note ? ' — ' + e.note : '') })).filter(e => e.phase && e.t != null);
  if (evs.length && groupOf(job.status) === 'run') evs[evs.length - 1].status = 'started';
  return evs;
}
const segmentsOf = (evs) => evs.reduce((out, e) => {
  const l = out[out.length - 1]; if (l && l.phase === e.phase) l.evs.push(e); else out.push({ phase:e.phase, evs:[e] }); return out;
}, []);
// revisores da lista do job que ainda não têm resultado nesta fase de review
function pendingReviewers(job, seg) {
  const done = seg.evs.filter(e => e.status !== 'started').map(e => e.summary.toLowerCase());
  return (job.reviewers || []).filter(n => !done.some(t => t.includes(String(n).toLowerCase())));
}
function segState(job, seg, isLast, group) {
  const es = seg.evs, l = es[es.length - 1];
  if (seg.phase === 'review' && es.some(e => e.status === 'failed' || e.status === 'error')) return 'bad';
  if (isLast && group === 'run' && seg.phase === 'review' && l.status !== 'failed' && pendingReviewers(job, seg).length) return 'run';
  switch (l.status) {
    case 'started': return !isLast ? 'ok' : group === 'run' ? 'run' : job.status === 'approving' ? 'wait' : group === 'attn' ? 'stop' : 'ok';
    case 'failed': return 'bad';
    case 'error': return seg.phase === 'approve' ? 'esc' : 'bad';
    case 'waiting': return 'wait';
    default: return 'ok';
  }
}
function analyse(job, evs, group) {
  const segs = segmentsOf(evs).map((seg, i, all) => {
    const isLast = i === all.length - 1, state = segState(job, seg, isLast, group);
    const start = seg.evs[0].t, next = isLast ? null : all[i + 1].evs[0].t;
    return { ...seg, isLast, state, start, end: next ?? seg.evs[seg.evs.length - 1].t, open: isLast && (state === 'run' || state === 'wait') };
  });
  const seen = {}; segs.forEach(s => { s.n = seen[s.phase] = (seen[s.phase] || 0) + 1; });
  return { segs, tries: seen };
}

// Resumo do que o job está fazendo agora (usado pelas raias e pelos avisos de fase)
function nowInfo(id, job, evs, group, legacy) {
  const { segs } = analyse(job, evs, group);
  const last = segs[segs.length - 1];
  const phase = last ? last.phase : STATUS_PHASE[job.status] || null;
  const calls = sortedEvents(job);
  const callOf = (name) => [...calls].reverse().find(c => c.agent === name);
  let names = [];
  if (phase === 'review') names = last ? pendingReviewers(job, last).map(n => 'reviewer-' + n) : [];
  else if (PHASE_AGENT[phase]) names = [PHASE_AGENT[phase]];
  if (phase === 'review' && !names.length && calls.length) names = [calls[calls.length - 1].agent];
  const agents = names.map(n => ({ name:n, call:callOf(n) }));
  return { id, job, group, phase, state: last ? last.state : 'run', since: last ? last.start : null, agents, legacy,
           key: [job.status, phase, last ? last.state : '', last ? last.evs.length : 0].join('|') };
}

return { get, text, verdict, listDir, DONE, ATTN, groupOf, ms, fmtDur, sortedEvents, lastEventAt, stageFromAgent, fmtTime, PHASE_NAME, PHASE_DESC, PHASE_AGENT, STATUS_PHASE, AGENT_PHASE, loadPhaseEvents, legacyPhaseEvents, segmentsOf, pendingReviewers, segState, analyse, nowInfo };
})();
