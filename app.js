/* BMT Scan — offline-first capture app for the transplant registry.
 * Everything a clinician does (photos, cases, PDF) works offline and is kept in IndexedDB.
 * When a connection is there, queued cases are sent page by page to the registry's web app,
 * which reads the handwriting, merges the pages and proposes a new or updated registry row
 * for the clinician to check and approve here.
 */
'use strict';

/* ------------------------------------------------------------- storage */
const DB_NAME = 'bmtscan', DB_VER = 1;
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('cases', { keyPath: 'id' });
      const p = d.createObjectStore('pages', { keyPath: 'id' });
      p.createIndex('caseId', 'caseId');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const getCase = id => tx('cases', 'readonly', s => req(s.get(id)));
const putCase = c => tx('cases', 'readwrite', s => req(s.put(c)));
const allCases = () => tx('cases', 'readonly', s => req(s.getAll()));
const delCase = id => tx('cases', 'readwrite', s => req(s.delete(id)));
const getPage = id => tx('pages', 'readonly', s => req(s.get(id)));
const putPage = p => tx('pages', 'readwrite', s => req(s.put(p)));
const delPage = id => tx('pages', 'readwrite', s => req(s.delete(id)));

/* ------------------------------------------------------------ settings */
const DEFAULT_URL = 'https://script.google.com/macros/s/AKfycby7169G6uSFGfUbxi85u58QZfo3sodulQOlCbuUH-9IrlM2ggDa4xKsJ5WMiNZYPZvK/exec';
const S = {
  get url() { return localStorage.getItem('url') || DEFAULT_URL; },
  get token() { return localStorage.getItem('token') || ''; },
  get user() { return localStorage.getItem('user') || ''; },
  get clean() { return localStorage.getItem('clean') !== '0'; },
  set(k, v) { localStorage.setItem(k, v); }
};

/* One-tap setup: a link ending in #code=... (and optionally &url=...) saves them and clears the address bar.
   The part after # never leaves the phone, so the unit code is not sent to GitHub. */
function codeFrom(text) {
  const t = (text || '').trim(); const i = t.indexOf('#');
  if (i < 0) return { code: t };
  const q = new URLSearchParams(t.slice(i + 1)); return { code: (q.get('code') || '').trim(), url: (q.get('url') || '').trim() };
}
function applySetupLink() {
  if (!location.hash || location.hash.indexOf('code=') < 0) return false;
  const { code, url } = codeFrom(location.hash);
  if (code) S.set('token', code);
  if (url && /^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+|macros)\/s\/[\w-]+\/exec$/.test(url)) S.set('url', url);
  history.replaceState(history.state, '', location.pathname + location.search);
  if (code) { toast('Set up. This phone is now linked to the registry.'); return true; }
  return false;
}

/* ------------------------------------------------------------- helpers */
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fmtDate = t => new Date(t).toLocaleString();
const STATUS = {
  draft: 'Not sent yet', queued: 'Waiting for a connection', reading: 'Reading pages', review: 'Ready to check',
  done: 'Saved to registry', error: 'Needs attention'
};
function toast(msg) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:90px;background:#1d2327;color:#fff;padding:12px;border-radius:10px;z-index:30;text-align:center'; document.body.appendChild(el); }
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 3500);
}
function blobToB64(blob) {
  return new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
}

/* ---------------------------------------------------- image processing */
const MAX_SIDE = 2200;        // kept on the phone and used for the PDF
const SEND_SIDE = 1600;       // sent for reading

function loadImage(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const im = new Image();
    im.onload = () => { URL.revokeObjectURL(url); res(im); };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not open the image')); };
    im.src = url;
  });
}
function canvasToBlob(c, q = 0.82) { return new Promise(res => c.toBlob(res, 'image/jpeg', q)); }

/** Scale, optionally rotate, and (if "clean") flatten the lighting so paper is white and ink is dark. */
async function processImage(src, { clean = S.clean, rotate = 0, maxSide = MAX_SIDE } = {}) {
  const im = src instanceof HTMLCanvasElement ? src : await loadImage(src);
  const w0 = im.naturalWidth || im.width, h0 = im.naturalHeight || im.height;
  const k = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.round(w0 * k), h = Math.round(h0 * k);
  const rot = ((rotate % 360) + 360) % 360;
  const c = document.createElement('canvas');
  c.width = rot % 180 ? h : w; c.height = rot % 180 ? w : h;
  const g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2); g.rotate(rot * Math.PI / 180);
  g.drawImage(im, -w / 2, -h / 2, w, h);
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (clean) flatten(c);
  const blob = await canvasToBlob(c);
  const t = document.createElement('canvas');
  const tk = 240 / Math.max(c.width, c.height);
  t.width = Math.round(c.width * tk); t.height = Math.round(c.height * tk);
  t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  return { blob, w: c.width, h: c.height, thumb: t.toDataURL('image/jpeg', 0.7) };
}

/** Divide by a blurred copy (the lighting) and stretch contrast: a "magic colour" scan. */
function flatten(c) {
  const g = c.getContext('2d');
  const sw = Math.max(16, Math.round(c.width / 24)), sh = Math.max(16, Math.round(c.height / 24));
  const small = document.createElement('canvas'); small.width = sw; small.height = sh;
  const sg = small.getContext('2d');
  sg.filter = 'blur(2px)';
  sg.drawImage(c, 0, 0, sw, sh);
  const bg = document.createElement('canvas'); bg.width = c.width; bg.height = c.height;
  const bgg = bg.getContext('2d'); bgg.imageSmoothingQuality = 'high';
  bgg.drawImage(small, 0, 0, c.width, c.height);
  const a = g.getImageData(0, 0, c.width, c.height), b = bgg.getImageData(0, 0, c.width, c.height);
  const d = a.data, e = b.data;
  for (let i = 0; i < d.length; i += 4) {
    for (let j = 0; j < 3; j++) {
      let v = d[i + j] / Math.max(40, e[i + j]);      // 1.0 = paper
      v = Math.min(1, v * 1.08);
      v = Math.pow(v, 2.2);                           // deepen ink, keep blue pen visible
      d[i + j] = Math.round(v * 255);
    }
  }
  g.putImageData(a, 0, 0);
}

/* ------------------------------------------------------- PDF import */
let pdfjsReady = null;
function loadPdfJs() {
  if (pdfjsReady) return pdfjsReady;
  pdfjsReady = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    s.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      res(window.pdfjsLib);
    };
    s.onerror = () => { pdfjsReady = null; rej(new Error('Opening PDFs needs a connection the first time.')); };
    document.head.appendChild(s);
  });
  return pdfjsReady;
}
async function pdfToCanvases(file, onPage) {
  const lib = await loadPdfJs();
  const doc = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp0 = page.getViewport({ scale: 1 });
    const scale = MAX_SIDE / Math.max(vp0.width, vp0.height);
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    await onPage(c, i, doc.numPages);
  }
}

/* ------------------------------------------------------------- pages */
async function addPage(caseId, src, opts) {
  const c = await getCase(caseId);
  const p = await processImage(src, opts);
  const page = { id: uid(), caseId, blob: p.blob, w: p.w, h: p.h, thumb: p.thumb, rotate: 0, sentHash: null };
  await putPage(page);
  c.pages.push(page.id);
  if (c.status !== 'draft') { c.status = 'draft'; c.proposal = null; }
  c.readPages = c.readPages || {};
  await putCase(c);
  return page;
}
async function rotatePage(pageId) {
  const p = await getPage(pageId);
  const r = await processImage(p.blob, { clean: false, rotate: 90 });
  Object.assign(p, { blob: r.blob, w: r.w, h: r.h, thumb: r.thumb });
  await putPage(p);
}

/* ----------------------------------------------------------- PDF out */
async function casePdf(c) {
  const images = [];
  for (const id of c.pages) {
    const p = await getPage(id);
    images.push({ bytes: new Uint8Array(await p.blob.arrayBuffer()), width: p.w, height: p.h });
  }
  return window.makePdf(images);
}
async function sharePdf(c) {
  const blob = await casePdf(c);
  const name = (c.label || 'bmt-file').replace(/[^\w\u0600-\u06FF -]/g, '') + '.pdf';
  const file = new File([blob], name, { type: 'application/pdf' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { /* fall back to download */ }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* -------------------------------------------------------------- server */
async function call(action, body) {
  if (!S.url || !S.token) { const e = new Error(SETUP_MSG); e.setup = true; throw e; }
  let res;
  try {
    res = await fetch(S.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // simple request: no CORS preflight
      body: JSON.stringify(Object.assign({ action, token: S.token, user: S.user }, body))
    });
  } catch (err) {
    const e = new Error(navigator.onLine
      ? 'Could not reach the registry. The network or a web filter may be blocking script.google.com. It will try again.'
      : 'No connection. It will be sent when you are online.');
    e.retryable = true; throw e;
  }
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch (err) {
    const e = new Error(/<html|<!doctype/i.test(text)
      ? 'The registry link answered with a web page, not the registry (HTTP ' + res.status + '). Check the link in Settings, or a web filter may be blocking it.'
      : 'The registry sent an answer the app could not read (HTTP ' + res.status + ').');
    e.retryable = true; throw e;
  }
  if (!j.ok) {
    const msg = j.error === 'Not authorised' ? 'The unit code was not accepted. Check it in Settings.' : (j.error || 'Server error');
    const e = new Error(msg); e.retryable = j.retryable || /ANTHROPIC_API_KEY|API key/i.test(msg); throw e;
  }
  return j;
}

const SETUP_MSG = 'Not sent: this phone is not set up yet. Open the setup link from your unit once, or enter the unit code in Settings (the gear, top right).';
function statusText(c) {
  if (c.status === 'queued' && c.error) return navigator.onLine ? 'Not sent yet' : 'Waiting for a connection';
  return STATUS[c.status] || c.status;
}

let syncing = false;
async function syncAll() {
  if (syncing || !navigator.onLine) return;
  syncing = true;
  try {
    const cases = (await allCases()).filter(c => (c.status === 'queued' || c.status === 'reading')
      && !(/ANTHROPIC_API_KEY|API key/i.test(c.error || '') && Date.now() - (c.lastTry || 0) < 5 * 60e3));   // key missing: try again every 5 minutes
    if (!S.url || !S.token) {                     // nothing can be sent: say why on each waiting file
      for (const c of cases) if (c.error !== SETUP_MSG) { c.status = 'queued'; c.error = SETUP_MSG; await putCase(c); }
      if (cases.length) refresh();
      return;
    }
    for (const c of cases) await syncCase(c.id);
  } finally { syncing = false; }
}
async function syncCase(id) {
  let c = await getCase(id);
  c.status = 'reading'; c.error = null; await putCase(c); refresh();
  try {
    for (let i = 0; i < c.pages.length; i++) {
      const n = i + 1, p = await getPage(c.pages[i]);
      if (c.readPages[n] === p.id + ':' + p.w + 'x' + p.h) continue;      // already read, unchanged
      const small = await processImage(p.blob, { clean: false, maxSide: SEND_SIDE });
      const r = await call('uploadPage', { caseId: c.id, page: n, image: await blobToB64(small.blob), mediaType: 'image/jpeg', hint: c.hint || '', registry: c.registry || 'bmt' });
      c = await getCase(id);
      c.readPages[n] = p.id + ':' + p.w + 'x' + p.h;
      c.pageInfo = c.pageInfo || {}; c.pageInfo[n] = r.summary;
      await putCase(c); refresh();
    }
    const pdf = await casePdf(c);
    const f = await call('finalize', { caseId: c.id, registry: c.registry || 'bmt', pageCount: c.pages.length, scanPdf: pdf.size < 25e6 ? await blobToB64(pdf) : null });
    c = await getCase(id);
    c.proposal = f.proposal; c.status = 'review'; c.label = c.label || (f.proposal.identity ? f.proposal.identity.name : f.proposal.org.patient.name);
    await putCase(c);
    notify('Ready to check: ' + (c.label || 'a case'));
  } catch (e) {
    c = await getCase(id);
    c.status = e.retryable || !navigator.onLine ? 'queued' : 'error';
    c.error = String(e.message || e); c.lastTry = Date.now();
    await putCase(c);
  }
  refresh();
}
function notify(msg) {
  toast(msg);
  if ('Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker && navigator.serviceWorker.ready.then(r => r.showNotification('BMT Scan', { body: msg, icon: 'icon.svg' }));
  }
}

/* --------------------------------------------------------------- views */
let current = { view: 'home', id: null };
function go(view, id) { current = { view, id }; history.pushState(current, ''); render(); }
window.onpopstate = e => { current = e.state || { view: 'home' }; render(); };
function refresh() { if (current.view === 'home' || current.view === 'case') render(); }

async function render() {
  $('#back').hidden = current.view === 'home';
  const v = $('#view');
  if (current.view === 'settings') return renderSettings(v);
  if (current.view === 'case') return renderCase(v, current.id);
  if (current.view === 'review') return renderReview(v, current.id);
  return renderHome(v);
}

async function renderHome(v) {
  $('#title').textContent = 'BMT Scan';
  const cases = (await allCases()).sort((a, b) => b.created - a.created);
  const rows = cases.map(c => {
    const thumbId = c.pages[0];
    return `<div class="card case" data-id="${c.id}">
      <img data-thumb="${thumbId || ''}" alt="">
      <div class="meta"><div class="name" dir="auto">${esc(c.label || 'Untitled file')}</div>
      <div class="small muted">${c.registry === 'malignant' ? 'Malignant hematology · ' : 'BMT · '}${c.pages.length} page(s) · ${fmtDate(c.created)}</div>
      ${c.error ? `<div class="small" style="color:var(--bad)">${esc(c.error)}</div>` : ''}</div>
      <span class="status ${c.status}${c.error ? ' error' : ''}">${statusText(c)}${c.status === 'reading' ? ' ' + Object.keys(c.readPages || {}).length + '/' + c.pages.length : ''}</span>
    </div>`;
  }).join('');
  const banner = (!S.url || !S.token) ? `<div class="card" id="setupBanner" style="border-left:4px solid var(--bad)"><b>Not set up yet.</b> Files can't be sent until you open the setup link from your unit once, or enter the unit code in Settings. <button id="goSettings" class="secondary">Open Settings</button></div>` : '';
  v.innerHTML = banner + (rows || `<div class="card muted">No files yet. Tap <b>BMT file</b> or <b>Malignant hematology file</b>, then photograph the chart pages one after another.</div>`) +
    `<div class="fabs"><button class="fab" id="newCase">+ BMT file</button><button class="fab alt2" id="newMh">+ Malignant hematology file</button></div>`;
  if ($('#goSettings')) $('#goSettings').onclick = () => go('settings');
  for (const img of v.querySelectorAll('img[data-thumb]')) {
    if (img.dataset.thumb) getPage(img.dataset.thumb).then(p => { if (p) img.src = p.thumb; });
  }
  v.querySelectorAll('.case').forEach(el => el.onclick = async () => {
    const c = await getCase(el.dataset.id);
    go(c.status === 'review' || c.status === 'done' ? 'review' : 'case', c.id);
  });
  const newCase = registry => async () => {
    const c = { id: uid(), created: Date.now(), label: '', status: 'draft', pages: [], readPages: {}, hint: '', registry };
    await putCase(c); go('case', c.id);
  };
  $('#newCase').onclick = newCase('bmt');
  $('#newMh').onclick = newCase('malignant');
}

async function renderCase(v, id) {
  const c = await getCase(id);
  if (!c) return go('home');
  $('#title').textContent = c.label || 'New patient file';
  const thumbs = [];
  for (let i = 0; i < c.pages.length; i++) {
    const p = await getPage(c.pages[i]);
    const read = c.readPages && c.readPages[i + 1];
    thumbs.push(`<div class="thumb" data-id="${p.id}"><img src="${p.thumb}" alt="page ${i + 1}"><span class="n">${i + 1}</span>
      ${read ? '<span class="ok">read</span>' : ''}
      <div class="tools"><button data-a="left" aria-label="Move earlier">◀</button><button data-a="rot" aria-label="Rotate">⟳</button>
      <button data-a="del" aria-label="Delete">✕</button><button data-a="right" aria-label="Move later">▶</button></div></div>`);
  }
  const locked = c.status === 'reading';
  v.innerHTML = `
    <section class="card">
      <label>Registry<select id="registry" ${locked ? 'disabled' : ''}>
        <option value="bmt" ${c.registry !== 'malignant' ? 'selected' : ''}>BMT (transplant work-up)</option>
        <option value="malignant" ${c.registry === 'malignant' ? 'selected' : ''}>Malignant hematology (diagnosis, every treatment line, responses)</option></select></label>
      <label>Patient (optional, helps you find the file)<input id="label" dir="auto" value="${esc(c.label)}" placeholder="name or bed"></label>
      <label>Note for the reader (optional)<input id="hint" value="${esc(c.hint)}" placeholder="e.g. second transplant, pages 10-14 are follow-up"></label>
    </section>
    <section class="card">
      <div class="row gap">
        <button id="cam" ${locked ? 'disabled' : ''}>📷 Take photos</button>
        <button id="pick" class="secondary" ${locked ? 'disabled' : ''}>Add photos or PDF</button>
      </div>
      <p class="small muted">Batch mode: keep pressing the shutter, one page after another. Tap Done when the file is finished.</p>
      <div class="grid">${thumbs.join('')}</div>
    </section>
    <section class="card">
      <div class="row gap">
        <button id="send" class="warn" ${!c.pages.length || locked ? 'disabled' : ''}>${c.status === 'error' || c.error ? 'Send again' : 'Send for reading'}</button>
        <button id="pdf" class="secondary" ${!c.pages.length ? 'disabled' : ''}>Make PDF</button>
        <button id="delCase" class="secondary">Delete file</button>
      </div>
      <p class="small muted">${(statusText(c) + (c.error ? ' — ' + esc(c.error) : '')).replace(/\.$/, '')}. Sending works offline too: the file waits and goes when a connection is back.</p>
    </section>`;
  $('#label').onchange = async e => { const x = await getCase(id); x.label = e.target.value.trim(); await putCase(x); };
  $('#registry').onchange = async e => { const x = await getCase(id); x.registry = e.target.value; x.readPages = {}; x.proposal = null; x.status = 'draft'; await putCase(x); };
  $('#hint').onchange = async e => { const x = await getCase(id); x.hint = e.target.value.trim(); await putCase(x); };
  $('#cam').onclick = () => openCamera(id);
  $('#pick').onclick = () => { const f = $('#filePick'); f.value = ''; f.onchange = () => importFiles(id, f.files); f.click(); };
  $('#pdf').onclick = async () => sharePdf(await getCase(id));
  $('#send').onclick = async () => {
    const x = await getCase(id); x.status = 'queued'; x.error = null; await putCase(x);
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    toast(!S.url || !S.token ? 'Saved, but not sent: open the setup link from your unit, or enter the unit code in Settings.' : navigator.onLine ? 'Sending…' : 'Saved. It will be sent when you are online.');
    go('home'); syncAll();
  };
  $('#delCase').onclick = async () => {
    if (!confirm('Delete this file and its photos from this phone?')) return;
    for (const pid of c.pages) await delPage(pid);
    await delCase(id); go('home');
  };
  v.querySelectorAll('.thumb button').forEach(b => b.onclick = async () => {
    const pid = b.closest('.thumb').dataset.id, x = await getCase(id), i = x.pages.indexOf(pid);
    if (b.dataset.a === 'del') { x.pages.splice(i, 1); await delPage(pid); }
    if (b.dataset.a === 'rot') await rotatePage(pid);
    if (b.dataset.a === 'left' && i > 0) [x.pages[i - 1], x.pages[i]] = [x.pages[i], x.pages[i - 1]];
    if (b.dataset.a === 'right' && i < x.pages.length - 1) [x.pages[i + 1], x.pages[i]] = [x.pages[i], x.pages[i + 1]];
    x.readPages = {}; x.status = 'draft'; x.proposal = null;      // page order changed: read again
    await putCase(x); render();
  });
}

async function importFiles(id, files) {
  for (const f of files) {
    try {
      if (f.type === 'application/pdf') {
        await pdfToCanvases(f, async (canvas, i, n) => { toast('Adding page ' + i + ' of ' + n); await addPage(id, canvas); });
      } else {
        await addPage(id, f);
      }
    } catch (e) { toast(e.message); }
  }
  render();
}

/* ---------------------------------------------------------- camera */
let stream = null, camCase = null, camCount = 0;
async function openCamera(id) {
  camCase = id; camCount = 0; $('#camCount').textContent = '0';
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 3264 }, height: { ideal: 2448 } }, audio: false });
  } catch (e) {
    // no live camera (or permission refused): fall back to the phone's own camera app, one photo at a time
    const f = $('#camPick'); f.value = ''; f.onchange = async () => { await importFiles(id, f.files); }; f.click();
    return;
  }
  $('#video').srcObject = stream; $('#camera').hidden = false;
}
async function shoot() {
  const vid = $('#video');
  if (!vid.videoWidth) return;
  const c = document.createElement('canvas'); c.width = vid.videoWidth; c.height = vid.videoHeight;
  c.getContext('2d').drawImage(vid, 0, 0);
  vid.style.opacity = '0.3'; setTimeout(() => { vid.style.opacity = '1'; }, 120);
  await addPage(camCase, c);
  camCount++; $('#camCount').textContent = String(camCount);
}
function closeCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; $('#camera').hidden = true; render();
}

/* ---------------------------------------------------------- review */
async function renderReview(v, id) {
  const c = await getCase(id);
  if (!c || !c.proposal) return go('case', id);
  if (c.proposal.registry === 'malignant') return renderMhReview(v, id, c);
  const P = c.proposal, m = P.match;
  $('#title').textContent = P.identity.name || 'Check the file';
  const decided = c.status === 'done';
  const choice = c.choice || (m.decision === 'update' ? 'update:' + m.record_id : (m.decision === 'new' ? 'new' : ''));
  const cand = (m.candidates || []).map(k => `<label class="row"><input type="radio" name="dec" value="update:${esc(k.record_id)}" ${choice === 'update:' + k.record_id ? 'checked' : ''} ${decided ? 'disabled' : ''}>
      Update ${esc(k.record_id)} <span dir="auto">${esc(k.name)}</span> <span class="small muted">(${esc(k.reasons.join(', '))})</span></label>`).join('');
  const changes = {}; (P.diff && P.diff.change || []).forEach(x => { changes[x.column] = x; });
  const cols = Object.keys(P.fields);
  const order = ['name', 'Sex', 'Age', 'Diagnosis', 'DayZero', 'Malignant/Benign'];
  cols.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const edited = c.edits || {};
  const rows = cols.map(col => {
    const f = P.fields[col], val = col in edited ? edited[col] : f.value;
    const alts = (f.conflict || []).map(a => `<button class="alt" data-col="${esc(col)}" data-v="${esc(a.value)}">p${a.page}: ${esc(a.value)}</button>`).join('');
    const ch = changes[col];
    return `<tr class="${f.confidence === 'low' ? 'conf-low' : ''}"><td>${esc(col)}<div class="small muted">p${f.page} · ${esc(f.confidence)}</div></td>
      <td><input data-col="${esc(col)}" dir="auto" value="${esc(val)}" ${decided ? 'disabled' : ''}>
      ${f.verbatim && f.verbatim !== val ? `<div class="small muted" dir="auto">chart: ${esc(f.verbatim)}</div>` : ''}${alts}
      ${ch ? `<label class="chg row"><input type="checkbox" data-accept="${esc(col)}" ${decided ? 'disabled' : ''}> replace registry value “${esc(ch.old)}”</label>` : ''}</td></tr>`;
  }).join('');
  v.innerHTML = `
    <section class="card">
      <div class="big" dir="auto">${esc(P.identity.name)}</div>
      <div class="muted">Day 0 ${esc(P.identity.dayZero || '?')} · ${esc(P.identity.diagnosis || '')} · ${P.mode === 'test' ? 'TEST MODE (writes to the test tabs)' : 'live registry'}</div>
      ${c.result ? `<p class="flag" style="border-color:var(--ok);background:#e9f7ef">Saved as <b>${esc(c.result.recordId)}</b>${c.result.optimizer ? (c.result.optimizer.ok ? '; HLA analysis added to the Optimizer tab.' : '; HLA analysis could not run: ' + esc(c.result.optimizer.error)) : ''}</p>` : ''}
    </section>
    <section class="card"><h2>Is this patient already in the registry?</h2>
      <p class="small">${esc(m.reasons.join('; '))}</p>
      <label class="row"><input type="radio" name="dec" value="new" ${choice === 'new' ? 'checked' : ''} ${decided ? 'disabled' : ''}> Add as a new patient</label>
      ${cand}
    </section>
    ${P.flags.length ? `<section class="card"><h2>Please check</h2>${P.flags.map(f => `<div class="flag" dir="auto">${esc(f)}</div>`).join('')}</section>` : ''}
    <section class="card"><h2>What the chart says (${cols.length} fields)</h2>
      <p class="small muted">Orange boxes were hard to read. Tap a grey chip to use another page's value.
      <a href="${esc(P.transcriptUrl)}" target="_blank" rel="noopener">Clean typed transcript</a> · <a href="${esc(P.folderUrl)}" target="_blank" rel="noopener">Photos</a></p>
      <table>${rows}</table>
    </section>
    ${decided ? '' : `<button class="fab" id="approve">Save to registry</button>`}`;
  v.querySelectorAll('input[data-col]').forEach(inp => inp.onchange = async () => {
    const x = await getCase(id); x.edits = x.edits || {}; x.edits[inp.dataset.col] = inp.value; await putCase(x);
  });
  v.querySelectorAll('.alt').forEach(b => b.onclick = async () => {
    const x = await getCase(id); x.edits = x.edits || {}; x.edits[b.dataset.col] = b.dataset.v; await putCase(x); render();
  });
  v.querySelectorAll('input[name=dec]').forEach(r => r.onchange = async () => { const x = await getCase(id); x.choice = r.value; await putCase(x); });
  const ap = $('#approve');
  if (ap) ap.onclick = async () => {
    const x = await getCase(id);
    const pick = (v.querySelector('input[name=dec]:checked') || {}).value;
    if (!pick) return toast('Choose new patient or which record to update.');
    const values = {};
    cols.forEach(col => { values[col] = col in (x.edits || {}) ? x.edits[col] : P.fields[col].value; });
    const acceptChanges = [...v.querySelectorAll('input[data-accept]:checked')].map(i => i.dataset.accept);
    const [decision, recordId] = pick.split(':');
    if (!confirm(decision === 'new' ? 'Add this patient to the ' + (P.mode === 'test' ? 'TEST' : '') + ' registry?' : 'Update ' + recordId + '?')) return;
    ap.disabled = true; ap.textContent = 'Saving…';
    try {
      const r = await call('approve', { caseId: id, decision, recordId, values, acceptChanges });
      x.result = r; x.status = 'done'; await putCase(x); toast('Saved as ' + r.recordId); render();
    } catch (e) { ap.disabled = false; ap.textContent = 'Save to registry'; toast(e.message); }
  };
}

/* -------------------------------------------------------- settings */
function renderSettings(v) {
  $('#title').textContent = 'Settings';
  v.innerHTML = ''; v.appendChild($('#tpl-settings').content.cloneNode(true));
  $('#sUrl').value = S.url; $('#sToken').value = S.token; $('#sUser').value = S.user; $('#sClean').checked = S.clean;
  $('#sSave').onclick = () => {
    const pasted = codeFrom($('#sToken').value); S.set('url', $('#sUrl').value.trim() || pasted.url || DEFAULT_URL); S.set('token', pasted.code); S.set('user', $('#sUser').value.trim());
    S.set('clean', $('#sClean').checked ? '1' : '0'); toast('Saved');
    requeueSetupErrors();
  };
  $('#sTest').onclick = async () => {
    $('#sSave').click();
    try { const r = await call('ping', {}); $('#sMsg').textContent = 'Connected to "' + r.registry + '" (' + r.mode + ' mode).'; }
    catch (e) { $('#sMsg').textContent = e.message; }
  };
}

/* ------------------------------------------------------------ start */
function netState() { const on = navigator.onLine; $('#net').textContent = on ? 'online' : 'offline'; $('#net').classList.toggle('on', on); if (on) syncAll(); }
window.addEventListener('online', netState); window.addEventListener('offline', netState);
$('#back').onclick = () => history.back();
$('#settingsBtn').onclick = () => go('settings');
$('#shutter').onclick = shoot; $('#camDone').onclick = closeCamera;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
function requeueSetupErrors() {
  return allCases().then(async cs => { for (const c of cs) if (c.status === 'error' && /unit code|registry link|not set up|ANTHROPIC_API_KEY|API key/i.test(c.error || '')) { c.status = 'queued'; await putCase(c); } syncAll(); });
}
applySetupLink(); requeueSetupErrors();
history.replaceState(current, '');
window.addEventListener('hashchange', () => { if (applySetupLink()) { render(); requeueSetupErrors(); } });
netState(); render();
setInterval(syncAll, 30000);
if (!S.token) setTimeout(() => toast('First, open the setup link from your unit, or enter the unit code in Settings.'), 600);
