'use strict';
/* =========================================================
   Inertia — flashcards com pastas, baralhos, repetição
   espaçada e uma árvore viva da sua coleção.
   Tudo fica salvo no próprio navegador (IndexedDB).
   ========================================================= */

const MIN = 60e3, DAY = 864e5;
const LEARN_STEPS = [1, 10];      // minutos
const RELEARN_STEPS = [10];       // minutos
const LEARN_AHEAD = 20 * MIN;
const ROOT = '__root__';

const $ = (s, el = document) => el.querySelector(s);
const view = () => $('#view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const ICON = {
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>',
  deck: '<svg viewBox="0 0 24 24"><rect x="4" y="7" width="13" height="13" rx="2"/><path d="M8 4h10a2 2 0 0 1 2 2v10"/></svg>',
  chev: '<svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>',
  tree: '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M32 40V22M32 30l-9-8M32 27l8-7M32 40c-6 2-10 6-12 11M32 40c6 2 10 6 12 11M32 40v12"/><circle cx="22" cy="19" r="5"/><circle cx="41" cy="17" r="5"/><circle cx="32" cy="14" r="6"/></svg>'
};

/* ---------------- armazenamento ---------------- */
let dbp = null;
function openDB() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('inertia', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function dbGet(k) {
  try {
    const db = await openDB();
    return await new Promise((res, rej) => {
      const q = db.transaction('kv').objectStore('kv').get(k);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  } catch (e) {
    const v = localStorage.getItem('inertia:' + k);
    return v ? JSON.parse(v) : undefined;
  }
}
async function dbSet(k, v) {
  try {
    const db = await openDB();
    await new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(v, k);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  } catch (e) {
    try { localStorage.setItem('inertia:' + k, JSON.stringify(v)); }
    catch (_) { toast('Não foi possível salvar os dados!'); }
  }
}

let state;
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 250); }
function flush() { clearTimeout(saveTimer); saveTimer = null; return dbSet('state', state); }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
window.addEventListener('pagehide', flush);

function emptyState() {
  return { version: 1, created: Date.now(), nodes: {}, cards: {}, settings: { newPerDay: 20 }, daily: {} };
}
function normalize(s) {
  if (!s || typeof s !== 'object' || !s.nodes || !s.cards) return null;
  const e = emptyState();
  return { ...e, ...s, settings: { ...e.settings, ...(s.settings || {}) }, daily: s.daily || {} };
}

/* ---------------- estrutura ---------------- */
function cmpNodes(a, b) {
  if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name, 'pt-BR', { numeric: true, sensitivity: 'base' });
}
function kids(pid) {
  pid = pid || null;
  return Object.values(state.nodes).filter(n => (n.parentId || null) === pid).sort(cmpNodes);
}
function descIds(id) {
  const all = Object.values(state.nodes), out = [id];
  for (let i = 0; i < out.length; i++) for (const n of all) if (n.parentId === out[i]) out.push(n.id);
  return out;
}
function pathTo(id) {
  const p = []; let n = state.nodes[id];
  while (n) { p.unshift(n); n = state.nodes[n.parentId]; }
  return p;
}
function deckSet(id) {
  const ids = id ? descIds(id) : Object.keys(state.nodes);
  return new Set(ids.filter(i => state.nodes[i]?.type === 'deck'));
}
function cardsIn(id) { const s = deckSet(id); return Object.values(state.cards).filter(c => s.has(c.deckId)); }
function ownCards(deckId) { return Object.values(state.cards).filter(c => c.deckId === deckId); }

function addNode(type, name, parentId) {
  const n = { id: uid(), type, name, parentId: parentId || null, created: Date.now() };
  state.nodes[n.id] = n; save(); askPersist();
  return n;
}
let cardSeq = 0;
function addCard(deckId, front, back) {
  const c = { id: uid(), deckId, front, back, state: 'new', due: 0, interval: 0, ease: 2.5, step: 0, reps: 0, lapses: 0, created: Date.now() + (++cardSeq % 1000) / 1000 };
  state.cards[c.id] = c;
  return c;
}

/* ---------------- datas e estatísticas ---------------- */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function endOfDay() { const d = new Date(); d.setHours(23, 59, 59, 999); return d.getTime(); }
function dayLog() { return (state.daily[todayKey()] ||= { new: 0, reviews: 0 }); }
function newLeft() { return Math.max(0, (state.settings.newPerDay | 0) - (state.daily[todayKey()]?.new || 0)); }
function isDue(c, now, eod) {
  if (c.state === 'review') return c.due <= eod;
  if (c.state === 'learning' || c.state === 'relearning') return c.due <= now + LEARN_AHEAD;
  return false;
}
const EMPTY_STAT = { total: 0, new: 0, due: 0, mature: 0, young: 0 };
function computeStats() {
  const now = Date.now(), eod = endOfDay(), m = new Map();
  const get = k => { let s = m.get(k); if (!s) { s = { ...EMPTY_STAT }; m.set(k, s); } return s; };
  for (const c of Object.values(state.cards)) {
    let n = state.nodes[c.deckId]; if (!n) continue;
    const due = isDue(c, now, eod);
    const keys = [ROOT];
    while (n) { keys.push(n.id); n = state.nodes[n.parentId]; }
    for (const k of keys) {
      const s = get(k);
      s.total++;
      if (c.state === 'new') s.new++;
      else if (c.state === 'review' && c.interval >= 21) s.mature++;
      else s.young++;
      if (due) s.due++;
    }
  }
  return k => m.get(k || ROOT) || EMPTY_STAT;
}
const forToday = s => s.due + Math.min(s.new, newLeft());

/* ---------------- repetição espaçada (SM-2 adaptado) ---------------- */
function schedule(c0, r, now = Date.now()) {
  const c = { ...c0 };
  c.reps = (c.reps || 0) + 1; c.last = now;
  const grad = days => { days = clamp(Math.round(days), 1, 36500); c.state = 'review'; c.interval = days; c.step = 0; c.due = now + days * DAY; };

  if (c.state === 'new') { c.state = 'learning'; c.step = 0; }
  if (c.state === 'learning' || c.state === 'relearning') {
    const relearn = c.state === 'relearning';
    const steps = relearn ? RELEARN_STEPS : LEARN_STEPS;
    if (r === 1) { c.step = 0; c.due = now + steps[0] * MIN; }
    else if (r === 2) {
      const cur = steps[c.step] ?? steps[0], nx = steps[c.step + 1];
      c.due = now + (c.step === 0 && nx ? (cur + nx) / 2 : cur * 1.5) * MIN;
    }
    else if (r === 3) {
      c.step++;
      if (c.step >= steps.length) grad(relearn ? Math.max(1, c.interval || 1) : 1);
      else c.due = now + steps[c.step] * MIN;
    }
    else grad(relearn ? Math.max(2, (c.interval || 1) * 1.5) : 4);
    return c;
  }
  const iv = Math.max(1, c.interval || 1);
  if (r === 1) {
    c.lapses = (c.lapses || 0) + 1;
    c.ease = Math.max(1.3, c.ease - 0.2);
    c.interval = Math.max(1, Math.round(iv * 0.5));
    c.state = 'relearning'; c.step = 0; c.due = now + RELEARN_STEPS[0] * MIN;
  }
  else if (r === 2) { c.ease = Math.max(1.3, c.ease - 0.15); grad(Math.max(iv + 1, iv * 1.2)); }
  else if (r === 3) { grad(Math.max(iv + 1, iv * c.ease)); }
  else { c.ease = c.ease + 0.15; grad(Math.max(iv + 2, iv * c.ease * 1.3)); }
  return c;
}
function fmtSpan(ms) {
  const m = ms / MIN;
  if (m < 60) return `${Math.max(1, Math.round(m))} min`;
  const h = m / 60; if (h < 24) return `${Math.round(h)} h`;
  const d = h / 24; if (d < 30) return `${Math.round(d)} d`;
  const fmt = x => x.toFixed(1).replace('.', ',').replace(',0', '');
  if (d < 365) return `${fmt(d / 30)} ${d / 30 < 1.95 ? 'mês' : 'meses'}`;
  return `${fmt(d / 365)} ${d / 365 < 1.95 ? 'ano' : 'anos'}`;
}
function cardStatus(c) {
  const now = Date.now();
  if (c.state === 'new') return ['new', 'novo'];
  if (c.state !== 'review') return [c.state, 'aprendendo'];
  return ['review', c.due <= endOfDay() ? 'hoje' : 'em ' + fmtSpan(c.due - now)];
}

/* ---------------- interface: utilitários ---------------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
}
function dialog({ title, body = '', actions = [], onOpen }) {
  return new Promise(res => {
    const d = $('#dlg');
    d.innerHTML = `<form method="dialog" class="dlg"><h3>${esc(title)}</h3><div class="dlg-body">${body}</div>
      <div class="dlg-actions">${actions.map(a => `<button value="${a.value}" class="btn ${a.kind || ''}" ${a.skip ? 'formnovalidate' : ''}>${esc(a.label)}</button>`).join('')}</div></form>`;
    const f = d.querySelector('form');
    d.returnValue = '';
    d.onclose = () => { d.onclose = null; res({ value: d.returnValue || 'cancel', data: Object.fromEntries(new FormData(f)), form: f }); };
    d.onclick = e => { if (e.target === d) d.close('cancel'); };
    d.showModal();
    onOpen?.(f, d);
  });
}
const CANCEL = { label: 'Cancelar', value: 'cancel', skip: true };
async function confirmBox(title, text, ok = 'Confirmar', kind = 'primary') {
  const r = await dialog({ title, body: `<p>${text}</p>`, actions: [{ label: ok, value: 'ok', kind }, CANCEL] });
  return r.value === 'ok';
}
async function promptName(title, value = '', ok = 'Criar') {
  const r = await dialog({
    title,
    body: `<label class="fld"><span>Nome</span><input name="nome" required maxlength="120" autocomplete="off" value="${esc(value)}"></label>`,
    actions: [{ label: ok, value: 'ok', kind: 'primary' }, CANCEL],
    onOpen: f => { const i = f.elements.namedItem('nome'); i.focus(); i.select(); }
  });
  const v = (r.data.nome || '').trim();
  return r.value === 'ok' && v ? v : null;
}
function download(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function pickFile(accept) {
  return new Promise(res => {
    const inp = $('#filePick'); inp.value = ''; inp.accept = accept;
    inp.onchange = async () => { const f = inp.files[0]; res(f ? await f.text() : null); };
    inp.click();
  });
}
const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'baralho';

/* ---------------- CSV (frente,verso) ---------------- */
function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const lines = text.split(/\r?\n/);
  let sep = ',';
  for (const l of lines) {
    if (/^#separator:\s*tab/i.test(l)) { sep = '\t'; break; }
    if (/^#separator:\s*(semicolon|;)/i.test(l)) { sep = ';'; break; }
    if (l.startsWith('#') || !l.trim()) continue;
    if (!l.includes(',') && l.includes('\t')) sep = '\t';
    break;
  }
  text = lines.filter(l => !/^#\w+:/.test(l)).join('\n');
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += ch;
    } else if (ch === '"' && f === '') q = true;
    else if (ch === sep) { row.push(f); f = ''; }
    else if (ch === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (ch !== '\r') f += ch;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  const out = [];
  rows.forEach((r, i) => {
    if (r.length < 2) return;
    const front = r[0].trim();
    // vírgulas sem aspas no verso: junta o resto da linha
    const back = r.slice(1).join(sep === ',' ? ', ' : ' ').trim();
    if (!front || !back) return;
    if (i === 0 && /^(frente|front|pergunta)$/i.test(front) && /^(verso|back|resposta)/i.test(r[1].trim())) return;
    out.push([front, back]);
  });
  return out;
}
function toCSV(cards) {
  const q = s => /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  return '﻿' + cards.map(c => `${q(c.front)},${q(c.back)}`).join('\r\n') + '\r\n';
}

/* ---------------- roteamento ---------------- */
function route() {
  const parts = (location.hash.slice(1) || '/').split('/').filter(Boolean);
  const tab = { arvore: 'tree', estudar: 'study', ajustes: 'settings' }[parts[0]] || 'lib';
  document.querySelectorAll('.tabbar a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
  document.body.classList.toggle('full', parts[0] === 'arvore');
  if (parts[0] !== 'estudar') session = null;
  if (!parts.length) return renderNode(null);
  switch (parts[0]) {
    case 'n': return renderNode(parts[1]);
    case 'arvore': return renderTree();
    case 'estudar': return startStudy(parts[1] || null);
    case 'ajustes': return renderSettings();
    default: return renderNode(null);
  }
}
function rerender() { route(); }

/* ---------------- coleção / pasta / baralho ---------------- */
const cardLimits = {};
function renderNode(id) {
  const node = id ? state.nodes[id] : null;
  if (id && !node) { location.hash = '#/'; return; }
  window.scrollTo(0, 0);
  const S = computeStats(), s = S(id), children = kids(id);
  const isDeck = node?.type === 'deck';
  const td = forToday(s);
  const crumbs = id ? ['<a href="#/">Coleção</a>', ...pathTo(id).slice(0, -1).map(n => `<a href="#/n/${n.id}">${esc(n.name)}</a>`)] : [];

  const rows = children.map(k => {
    const ks = S(k.id), sub = kids(k.id).length, kd = forToday(ks);
    const subTxt = sub ? ` · ${plural(sub, k.type === 'folder' ? 'item' : 'sub-baralho', k.type === 'folder' ? 'itens' : 'sub-baralhos')}` : '';
    return `<a class="row" href="#/n/${k.id}">
      <span class="ico ${k.type}">${ICON[k.type]}</span>
      <span class="row-main"><span class="row-title">${esc(k.name)}</span>
      <span class="row-sub">${plural(ks.total, 'card', 'cards')}${subTxt}</span></span>
      ${kd ? `<span class="badge" title="Para hoje">${kd}</span>` : ''}${ICON.chev}</a>`;
  }).join('');

  const emptyMsg = !id && !Object.keys(state.nodes).length
    ? `<div class="empty"><p>Sua coleção está vazia. Crie uma pasta ou um baralho para começar, ou carregue um exemplo para ver como funciona.</p>
       <button class="btn sm" data-act="sample">Carregar exemplo</button></div>`
    : `<div class="empty"><p>${isDeck ? 'Nenhum sub-baralho.' : 'Nada aqui ainda.'}</p></div>`;

  view().innerHTML = `
  <section>
    ${id ? `<nav class="crumbs">${crumbs.join('<span>›</span>')}</nav>` : ''}
    <div class="title-row"><h1>${id ? esc(node.name) : 'Coleção'}</h1>
      ${id ? `<button class="icon-btn" data-act="menu" data-id="${id}" aria-label="Opções">⋯</button>` : ''}</div>
    <p class="kind">${id ? (isDeck ? 'Baralho' : 'Pasta') : 'Todas as suas pastas e baralhos'}</p>
    <div class="stats">
      <div class="stat hot"><b>${td}</b><span>Hoje</span></div>
      <div class="stat"><b>${s.new}</b><span>Novos</span></div>
      <div class="stat"><b>${s.mature}</b><span>Maduros</span></div>
      <div class="stat"><b>${s.total}</b><span>Total</span></div>
    </div>
    ${s.total ? `<button class="btn primary wide" data-act="study" data-id="${id || ''}" ${td ? '' : 'disabled'}>${td ? `Estudar ${plural(td, 'card', 'cards')}` : 'Tudo em dia por hoje'}</button>` : ''}
  </section>
  <section>
    <div class="sec-head"><h2>${isDeck ? 'Sub-baralhos' : 'Conteúdo'}</h2>
      <div class="sec-acts">
        ${!isDeck ? `<button class="btn sm" data-act="newFolder" data-id="${id || ''}">+ Pasta</button>` : ''}
        <button class="btn sm" data-act="newDeck" data-id="${id || ''}">+ ${isDeck ? 'Sub-baralho' : 'Baralho'}</button>
      </div></div>
    <div class="list">${rows || emptyMsg}</div>
  </section>
  ${isDeck ? `
  <section>
    <div class="sec-head"><h2>Cards <span class="muted">(${ownCards(id).length})</span></h2>
      <div class="sec-acts">
        <button class="btn sm" data-act="importCsv" data-id="${id}">Importar CSV</button>
        <button class="btn sm" data-act="exportCsv" data-id="${id}">Exportar</button>
      </div></div>
    <button class="btn wide" data-act="newCard" data-id="${id}">+ Novo card</button>
    <input type="search" class="search" id="cardSearch" placeholder="Buscar nos cards deste baralho">
    <div id="cardlist" class="list"></div>
  </section>` : ''}`;

  if (isDeck) {
    renderCardList(id);
    $('#cardSearch').addEventListener('input', () => { cardLimits[id] = 60; renderCardList(id); });
  }
}
function renderCardList(deckId) {
  const box = $('#cardlist'); if (!box) return;
  const q = ($('#cardSearch')?.value || '').trim().toLowerCase();
  let cs = ownCards(deckId).sort((a, b) => a.created - b.created);
  if (q) cs = cs.filter(c => (c.front + ' ' + c.back).toLowerCase().includes(q));
  const lim = cardLimits[deckId] || 60;
  if (!cs.length) { box.innerHTML = `<div class="empty"><p>${q ? 'Nenhum card encontrado.' : 'Nenhum card ainda. Crie um ou importe um CSV (frente,verso).'}</p></div>`; return; }
  box.innerHTML = cs.slice(0, lim).map(c => {
    const [cls, label] = cardStatus(c);
    return `<button class="row" data-act="editCard" data-id="${c.id}">
      <span class="row-main"><span class="row-title clamp">${esc(c.front)}</span><span class="row-sub clamp">${esc(c.back)}</span></span>
      <span class="chip ${cls}">${label}</span></button>`;
  }).join('') + (cs.length > lim ? `<button class="btn more" data-act="moreCards" data-id="${deckId}">Mostrar mais (${cs.length - lim})</button>` : '');
}

/* ---------------- ações ---------------- */
async function nodeMenu(id) {
  const n = state.nodes[id];
  const r = await dialog({
    title: n.name,
    body: `<div class="menu-list">
      <button class="btn" value="rename">Renomear</button>
      <button class="btn" value="move">Mover para…</button>
      ${n.type === 'folder' ? '<button class="btn" value="export">Exportar cards (CSV)</button>' : ''}
      <button class="btn danger" value="delete">Excluir</button></div>`,
    actions: [CANCEL]
  });
  if (r.value === 'rename') {
    const name = await promptName(n.type === 'folder' ? 'Renomear pasta' : 'Renomear baralho', n.name, 'Salvar');
    if (name) { n.name = name; save(); rerender(); }
  } else if (r.value === 'move') moveNode(id);
  else if (r.value === 'export') exportCsv(id);
  else if (r.value === 'delete') deleteNode(id);
}
async function moveNode(id) {
  const node = state.nodes[id], banned = new Set(descIds(id));
  const opts = [{ id: '', label: 'Coleção (raiz)' }];
  const walk = (pid, depth) => {
    for (const n of kids(pid)) {
      if (banned.has(n.id)) continue;
      if (node.type === 'deck' || n.type === 'folder') opts.push({ id: n.id, label: '   '.repeat(depth) + (n.type === 'folder' ? '📁 ' : '🗂️ ') + n.name });
      walk(n.id, depth + 1);
    }
  };
  walk(null, 1);
  const r = await dialog({
    title: `Mover "${node.name}"`,
    body: `<label class="fld"><span>Destino</span><select name="dest">${opts.map(o => `<option value="${o.id}" ${o.id === (node.parentId || '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>
      ${node.type === 'folder' ? '<p class="muted small">Pastas só podem ficar dentro de outras pastas.</p>' : '<p class="muted small">Baralhos podem ir para uma pasta ou virar sub-baralho de outro baralho.</p>'}`,
    actions: [{ label: 'Mover', value: 'ok', kind: 'primary' }, CANCEL]
  });
  if (r.value !== 'ok') return;
  node.parentId = r.data.dest || null; save(); toast('Movido.'); rerender();
}
async function deleteNode(id) {
  const n = state.nodes[id], ids = descIds(id), set = new Set(ids);
  const cs = Object.values(state.cards).filter(c => set.has(c.deckId));
  const extra = ids.length > 1 ? ` e ${plural(ids.length - 1, 'item interno', 'itens internos')}` : '';
  if (!await confirmBox('Excluir?', `"${esc(n.name)}"${extra} e ${plural(cs.length, 'card', 'cards')} serão apagados. Isso não pode ser desfeito.`, 'Excluir', 'danger')) return;
  cs.forEach(c => delete state.cards[c.id]);
  ids.forEach(i => delete state.nodes[i]);
  save(); toast('Excluído.');
  location.hash = n.parentId ? `#/n/${n.parentId}` : '#/';
}
async function cardDialog(deckId, card) {
  const isNew = !card;
  const info = card ? `<p class="muted small">${cardStatus(card)[1]} · ${plural(card.reps || 0, 'revisão', 'revisões')} · ${plural(card.lapses || 0, 'erro', 'erros')}${card.state === 'review' ? ` · intervalo ${fmtSpan(card.interval * DAY)}` : ''}</p>` : '';
  const r = await dialog({
    title: isNew ? 'Novo card' : 'Editar card',
    body: `<label class="fld"><span>Frente</span><textarea name="front" rows="3" required>${esc(card?.front)}</textarea></label>
           <label class="fld"><span>Verso</span><textarea name="back" rows="4" required>${esc(card?.back)}</textarea></label>${info}`,
    actions: isNew
      ? [{ label: 'Adicionar', value: 'add', kind: 'primary' }, { label: 'Adicionar e próximo', value: 'next' }, { label: 'Fechar', value: 'cancel', skip: true }]
      : [{ label: 'Salvar', value: 'ok', kind: 'primary' }, { label: 'Excluir', value: 'del', kind: 'danger', skip: true }, CANCEL],
    onOpen: f => f.elements.namedItem('front').focus()
  });
  const front = (r.data.front || '').trim(), back = (r.data.back || '').trim();
  if ((r.value === 'add' || r.value === 'next') && front && back) {
    addCard(deckId, front, back); save(); askPersist(); rerender();
    if (r.value === 'next') { toast('Card adicionado.'); return cardDialog(deckId); }
    return true;
  }
  if (r.value === 'ok' && front && back) { card.front = front; card.back = back; save(); return true; }
  if (r.value === 'del') {
    if (await confirmBox('Excluir card?', 'Este card e seu histórico serão apagados.', 'Excluir', 'danger')) { delete state.cards[card.id]; save(); return true; }
  }
  return false;
}
async function importCsv(deckId) {
  const r = await dialog({
    title: 'Importar CSV',
    body: `<p class="muted small">Uma linha por card: <b>frente,verso</b>. Use aspas se o texto tiver vírgula ou quebra de linha. Arquivos exportados do Anki como texto também funcionam.</p>
      <label class="fld"><span>Colar texto</span><textarea name="txt" rows="6" placeholder="O que é a onda P?,Despolarização atrial"></textarea></label>`,
    actions: [{ label: 'Continuar', value: 'ok', kind: 'primary' }, { label: 'Escolher arquivo', value: 'file' }, CANCEL]
  });
  let text = null;
  if (r.value === 'file') text = await pickFile('.csv,.txt,.tsv,text/csv,text/plain');
  else if (r.value === 'ok') text = r.data.txt;
  if (!text || !text.trim()) return;
  const rows = parseCSV(text);
  if (!rows.length) { toast('Nenhum card válido encontrado.'); return; }
  const existing = new Set(ownCards(deckId).map(c => c.front + '\u0000' + c.back));
  const fresh = rows.filter(([f, b]) => !existing.has(f + '\u0000' + b));
  const dup = rows.length - fresh.length;
  const prev = fresh.slice(0, 4).map(([f, b]) => `<div><b>${esc(f)}</b><br>${esc(b)}</div>`).join('');
  if (!fresh.length) { toast('Todos esses cards já existem neste baralho.'); return; }
  const ok = await confirmBox('Confirmar importação',
    `${plural(fresh.length, 'card novo', 'cards novos')} em "${esc(state.nodes[deckId].name)}"${dup ? ` (${plural(dup, 'duplicado ignorado', 'duplicados ignorados')})` : ''}.</p><div class="preview">${prev}</div><p>`,
    'Importar');
  if (!ok) return;
  fresh.forEach(([f, b]) => addCard(deckId, f, b));
  save(); askPersist(); toast(`${plural(fresh.length, 'card importado', 'cards importados')}.`); rerender();
}
function exportCsv(id) {
  const cs = cardsIn(id).sort((a, b) => a.created - b.created);
  if (!cs.length) { toast('Não há cards para exportar.'); return; }
  download(`${slug(state.nodes[id]?.name || 'colecao')}.csv`, toCSV(cs), 'text/csv;charset=utf-8');
}

const ACT = {
  newFolder: async pid => { const n = await promptName('Nova pasta'); if (n) { addNode('folder', n, pid); rerender(); } },
  newDeck: async pid => {
    const isSub = pid && state.nodes[pid]?.type === 'deck';
    const n = await promptName(isSub ? 'Novo sub-baralho' : 'Novo baralho');
    if (n) { const d = addNode('deck', n, pid); location.hash = `#/n/${d.id}`; }
  },
  menu: id => nodeMenu(id),
  newCard: id => cardDialog(id),
  editCard: async id => { const c = state.cards[id]; if (c && await cardDialog(c.deckId, c)) rerender(); },
  moreCards: id => { cardLimits[id] = (cardLimits[id] || 60) + 200; renderCardList(id); },
  importCsv: id => importCsv(id),
  exportCsv: id => exportCsv(id),
  study: id => { location.hash = id ? `#/estudar/${id}` : '#/estudar'; },
  sample: () => { loadSample(); rerender(); },
  flip: () => flipCard(),
  rate: (_, el) => rateCard(+el.dataset.r),
  undo: () => undoRate(),
  editCurrent: async () => { const c = state.cards[session?.cardId]; if (c && await cardDialog(c.deckId, c)) drawStudy(); },
  exportBackup: () => {
    download(`inertia-backup-${todayKey()}.json`, JSON.stringify(state), 'application/json');
    state.lastBackup = Date.now(); save(); setTimeout(rerender, 300);
  },
  importBackup: async () => {
    const text = await pickFile('.json,application/json'); if (!text) return;
    let s; try { s = normalize(JSON.parse(text)); } catch (e) { s = null; }
    if (!s) { toast('Arquivo de backup inválido.'); return; }
    const n = Object.keys(s.cards).length, f = Object.keys(s.nodes).length;
    if (!await confirmBox('Restaurar backup?', `O backup tem ${plural(f, 'pasta/baralho', 'pastas/baralhos')} e ${plural(n, 'card', 'cards')}. Tudo o que está aqui agora será substituído.`, 'Restaurar', 'danger')) return;
    state = s; await flush(); toast('Backup restaurado.'); rerender();
  },
  wipe: async () => {
    if (!await confirmBox('Apagar tudo?', 'Todas as pastas, baralhos, cards e históricos deste aparelho serão apagados. Faça um backup antes se quiser guardar algo.', 'Apagar tudo', 'danger')) return;
    state = emptyState(); await flush(); toast('Coleção apagada.'); location.hash = '#/';
  },
  persist: async () => {
    const ok = await navigator.storage?.persist?.();
    toast(ok ? 'Armazenamento persistente ativado.' : 'O navegador não concedeu agora. Instalar na tela inicial costuma ajudar.');
    rerender();
  },
  zin: () => treeZoom(1.3), zout: () => treeZoom(1 / 1.3), fit: () => treeFit()
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || el.closest('dialog')) return;
  const fn = ACT[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el.dataset.id || null, el); }
});

let persistAsked = false;
function askPersist() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  navigator.storage.persisted().then(p => { if (!p) navigator.storage.persist(); }).catch(() => {});
}

/* ---------------- estudo ---------------- */
let session = null;
function startStudy(id) {
  if (id && !state.nodes[id]) { location.hash = '#/estudar'; return; }
  if (!session || session.id !== id) session = { id, cardId: null, flipped: false, undo: null, count: 0, done: 0, lastId: null };
  pickNext(); drawStudy();
}
function queue() {
  const now = Date.now(), eod = endOfDay();
  const cs = cardsIn(session.id);
  const lrn = cs.filter(c => c.state === 'learning' || c.state === 'relearning').sort((a, b) => a.due - b.due);
  const rev = cs.filter(c => c.state === 'review' && c.due <= eod).sort((a, b) => a.due - b.due);
  const nw = cs.filter(c => c.state === 'new').sort((a, b) => a.created - b.created).slice(0, newLeft());
  const lrnNow = lrn.filter(c => c.due <= now), ahead = lrn.filter(c => c.due <= now + LEARN_AHEAD);
  return { lrnNow, ahead, rev, nw };
}
function pickNext() {
  const q = queue();
  const notLast = arr => arr.find(c => c.id !== session.lastId) || arr[0];
  let c = q.lrnNow[0];
  if (!c && (q.rev.length || q.nw.length)) {
    const useNew = q.nw.length && (!q.rev.length || session.count % 3 === 2);
    c = useNew ? q.nw[0] : notLast(q.rev);
  }
  if (!c) c = notLast(q.ahead);
  session.cardId = c ? c.id : null;
  session.flipped = false;
}
function drawStudy() {
  const name = session.id ? state.nodes[session.id].name : 'Coleção inteira';
  const c = state.cards[session.cardId];
  window.scrollTo(0, 0);
  if (!c) {
    const cs = cardsIn(session.id);
    const next = cs.filter(x => x.state !== 'new').sort((a, b) => a.due - b.due)[0];
    const newWaiting = cs.filter(x => x.state === 'new').length;
    view().innerHTML = `<div class="done">${ICON.tree}
      <h1>${session.done ? 'Sessão concluída' : 'Nada para revisar agora'}</h1>
      <p>${session.done ? `Você revisou ${plural(session.done, 'card', 'cards')} em "${esc(name)}".` : `"${esc(name)}" está em dia.`}
      ${next ? `<br>Próxima revisão em ${fmtSpan(Math.max(MIN, next.due - Date.now()))}.` : ''}
      ${newWaiting && !newLeft() ? `<br>Limite de novos de hoje atingido (${state.settings.newPerDay}); ajuste em Ajustes.` : ''}
      ${!cs.length ? '<br>Ainda não há cards aqui.' : ''}</p>
      <div class="btn-row" style="max-width:420px;margin:18px auto 0">
        ${session.undo ? '<button class="btn" data-act="undo">Desfazer última</button>' : ''}
        <a class="btn primary" href="${session.id ? `#/n/${session.id}` : '#/'}">Voltar</a></div></div>`;
    return;
  }
  const q = queue();
  const cur = c.state === 'new' ? 'n' : c.state === 'review' ? 'r' : 'l';
  const now = Date.now();
  const deckName = state.nodes[c.deckId]?.name || '';
  const btns = [1, 2, 3, 4].map(r => {
    const nx = schedule(c, r, now);
    return `<button class="r${r}" data-act="rate" data-r="${r}"><b>${['Errei', 'Difícil', 'Bom', 'Fácil'][r - 1]}</b><span>${fmtSpan(nx.due - now)}</span></button>`;
  }).join('');
  view().innerHTML = `<div class="study">
    <div class="study-top"><h2>${esc(name)}</h2>
      <div class="counts"><span class="n ${cur === 'n' ? 'cur' : ''}">${q.nw.length}</span><span class="l ${cur === 'l' ? 'cur' : ''}">${q.ahead.length}</span><span class="r ${cur === 'r' ? 'cur' : ''}">${q.rev.length}</span></div></div>
    <div class="flash" data-act="flip">
      ${session.id !== c.deckId ? `<div class="muted small">${esc(deckName)}</div>` : ''}
      <div class="front">${esc(c.front)}</div>
      ${session.flipped ? `<hr><div class="back">${esc(c.back)}</div>` : ''}
    </div>
    <div class="study-ctrl">${session.flipped ? `<div class="rate">${btns}</div>` : '<button class="btn primary wide" data-act="flip">Mostrar resposta</button>'}</div>
    <div class="study-sub">
      <button class="btn ghost sm" data-act="undo" ${session.undo ? '' : 'disabled'}>↶ Desfazer</button>
      <button class="btn ghost sm" data-act="editCurrent">Editar card</button></div>
  </div>`;
}
function flipCard() { if (!session?.cardId || session.flipped) return; session.flipped = true; drawStudy(); }
function rateCard(r) {
  const c = state.cards[session?.cardId];
  if (!c || !session.flipped) return;
  const log = dayLog();
  session.undo = { card: { ...c }, wasNew: c.state === 'new', count: session.count };
  if (c.state === 'new') log.new++;
  log.reviews++;
  state.cards[c.id] = schedule(c, r);
  session.count++; session.done++; session.lastId = c.id;
  save(); pickNext(); drawStudy();
}
function undoRate() {
  const u = session?.undo; if (!u) return;
  state.cards[u.card.id] = u.card;
  const log = dayLog();
  if (u.wasNew) log.new = Math.max(0, log.new - 1);
  log.reviews = Math.max(0, log.reviews - 1);
  session.count = u.count; session.done = Math.max(0, session.done - 1);
  session.cardId = u.card.id; session.flipped = true; session.undo = null;
  save(); drawStudy();
}
document.addEventListener('keydown', e => {
  if (!session || $('#dlg').open || /input|textarea|select/i.test(e.target.tagName)) return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); session.flipped ? rateCard(3) : flipCard(); }
  else if (session.flipped && /^[1-4]$/.test(e.key)) rateCard(+e.key);
  else if (e.key.toLowerCase() === 'z' && (e.ctrlKey || e.metaKey)) undoRate();
});

/* ---------------- ajustes ---------------- */
async function renderSettings() {
  window.scrollTo(0, 0);
  const nCards = Object.keys(state.cards).length, nNodes = Object.keys(state.nodes).length;
  let persisted = null, usage = '';
  try { persisted = await navigator.storage?.persisted?.(); } catch (e) {}
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) usage = `Usando ${(est.usage / 1048576).toFixed(1).replace('.', ',')} MB de ~${est.quota > 1073741824 ? (est.quota / 1073741824).toFixed(0) + ' GB' : (est.quota / 1048576).toFixed(0) + ' MB'} disponíveis.`;
  } catch (e) {}
  const last = state.lastBackup ? new Date(state.lastBackup).toLocaleDateString('pt-BR') : 'nunca';
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  view().innerHTML = `
  <section><h1>Ajustes</h1><p class="kind">${plural(nNodes, 'pasta/baralho', 'pastas/baralhos')} · ${plural(nCards, 'card', 'cards')}</p></section>
  <section class="card-box">
    <h2>Estudo</h2>
    <div class="inline"><label for="npd">Cards novos por dia</label><input id="npd" type="number" min="0" max="9999" value="${state.settings.newPerDay}"></div>
    <p class="muted small">Revisões não têm limite. Os botões Errei/Difícil/Bom/Fácil mostram quando o card volta.</p>
  </section>
  <section class="card-box">
    <h2>Backup</h2>
    <p class="muted small">Os dados ficam só neste navegador. Exporte um backup de vez em quando e importe-o para levar a coleção a outro aparelho. Último backup: <b>${last}</b>.</p>
    <div class="btn-row"><button class="btn primary" data-act="exportBackup">Exportar backup</button><button class="btn" data-act="importBackup">Restaurar backup</button></div>
    <button class="btn" data-act="exportCsv" data-id="">Exportar todos os cards (CSV)</button>
  </section>
  <section class="card-box">
    <h2>Armazenamento</h2>
    <p class="small">${persisted ? '✅ Persistente: o navegador não apaga os dados sozinho.' : '⚠️ Não persistente: o navegador pode limpar os dados se faltar espaço ou após longos períodos sem uso.'} ${usage}</p>
    ${persisted ? '' : '<button class="btn" data-act="persist">Pedir armazenamento persistente</button>'}
    ${standalone ? '' : '<p class="muted small"><b>Dica:</b> instale o Inertia na tela inicial. No iPhone: Compartilhar → Adicionar à Tela de Início. No Android: menu ⋮ → Instalar app. Isso protege melhor os dados e abre como um app.</p>'}
  </section>
  <section class="card-box">
    <h2>Zona de perigo</h2>
    <button class="btn danger" data-act="wipe">Apagar toda a coleção</button>
  </section>`;
  $('#npd').addEventListener('change', e => { state.settings.newPerDay = clamp(parseInt(e.target.value, 10) || 0, 0, 9999); e.target.value = state.settings.newPerDay; save(); toast('Salvo.'); });
}

/* ---------------- árvore ---------------- */
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const f1 = n => Math.round(n * 10) / 10;
const LEAF = 'M0,0 C7,-5 8,-15 0,-24 C-8,-15 -7,-5 0,0Z';
const COL = { new: '#c8cf6a', young: '#82b553', mature: '#2f6d3c', bud: '#9b8a5a' };

let T = { x: 0, y: 0, k: 1 };
function renderTree() {
  const S = computeStats();
  const own = new Map();
  const now = Date.now(), eod = endOfDay();
  for (const c of Object.values(state.cards)) {
    let o = own.get(c.deckId); if (!o) own.set(c.deckId, o = { total: 0, new: 0, young: 0, mature: 0, due: 0 });
    o.total++;
    if (c.state === 'new') o.new++; else if (c.state === 'review' && c.interval >= 21) o.mature++; else o.young++;
    if (isDue(c, now, eod)) o.due++;
  }
  const build = pid => kids(pid).map(n => ({ n, kids: build(n.id) }));
  const root = { n: null, kids: build(null) };
  const countLeaves = t => (t.L = t.kids.length ? t.kids.reduce((a, k) => a + countLeaves(k), 0) : 1);
  countLeaves(root);
  let maxD = 0;
  const setDepth = (t, d) => { t.d = d; maxD = Math.max(maxD, d); t.kids.forEach(k => setDepth(k, d + 1)); };
  setDepth(root, 0);

  const mass = t => 1 + S(t.n?.id).total / 6 + t.L * 0.8 + (t.kids.length ? 1 : 0);
  const width = t => Math.min(34, 2.2 + 2.3 * Math.sqrt(mass(t)));
  const tw = clamp(width(root) * 1.15, 12, 46);
  const TRUNK = 150 + Math.min(80, maxD * 12);
  const SPAN = root.L <= 1 ? 0 : Math.min(2.75, 0.5 + 0.32 * root.L);
  const L = Math.max(115, root.L * 64 / (Math.max(SPAN, 0.8) * Math.max(1, maxD)));

  const place = (t, a0, a1) => {
    t.a = (a0 + a1) / 2;
    if (t.d === 0) { t.x = 0; t.y = -TRUNK; }
    else {
      const r = rng(hashStr(t.n.id));
      const R = t.d * L * (0.94 + r() * 0.12);
      const a = t.a + (r() - 0.5) * 0.04;
      t.x = Math.sin(a) * R; t.y = -TRUNK - Math.cos(a) * R * 0.92;
    }
    let a = a0;
    t.kids.forEach(k => { const w = (a1 - a0) * k.L / t.L; place(k, a, a + w); a += w; });
  };
  place(root, -SPAN / 2, SPAN / 2);

  const all = []; const walk = t => { all.push(t); t.kids.forEach(walk); }; walk(root);
  const xs = all.map(t => t.x);
  const halfW = Math.max(260, Math.max(...xs.map(Math.abs)) + 120);

  // ---- raízes: crescem com o total de revisões feitas
  const R = rng(hashStr(String(state.created)));
  const totalReps = Object.values(state.cards).reduce((a, c) => a + (c.reps || 0), 0);
  const nRoots = 4 + Math.min(6, root.kids.length);
  const rootLen = 70 + 26 * Math.log2(1 + totalReps);
  let maxRootY = 40; const roots = [];
  const growRoot = (x, y, ang, len, w, depth) => {
    const segs = 6, sl = len / segs, pts = [[x, y]];
    let a = ang;
    for (let s = 0; s < segs; s++) { a += (R() - 0.5) * 0.55; a *= 0.93; x += Math.sin(a) * sl; y += Math.cos(a) * sl; pts.push([x, y]); }
    for (let s = 0; s < segs; s++) {
      const ww = Math.max(0.8, w * (1 - s / segs));
      roots.push(`<path d="M${f1(pts[s][0])},${f1(pts[s][1])} L${f1(pts[s + 1][0])},${f1(pts[s + 1][1])}" stroke-width="${f1(ww)}"/>`);
      maxRootY = Math.max(maxRootY, pts[s + 1][1]);
      if (depth < 2 && s > 0 && R() < 0.42) {
        const side = R() < 0.5 ? -1 : 1;
        growRoot(pts[s][0], pts[s][1], a + side * (0.6 + R() * 0.6), len * (0.35 + R() * 0.2), ww * 0.6, depth + 1);
      }
    }
  };
  for (let i = 0; i < nRoots; i++) {
    const t = (i + 0.5) / nRoots;
    growRoot((t - 0.5) * tw * 1.3, 4, (t - 0.5) * 2.5 + (R() - 0.5) * 0.25, rootLen * (0.7 + R() * 0.5), tw * 0.36, 0);
  }

  // ---- galhos
  const dir = a => [Math.sin(a), -Math.cos(a) * 0.92];
  const branches = [], knots = [], leaves = [], fruits = [], labels = [], hits = [];
  all.forEach(t => {
    if (!t.n) return;
    const p = all.find(x => x.kids.includes(t));
    const [dpx, dpy] = dir(p.a), [dcx, dcy] = dir(t.a);
    const len = Math.hypot(t.x - p.x, t.y - p.y);
    const c1 = [p.x + dpx * len * 0.45, p.y + dpy * len * 0.45], c2 = [t.x - dcx * len * 0.35, t.y - dcy * len * 0.35];
    const w = width(t);
    const d = `M${f1(p.x)},${f1(p.y)} C${f1(c1[0])},${f1(c1[1])} ${f1(c2[0])},${f1(c2[1])} ${f1(t.x)},${f1(t.y)}`;
    branches.push({ d, w, depth: t.d });
  });
  branches.sort((a, b) => a.depth - b.depth);

  all.forEach(t => {
    if (!t.n) return;
    const { n } = t, w = width(t), nav = `#/n/${n.id}`;
    if (n.type === 'folder') {
      knots.push(`<circle cx="${f1(t.x)}" cy="${f1(t.y)}" r="${f1(4 + w * 0.32)}" class="knot"/>`);
    }
    if (n.type === 'deck') {
      const o = own.get(n.id) || { total: 0, new: 0, young: 0, mature: 0, due: 0 };
      if (!o.total) {
        leaves.push(`<g transform="translate(${f1(t.x)},${f1(t.y)}) rotate(${f1(t.a * 57.3)})"><path d="M0,0 C5,-4 5,-10 0,-15 C-5,-10 -5,-4 0,0Z" fill="${COL.bud}" class="leaf"/></g>`);
      } else {
        const nL = clamp(2 + Math.ceil(Math.log2(o.total + 1)), 3, 11);
        const r = rng(hashStr(n.id + 'l'));
        const sc = 0.85 + Math.min(0.5, nL * 0.04);
        for (let i = 0; i < nL; i++) {
          const frac = (i + 0.5) / nL;
          const col = frac < o.mature / o.total ? COL.mature : frac < (o.mature + o.young) / o.total ? COL.young : COL.new;
          const spread = Math.min(2.6, 0.9 + nL * 0.17);
          const ang = t.a + (i / (nL - 1 || 1) - 0.5) * spread + (r() - 0.5) * 0.3;
          leaves.push(`<g transform="translate(${f1(t.x)},${f1(t.y)}) rotate(${f1(ang * 57.3)}) scale(${f1(sc * (0.85 + r() * 0.3))})"><path d="${LEAF}" fill="${col}" class="leaf"/><path d="M0,-2 L0,-19" class="vein"/></g>`);
        }
      }
      if (o.due) {
        const fx = t.x + 15, fy = t.y + 10;
        fruits.push(`<circle cx="${f1(fx)}" cy="${f1(fy)}" r="${o.due > 99 ? 12 : 10}" fill="#c4532f" stroke="#7d2c16" stroke-width="1"/><circle cx="${f1(fx - 3)}" cy="${f1(fy - 3)}" r="2.5" fill="#fff" opacity=".35"/><text x="${f1(fx)}" y="${f1(fy + 3.5)}" text-anchor="middle" class="fruit-n">${o.due > 999 ? '999+' : o.due}</text>`);
      }
    }
    const label = n.name.length > 24 ? n.name.slice(0, 23) + '…' : n.name;
    const ly = n.type === 'deck' ? t.y + 34 : t.y + 24;
    labels.push(`<text x="${f1(t.x)}" y="${f1(ly)}" text-anchor="middle" class="tlabel ${n.type}">${esc(label)}</text>`);
    hits.push(`<circle cx="${f1(t.x)}" cy="${f1(t.y + 4)}" r="30" class="hit" data-nav="${nav}"/>`);
  });

  const bw = tw * 0.95, ttw = tw / 2;
  const trunk = `M${-bw},4 C${f1(-bw * 0.55)},-30 ${f1(-ttw)},${f1(-TRUNK * 0.55)} ${f1(-ttw * 0.85)},${-TRUNK} L${f1(ttw * 0.85)},${-TRUNK} C${f1(ttw)},${f1(-TRUNK * 0.55)} ${f1(bw * 0.55)},-30 ${bw},4 Z`;
  const groundY = maxRootY + 30;
  const wave = [];
  for (let x = -halfW; x <= halfW; x += 40) wave.push(`${x},${f1(Math.sin(x / 70) * 3)}`);

  const total = S(null).total;
  const svg = `
    <defs>
      <linearGradient id="bark" x1="0" x2="1"><stop offset="0" stop-color="#4a3322"/><stop offset=".45" stop-color="#7a5536"/><stop offset="1" stop-color="#4f3624"/></linearGradient>
      <linearGradient id="soil" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8a6a45" stop-opacity=".30"/><stop offset="1" stop-color="#8a6a45" stop-opacity="0"/></linearGradient>
    </defs>
    <rect x="${-halfW}" y="0" width="${halfW * 2}" height="${f1(groundY)}" fill="url(#soil)"/>
    <g fill="none" stroke="#6b4a2f" stroke-linecap="round" stroke-linejoin="round" opacity=".85">${roots.join('')}</g>
    <polyline points="${wave.join(' ')}" fill="none" stroke="#6f8f4e" stroke-width="3" stroke-linecap="round" opacity=".7"/>
    <g fill="none" stroke="url(#bark)" stroke-linecap="round">${branches.map(b => `<path d="${b.d}" stroke="#5c4029" stroke-width="${f1(b.w)}"/>`).join('')}</g>
    <g fill="none" stroke="#a07a55" stroke-linecap="round" opacity=".35">${branches.map(b => `<path d="${b.d}" stroke-width="${f1(Math.max(1, b.w * 0.25))}" transform="translate(${f1(-b.w * 0.18)},0)"/>`).join('')}</g>
    <path d="${trunk}" fill="url(#bark)"/>
    <g fill="#4a3322" stroke="#a07a55" stroke-width="1.2">${knots.join('')}</g>
    <g stroke="rgba(0,0,0,.18)" stroke-width=".6">${leaves.join('')}</g>
    ${fruits.join('')}
    ${labels.join('')}
    <text x="0" y="${f1(-TRUNK * 0.45)}" text-anchor="middle" class="tlabel trunk" transform="rotate(-90 0 ${f1(-TRUNK * 0.45)})">Coleção</text>
    ${hits.join('')}
    <rect x="${-bw}" y="${-TRUNK}" width="${bw * 2}" height="${TRUNK}" class="hit" data-nav="#/"/>`;

  view().innerHTML = `<div class="tree-wrap">
    <svg id="treeSvg" class="tree-svg" role="img" aria-label="Árvore da coleção"><g id="world">${svg}</g></svg>
    <div class="tree-ctrl"><button data-act="zin" aria-label="Aproximar">+</button><button data-act="zout" aria-label="Afastar">−</button><button data-act="fit" aria-label="Centralizar">⤢</button></div>
    <div class="tree-legend">
      <span><i style="background:${COL.new}"></i>novos</span><span><i style="background:${COL.young}"></i>aprendendo</span>
      <span><i style="background:${COL.mature}"></i>maduros</span><span><i class="fr"></i>para hoje</span>
      <span>raízes crescem com suas revisões</span></div>
    ${!Object.keys(state.nodes).length ? `<div class="tree-empty"><div><p>Sua árvore ainda é só uma semente. Cada pasta vira um galho, cada baralho ganha folhas, e as raízes crescem conforme você revisa.</p><a class="btn primary sm" href="#/">Criar a primeira pasta</a></div></div>` : ''}
    ${total === 0 && Object.keys(state.nodes).length ? '' : ''}
  </div>`;
  const leafStyle = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  leafStyle.textContent = '.vein{stroke:rgba(255,255,255,.35);stroke-width:.8;fill:none}';
  $('#treeSvg').prepend(leafStyle);
  setupPanZoom();
  treeFit();
}
function applyT() { $('#world')?.setAttribute('transform', `translate(${f1(T.x)} ${f1(T.y)}) scale(${T.k.toFixed(4)})`); }
function treeFit() {
  const svg = $('#treeSvg'), w = $('#world'); if (!svg || !w) return;
  w.removeAttribute('transform');
  const bb = w.getBBox(), W = svg.clientWidth, H = svg.clientHeight;
  const k = clamp(Math.min(W / (bb.width + 40), (H - 50) / (bb.height + 40)), 0.15, 1.6);
  T = { k, x: W / 2 - (bb.x + bb.width / 2) * k, y: (H - 50) / 2 - (bb.y + bb.height / 2) * k + 8 };
  applyT();
}
function zoomAt(cx, cy, f) {
  const k2 = clamp(T.k * f, 0.12, 5);
  T.x = cx - (cx - T.x) * (k2 / T.k); T.y = cy - (cy - T.y) * (k2 / T.k); T.k = k2; applyT();
}
function treeZoom(f) { const svg = $('#treeSvg'); if (svg) zoomAt(svg.clientWidth / 2, svg.clientHeight / 2, f); }
function setupPanZoom() {
  const svg = $('#treeSvg');
  const pts = new Map(); let moved = 0, downTarget = null, pinch = null;
  const pos = e => { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  svg.addEventListener('pointerdown', e => {
    svg.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, pos(e));
    if (pts.size === 1) { moved = 0; downTarget = e.target; }
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; }
  });
  svg.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const p = pos(e), old = pts.get(e.pointerId);
    pts.set(e.pointerId, p);
    if (pts.size === 1) {
      T.x += p[0] - old[0]; T.y += p[1] - old[1];
      moved += Math.abs(p[0] - old[0]) + Math.abs(p[1] - old[1]);
      if (moved > 6) svg.classList.add('dragging');
      applyT();
    } else if (pts.size === 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      T.x += m[0] - pinch.m[0]; T.y += m[1] - pinch.m[1];
      zoomAt(m[0], m[1], d / (pinch.d || d));
      pinch = { d, m }; moved = 99;
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 0) {
      svg.classList.remove('dragging');
      if (moved < 7 && e.type === 'pointerup') {
        const hit = downTarget?.closest?.('[data-nav]');
        if (hit) location.hash = hit.getAttribute('data-nav');
      }
    } else if (pts.size === 1) moved = 99;
  };
  svg.addEventListener('pointerup', up);
  svg.addEventListener('pointercancel', up);
  svg.addEventListener('wheel', e => { e.preventDefault(); const [x, y] = pos(e); zoomAt(x, y, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
}
window.addEventListener('resize', () => { if (location.hash.startsWith('#/arvore')) treeFit(); });

/* ---------------- exemplo ---------------- */
function loadSample() {
  const med = addNode('folder', 'Medicina');
  const cardio = addNode('deck', 'Cardiologia', med.id);
  const arr = addNode('deck', 'Arritmias', cardio.id);
  const nefro = addNode('deck', 'Nefrologia', med.id);
  const lang = addNode('folder', 'Idiomas');
  const en = addNode('deck', 'Inglês', lang.id);
  [['O que a onda P representa no ECG?', 'Despolarização atrial'],
   ['Duração normal do intervalo PR', '120 a 200 ms'],
   ['O que o complexo QRS representa?', 'Despolarização ventricular']].forEach(([f, b]) => addCard(cardio.id, f, b));
  [['Achados clássicos de fibrilação atrial no ECG', 'Ausência de ondas P e intervalos RR irregularmente irregulares'],
   ['Flutter atrial típico: aspecto das ondas F', 'Ondas em "dente de serra", melhor vistas em DII, DIII e aVF']].forEach(([f, b]) => addCard(arr.id, f, b));
  [['Equação recomendada pelo KDIGO para estimar a TFG em adultos', 'CKD-EPI'],
   ['Critério temporal para definir doença renal crônica', 'Alteração de estrutura ou função renal por mais de 3 meses']].forEach(([f, b]) => addCard(nefro.id, f, b));
  [['overwhelming', 'avassalador, esmagador'], ['to cope with', 'lidar com'], ['thorough', 'minucioso, completo']].forEach(([f, b]) => addCard(en.id, f, b));
  save(); toast('Exemplo carregado.');
}

/* ---------------- início ---------------- */
async function init() {
  let s = null;
  try { s = normalize(await dbGet('state')); } catch (e) {}
  state = s || emptyState();
  if (!s) flush();
  window.addEventListener('hashchange', route);
  route();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
