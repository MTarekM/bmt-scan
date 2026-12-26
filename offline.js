/* BMT Scan — offline registry on the phone.
 * A copy of the registry (BMT records, malignant hematology tabs, form fields, pick lists) lives in IndexedDB.
 * Clinicians search and edit it with no connection, and enter data from photographed pages with the photo
 * shown beside the form. Every edit waits in an outbox and is pushed to the sheet when a connection is back;
 * then a fresh copy is pulled. Nothing here needs a reading service or an API key.
 * Loaded before app.js; uses app.js helpers at call time.
 */
'use strict';

/* ------------------------------------------------------------ local copy */
const getSnap = () => tx('reg', 'readonly', s => req(s.get('snapshot'))).then(x => x || null);
const putSnap = snap => tx('reg', 'readwrite', s => req(s.put(Object.assign(snap, { key: 'snapshot' }))));
const allOut = () => tx('outbox', 'readonly', s => req(s.getAll())).then(a => a.sort((x, y) => x.at - y.at));
const putOut = it => tx('outbox', 'readwrite', s => req(s.put(it)));
const delOut = id => tx('outbox', 'readwrite', s => req(s.delete(id)));
let SNAP = null;                                   // in-memory copy of the snapshot
async function snap() { if (!SNAP) SNAP = await getSnap(); return SNAP; }

function normAr(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\s+/g, ' ').trim();
}
const bmtObj = (S0, row) => { const o = {}; S0.bmt.headers.forEach((h, i) => { o[h] = row[i]; }); return o; };
function bmtIndex(S0, id) { const k = S0.bmt.headers.indexOf('record_id'); return S0.bmt.rows.findIndex(r => r[k] === id); }
function mhObjs(S0, tab) {
  const t = S0.mh && S0.mh[tab]; if (!t) return [];
  return t.rows.map(r => { const o = {}; t.headers.forEach((h, i) => { o[h] = r[i]; }); return o; });
}
function mhSetRow(S0, tab, obj) {
  const t = S0.mh[tab]; const k = t.headers.indexOf(t.idCol);
  const arr = t.headers.map(h => obj[h] == null ? '' : obj[h]);
  const i = t.rows.findIndex(r => r[k] === obj[t.idCol]);
  if (i >= 0) t.rows[i] = arr; else t.rows.push(arr);
}

/** Apply one outbox item to the local copy, so the phone shows it before it is synced. */
function applyItem(S0, it) {
  if (it.kind === 'bmt') {
    const H = S0.bmt.headers; let i = bmtIndex(S0, it.recordId);
    if (i < 0) { const row = H.map(() => ''); row[H.indexOf('record_id')] = it.recordId; S0.bmt.rows.push(row); i = S0.bmt.rows.length - 1; }
    Object.keys(it.values).forEach(c => { const j = H.indexOf(c); if (j >= 0) S0.bmt.rows[i][j] = it.values[c]; });
  } else if (S0.mh && S0.mh[it.tab]) {
    const t = S0.mh[it.tab], id = it.row[t.idCol];
    const cur = mhObjs(S0, it.tab).find(o => o[t.idCol] === id) || {};
    mhSetRow(S0, it.tab, Object.assign(cur, it.row));
  }
}

/** Save an edit: local copy now, sheet later. values holds only changed fields; base the values before the edit. */
async function saveEdit(item) {
  const S0 = await snap();
  item.id = item.id || uid(); item.at = Date.now();
  applyItem(S0, item); await putSnap(S0); await putOut(item);
  offSync();
}

/* ----------------------------------------------------------------- sync */
let offBusy = false;
async function offSync(force) {
  if (offBusy || !navigator.onLine || !S.url || !S.token) return;
  offBusy = true;
  try {
    const out = await allOut();
    if (out.length) {
      const r = await call('push', { items: out.map(({ id, kind, tab, recordId, values, base, row, caseId }) => ({ id, kind, tab, recordId, values, base, row, caseId })) });
      const map = r.idMap || {};
      const conflicts = JSON.parse(localStorage.getItem('conflicts') || '[]');
      for (const res of r.results || []) {
        if (!res.ok) { const it = out.find(o => o.id === res.id); if (it) { it.error = res.error; await putOut(it); } continue; }
        (res.conflicts || []).forEach(c => conflicts.push(Object.assign({ at: Date.now(), recordId: res.recordId, rowId: res.rowId, tab: res.tab }, c)));
        await delOut(res.id);
      }
      for (const it of await allOut()) {                       // later edits made on the phone keep pointing at the new ids
        let ch = false;
        if (it.recordId && map[it.recordId]) { it.recordId = map[it.recordId]; ch = true; }
        if (it.row) Object.keys(it.row).forEach(k => { if (map[it.row[k]]) { it.row[k] = map[it.row[k]]; ch = true; } });
        if (ch) await putOut(it);
      }
      for (const c of await allCases()) {
        if (c.recordId && map[c.recordId]) { c.recordId = map[c.recordId]; await putCase(c); }
      }
      localStorage.setItem('conflicts', JSON.stringify(conflicts.slice(-200)));
    }
    await uploadPhotos();
    const last = +(localStorage.getItem('pulledAt') || 0);
    if (force || out.length || Date.now() - last > 10 * 60e3) await pull();
  } catch (e) {
    localStorage.setItem('syncError', String(e.message || e));
  } finally { offBusy = false; refreshOffline(); }
}

async function pull() {
  const r = await call('pull', {});
  const S0 = { bmt: r.bmt, form: r.form, picklists: r.picklists, mh: r.mh || {}, mhLists: r.mhLists || {}, mode: r.mode, pulledAt: r.pulledAt };
  for (const it of await allOut()) applyItem(S0, it);        // keep edits that have not reached the sheet yet
  await putSnap(S0); SNAP = S0;
  localStorage.setItem('pulledAt', String(Date.now())); localStorage.removeItem('syncError');
}

/** Photos of files that were entered go to the case's Drive folder (no reading, just kept with the record). */
async function uploadPhotos() {
  for (const c of await allCases()) {
    if (c.status !== 'saved') continue;
    c.stored = c.stored || {};
    let changed = false;
    for (let i = 0; i < c.pages.length; i++) {
      const p = await getPage(c.pages[i]); if (!p) continue;
      const key = p.id + ':' + p.w + 'x' + p.h;
      if (c.stored[i + 1] === key) continue;
      const small = await processImage(p.blob, { clean: false, maxSide: SEND_SIDE });
      await call('storePage', { caseId: c.id, page: i + 1, image: await blobToB64(small.blob) });
      c.stored[i + 1] = key; changed = true;
      await putCase(c);
    }
    if (changed) refreshOffline();
  }
}
function refreshOffline() { if (['home', 'registry', 'record', 'mhp'].includes(current.view)) render(); }

/* -------------------------------------------------------------- form bits */
function fieldDefs(S0) {
  const F = S0.form, H = F.headers, ix = n => H.indexOf(n);
  return F.rows.map(r => ({ section: r[ix('section')], column: r[ix('column')], type: r[ix('type')], unit: r[ix('unit')], hint: r[ix('hint')] }))
    .filter(f => f.column && S0.bmt.headers.includes(f.column) && f.type !== 'derived' && f.type !== 'unit');
}
function pickOptions(S0, col) { return (S0.picklists || []).filter(r => r[0] === col).map(r => String(r[1])); }
function inputFor(f, val, opts) {
  const v = val == null ? '' : String(val), name = esc(f.column);
  if ((f.type === 'pick' || opts.strict) && opts.list.length) {
    const list = opts.list.includes(v) || !v ? opts.list : [v].concat(opts.list);
    return `<select data-col="${name}"><option value=""></option>${list.map(o => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  }
  const dl = opts.list.length ? `list="dl-${name.replace(/\W/g, '_')}"` : '';
  const datalist = opts.list.length ? `<datalist id="dl-${name.replace(/\W/g, '_')}">${opts.list.map(o => `<option value="${esc(o)}">`).join('')}</datalist>` : '';
  if (f.type === 'date') return `<input type="date" data-col="${name}" value="${esc(/^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '')}">${v && !/^\d{4}-\d{2}-\d{2}/.test(v) ? `<div class="small muted">sheet: ${esc(v)}</div>` : ''}`;
  if (f.type === 'num') return `<input type="text" inputmode="decimal" data-col="${name}" value="${esc(v)}" ${dl}>${datalist}`;
  return `<input type="text" dir="auto" data-col="${name}" value="${esc(v)}" ${dl}>${datalist}`;
}
function collect(root, orig) {
  const values = {}, base = {};
  root.querySelectorAll('[data-col]').forEach(el => {
    const c = el.dataset.col, nv = el.value.trim(), ov = orig[c] == null ? '' : String(orig[c]);
    if (nv !== ov.trim()) { values[c] = nv; base[c] = orig[c] == null ? '' : orig[c]; }
  });
  return { values, base };
}

/* ------------------------------------------------------------ photo strip */
async function photoStrip(caseId) {
  if (!caseId) return '';
  const c = await getCase(caseId); if (!c || !c.pages.length) return '';
  return `<div class="viewer" id="viewer" data-case="${esc(caseId)}" data-i="0" data-z="1">
    <div class="vscroll"><img id="vimg" alt="page"></div>
    <div class="vctl"><button class="secondary" data-v="prev">◀</button><span id="vn" class="small"></span>
    <button class="secondary" data-v="out">−</button><button class="secondary" data-v="in">+</button>
    <button class="secondary" data-v="rot">⟳</button><button class="secondary" data-v="next">▶</button>
    <button class="secondary" data-v="hide">Hide</button></div></div>`;
}
async function wireViewer() {
  const box = $('#viewer'); if (!box) return;
  const c = await getCase(box.dataset.case), img = $('#vimg');
  let url = null, rot = 0;
  async function show() {
    const i = +box.dataset.i, z = +box.dataset.z, p = await getPage(c.pages[i]);
    if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(p.blob);
    img.src = url; img.style.width = (z * 100) + '%'; img.style.transform = rot ? `rotate(${rot}deg)` : '';
    $('#vn').textContent = 'page ' + (i + 1) + ' of ' + c.pages.length;
  }
  box.querySelectorAll('[data-v]').forEach(b => b.onclick = () => {
    const a = b.dataset.v, n = c.pages.length;
    if (a === 'prev') box.dataset.i = Math.max(0, +box.dataset.i - 1);
    if (a === 'next') box.dataset.i = Math.min(n - 1, +box.dataset.i + 1);
    if (a === 'in') box.dataset.z = Math.min(4, +box.dataset.z + 0.5);
    if (a === 'out') box.dataset.z = Math.max(1, +box.dataset.z - 0.5);
    if (a === 'rot') rot = (rot + 90) % 360;
    if (a === 'hide') { box.classList.toggle('mini'); b.textContent = box.classList.contains('mini') ? 'Show' : 'Hide'; return; }
    show();
  });
  show();
}

/* ------------------------------------------------------------ registry list */
function syncLine(S0, outN) {
  const err = localStorage.getItem('syncError');
  const when = S0 ? new Date(S0.pulledAt).toLocaleString() : 'never';
  return `${S0 ? (S0.mode === 'test' ? 'Test copy' : 'Registry') + ' on this phone, updated ' + esc(when) : 'No copy on this phone yet'}.
    ${outN ? `<b>${outN} change(s)</b> wait to reach the sheet.` : 'All changes are on the sheet.'}
    ${err ? `<div class="small" style="color:var(--bad)">Last sync: ${esc(err)}</div>` : ''}`;
}
async function renderRegistry(v) {
  $('#title').textContent = 'Registry';
  const S0 = await snap(), outN = (await allOut()).length;
  const kind = sessionStorage.getItem('regKind') || 'bmt';
  const q = sessionStorage.getItem('regQ') || '';
  if (!S0) {
    v.innerHTML = `<section class="card">${syncLine(S0, outN)}<p>The phone needs a connection once to copy the registry. After that it works with no signal.</p>
      <button id="pullNow">Copy the registry to this phone</button></section>`;
    $('#pullNow').onclick = async () => { toast('Copying…'); await offSync(true); render(); };
    return;
  }
  const conflicts = JSON.parse(localStorage.getItem('conflicts') || '[]');
  let list = '';
  const nq = normAr(q);
  if (kind === 'bmt') {
    const rows = S0.bmt.rows.map(r => bmtObj(S0, r)).filter(o => !nq || normAr([o.record_id, o.name, o.index, o.Diagnosis].join(' ')).includes(nq));
    list = rows.slice(-200).reverse().map(o => `<div class="card case rec" data-id="${esc(o.record_id)}"><div class="meta">
      <div class="name" dir="auto">${esc(o.name || '(no name)')}</div>
      <div class="small muted">${esc(o.record_id)}${/^tmp-/.test(o.record_id) ? ' (new, not synced)' : ''} · ${esc(o.Diagnosis || '')} · Day 0 ${esc(o.DayZero || '?')}</div></div></div>`).join('');
    list = `<p class="small muted">${rows.length} patient(s)${rows.length > 200 ? ', newest 200 shown: search to find others' : ''}</p>` + list;
  } else {
    const pts = mhObjs(S0, 'MH Patients').filter(o => !nq || normAr([o.mh_id, o.name, o.name_latin, o.hospital_no].join(' ')).includes(nq));
    const dx = mhObjs(S0, 'MH Diagnoses');
    list = `<p class="small muted">${pts.length} patient(s)</p>` + pts.reverse().map(o => `<div class="card case mhrec" data-id="${esc(o.mh_id)}"><div class="meta">
      <div class="name" dir="auto">${esc(o.name || o.name_latin || '(no name)')}</div>
      <div class="small muted">${esc(o.mh_id)}${/^tmp-/.test(o.mh_id) ? ' (new, not synced)' : ''} · ${esc(dx.filter(d => d.mh_id === o.mh_id).map(d => d.dx_group || d.diagnosis_as_written).join(', '))}</div></div></div>`).join('');
  }
  v.innerHTML = `<section class="card small">${syncLine(S0, outN)} <button id="syncNow" class="secondary">Sync now</button></section>
    ${conflicts.length ? `<section class="card"><h2>Changed on the sheet too (${conflicts.length})</h2>
      <p class="small muted">The sheet already had another value, so the phone's value was not written.</p>
      ${conflicts.slice(-20).map((c, i) => `<div class="flag" dir="auto">${esc(c.recordId || c.rowId)} · ${esc(c.column)}: sheet “${esc(c.sheet)}”, phone “${esc(c.phone)}”
        <button class="alt" data-cf="${conflicts.length - Math.min(20, conflicts.length) + i}">Use phone value</button></div>`).join('')}
      <button id="cfClear" class="secondary">Keep the sheet values</button></section>` : ''}
    <section class="card"><div class="row gap"><button class="${kind === 'bmt' ? '' : 'secondary'}" data-k="bmt">BMT</button>
      <button class="${kind === 'mh' ? '' : 'secondary'}" data-k="mh">Malignant hematology</button></div>
      <input id="q" dir="auto" placeholder="Search name, record number, index, diagnosis" value="${esc(q)}"></section>
    ${list}
    <button class="fab" id="newRec">+ New ${kind === 'bmt' ? 'BMT' : 'malignant'} patient</button>`;
  v.querySelectorAll('[data-k]').forEach(b => b.onclick = () => { sessionStorage.setItem('regKind', b.dataset.k); render(); });
  const qi = $('#q'); qi.oninput = () => { sessionStorage.setItem('regQ', qi.value); clearTimeout(qi.t); qi.t = setTimeout(() => { render().then(() => { const n = $('#q'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }); }, 350); };
  $('#syncNow').onclick = async () => { toast(navigator.onLine ? 'Syncing…' : 'No connection now. Changes stay on the phone.'); await offSync(true); };
  v.querySelectorAll('.rec').forEach(el => el.onclick = () => go('record', { id: el.dataset.id, caseId: current.id && current.id.caseId }));
  v.querySelectorAll('.mhrec').forEach(el => el.onclick = () => go('mhp', { id: el.dataset.id }));
  $('#newRec').onclick = () => kind === 'bmt' ? go('record', { id: 'tmp-' + uid() }) : go('mhp', { id: 'tmp-' + uid() });
  v.querySelectorAll('[data-cf]').forEach(b => b.onclick = async () => {
    const all = JSON.parse(localStorage.getItem('conflicts') || '[]'), c = all[+b.dataset.cf];
    if (c.tab) await saveEdit({ kind: 'mh', tab: c.tab, row: { [S0.mh[c.tab].idCol]: c.rowId, [c.column]: c.phone }, base: { [c.column]: c.sheet } });
    else await saveEdit({ kind: 'bmt', recordId: c.recordId, values: { [c.column]: c.phone }, base: { [c.column]: c.sheet } });
    all.splice(+b.dataset.cf, 1); localStorage.setItem('conflicts', JSON.stringify(all)); render();
  });
  if ($('#cfClear')) $('#cfClear').onclick = () => { localStorage.setItem('conflicts', '[]'); render(); };
}

/* ------------------------------------------------------------- BMT record */
async function renderRecord(v, arg) {
  const S0 = await snap(); if (!S0) return go('registry');
  const id = arg.id, i = bmtIndex(S0, id), isNew = i < 0;
  const orig = isNew ? {} : bmtObj(S0, S0.bmt.rows[i]);
  $('#title').textContent = isNew ? 'New BMT patient' : (orig.name || id);
  const defs = fieldDefs(S0), sections = [];
  defs.forEach(f => { let s = sections.find(x => x.name === f.section); if (!s) sections.push(s = { name: f.section, fields: [] }); s.fields.push(f); });
  const filled = s => s.fields.filter(f => orig[f.column] !== '' && orig[f.column] != null).length;
  v.innerHTML = (await photoStrip(arg.caseId)) + `
    <section class="card small muted">${isNew ? 'New patient: a record number is given when it reaches the sheet.' : esc(id)} · ${S0.mode === 'test' ? 'saves to the TEST tabs' : 'saves to the registry'}</section>
    <form id="recForm">${sections.map((s, k) => `<details class="card" ${k === 0 ? 'open' : ''}><summary><b>${esc(s.name)}</b> <span class="small muted">${filled(s)}/${s.fields.length}</span></summary>
      ${s.fields.map(f => `<label>${esc(f.column)}${f.unit ? ' (' + esc(f.unit) + ')' : ''}${f.hint ? `<span class="small"> · ${esc(f.hint)}</span>` : ''}
        ${inputFor(f, orig[f.column], { list: pickOptions(S0, f.column) })}</label>`).join('')}</details>`).join('')}</form>
    <button class="fab" id="saveRec">Save</button>`;
  wireViewer();
  $('#saveRec').onclick = async () => {
    const { values, base } = collect($('#recForm'), orig);
    if (!Object.keys(values).length) return toast('Nothing changed.');
    if (isNew && !values.name) return toast('Add the patient name first.');
    await saveEdit({ kind: 'bmt', recordId: id, values, base, caseId: arg.caseId || null });
    if (arg.caseId) { const c = await getCase(arg.caseId); c.status = 'saved'; c.recordId = id; c.label = c.label || values.name || orig.name || ''; c.error = null; await putCase(c); }
    toast(navigator.onLine ? 'Saved. Sending to the sheet…' : 'Saved on this phone. It goes to the sheet when you are online.');
    history.back();
  };
}

/* -------------------------------------------------- malignant hematology */
const MH_CHILD = [['MH Diagnoses', 'Diagnoses'], ['MH Lines', 'Treatment lines'], ['MH Treatments', 'Treatments (each dose or cycle)'],
  ['MH Responses', 'Responses'], ['MH Events', 'Events'], ['MH HLA', 'HLA']];
const MH_HIDE = ['photo_folder', 'transcript', 'created', 'updated', 'pages', 'page', 'confidence'];
function mhInputs(S0, tab, obj, mhId) {
  const t = S0.mh[tab], L = S0.mhLists || {};
  const dxs = mhObjs(S0, 'MH Diagnoses').filter(d => d.mh_id === mhId).map(d => d.dx_id);
  const lns = mhObjs(S0, 'MH Lines').filter(d => d.mh_id === mhId).map(d => d.line_id);
  return t.headers.filter(h => h !== t.idCol && h !== 'mh_id' && !MH_HIDE.includes(h)).map(h => {
    let list = L[h] || [], strict = false, type = /date$|^dob$/.test(h) && !/as_written|certainty/.test(h) ? 'date' : 'text';
    if (h === 'dx_id' || h === 'secondary_to_dx_id') { list = dxs; strict = true; }
    if (h === 'line_id') { list = lns; strict = true; }
    if (h === 'sex') { list = ['1', '2']; strict = true; }
    if (h === 'regimen') list = L.regimen || [];
    return `<label>${esc(h.replace(/_/g, ' '))}${h === 'sex' ? ' (1 male, 2 female)' : ''}${inputFor({ column: h, type }, obj[h], { list, strict })}</label>`;
  }).join('');
}
async function renderMhPatient(v, arg) {
  const S0 = await snap(); if (!S0) return go('registry');
  if (!S0.mh || !S0.mh['MH Patients']) { v.innerHTML = '<section class="card">The malignant hematology tabs are not on this copy yet. Sync once with a connection.</section>'; return; }
  const id = arg.id, orig = mhObjs(S0, 'MH Patients').find(o => o.mh_id === id) || {}, isNew = !orig.mh_id;
  $('#title').textContent = isNew ? 'New malignant patient' : (orig.name || orig.name_latin || id);
  const kids = MH_CHILD.map(([tab, label]) => {
    if (!S0.mh[tab]) return '';
    const t = S0.mh[tab], rows = isNew ? [] : mhObjs(S0, tab).filter(o => o.mh_id === id);
    const brief = o => [o.date || o.start_date || o.date_of_diagnosis, o.dx_group || o.regimen || o.regimen_as_written || o.response || o.event || o.person, o.phase, o.result_as_written || o.details].filter(Boolean).join(' · ');
    return `<section class="card"><h2>${esc(label)} (${rows.length})</h2>
      ${rows.map(o => `<div class="flag kid" data-tab="${esc(tab)}" data-row="${esc(o[t.idCol])}" dir="auto">${esc(brief(o) || o[t.idCol])}</div>`).join('')}
      <button class="secondary addkid" data-tab="${esc(tab)}" ${isNew ? 'disabled' : ''}>+ Add</button></section>`;
  }).join('');
  v.innerHTML = (await photoStrip(arg.caseId)) + `
    <details class="card" ${isNew ? 'open' : ''}><summary><b>Patient</b> <span class="small muted">${isNew ? 'new: number given when it reaches the sheet' : esc(id)}</span></summary>
      <form id="mhForm">${mhInputs(S0, 'MH Patients', orig, id)}</form><button id="saveP">Save patient</button></details>
    ${isNew ? '<p class="small muted">Save the patient first, then add diagnoses, lines and treatments.</p>' : ''}${kids}
    <div id="sheet"></div>`;
  wireViewer();
  $('#saveP').onclick = async () => {
    const { values, base } = collect($('#mhForm'), orig);
    if (!Object.keys(values).length) return toast('Nothing changed.');
    await saveEdit({ kind: 'mh', tab: 'MH Patients', row: Object.assign({ mh_id: id }, values), base });
    if (arg.caseId) { const c = await getCase(arg.caseId); c.status = 'saved'; c.recordId = id; c.label = c.label || values.name || orig.name || ''; c.error = null; await putCase(c); }
    toast('Saved.'); render();
  };
  const openRow = (tab, rowId) => {
    const t = S0.mh[tab], o = mhObjs(S0, tab).find(x => x[t.idCol] === rowId) || {};
    $('#sheet').innerHTML = `<section class="card" style="border:2px solid var(--c)"><h2>${esc(tab.replace('MH ', ''))}${o[t.idCol] ? ' · ' + esc(o[t.idCol]) : ' · new'}</h2>
      <form id="rowForm">${mhInputs(S0, tab, o, id)}</form><div class="row gap"><button id="saveRow">Save</button><button id="closeRow" class="secondary">Close</button></div></section>`;
    $('#sheet').scrollIntoView({ behavior: 'smooth' });
    $('#closeRow').onclick = () => { $('#sheet').innerHTML = ''; };
    $('#saveRow').onclick = async () => {
      const { values, base } = collect($('#rowForm'), o);
      if (!Object.keys(values).length) return toast('Nothing changed.');
      await saveEdit({ kind: 'mh', tab, row: Object.assign({ [t.idCol]: rowId, mh_id: id }, values), base });
      toast('Saved.'); render();
    };
  };
  v.querySelectorAll('.kid').forEach(el => el.onclick = () => openRow(el.dataset.tab, el.dataset.row));
  v.querySelectorAll('.addkid').forEach(b => b.onclick = () => openRow(b.dataset.tab, 'tmp-' + uid()));
}

/* ------------------------------------------- entering data from a scanned file */
async function renderEntry(v, caseId) {
  const c = await getCase(caseId); if (!c) return go('home');
  const S0 = await snap();
  $('#title').textContent = 'Enter data';
  if (!S0) {
    v.innerHTML = `<section class="card">The registry is not on this phone yet. Connect once and tap <b>Copy the registry</b>; after that this works offline.
      <button id="pullNow">Copy the registry to this phone</button></section>`;
    $('#pullNow').onclick = async () => { toast('Copying…'); await offSync(true); render(); };
    return;
  }
  const mh = c.registry === 'malignant';
  const q = normAr(c.label || '');
  let cands = [];
  if (mh) cands = mhObjs(S0, 'MH Patients').map(o => ({ id: o.mh_id, name: o.name || o.name_latin, sub: o.mh_id }));
  else cands = S0.bmt.rows.map(r => bmtObj(S0, r)).map(o => ({ id: o.record_id, name: o.name, sub: o.record_id + ' · ' + (o.Diagnosis || '') + ' · Day 0 ' + (o.DayZero || '?') }));
  v.innerHTML = (await photoStrip(caseId)) + `
    <section class="card"><h2>Which patient are these pages for?</h2>
      <input id="pq" dir="auto" placeholder="Type the name or number from the chart" value="${esc(c.label || '')}">
      <div id="hits"></div>
      <button id="newP" class="warn">New ${mh ? 'malignant' : 'BMT'} patient</button></section>
    <section class="card small muted">Look at the photo above while you fill in the form. Everything is saved on this phone first and goes to the ${S0.mode === 'test' ? 'test tabs' : 'registry'} when there is a connection.</section>`;
  wireViewer();
  const showHits = () => {
    const nq = normAr($('#pq').value);
    const hits = nq ? cands.filter(k => normAr(k.name + ' ' + k.sub).includes(nq)).slice(0, 12) : [];
    $('#hits').innerHTML = hits.map(k => `<div class="flag hit" data-id="${esc(k.id)}" dir="auto"><b>${esc(k.name || '')}</b> <span class="small muted">${esc(k.sub)}</span></div>`).join('') || (nq ? '<p class="small muted">No match on this phone.</p>' : '');
    $('#hits').querySelectorAll('.hit').forEach(el => el.onclick = () => go(mh ? 'mhp' : 'record', { id: el.dataset.id, caseId }));
  };
  $('#pq').oninput = showHits; showHits();
  $('#newP').onclick = () => go(mh ? 'mhp' : 'record', { id: 'tmp-' + uid(), caseId });
  void q;
}
