/* Malignant hematology registry: the review screen. Uses $, esc, getCase, putCase, call, toast and
 * render from app.js. The proposal comes from the sheet script's MhApp.gs finalize action. */

const MH_PATIENT_FIELDS = [
  ['name', 'Name (as written)'], ['name_latin', 'Name (Latin letters)'], ['rank', 'Rank'], ['hospital_no', 'Hospital number'],
  ['sex', 'Sex (1 male, 2 female)'], ['dob', 'Date of birth'], ['age_at_presentation', 'Age at presentation'],
  ['date_first_presentation', 'Date of first presentation'], ['referred_from', 'Referred from'],
  ['comorbidities', 'Comorbidities'], ['past_history', 'Past history'], ['current_status', 'Current status'],
  ['last_follow_up', 'Last follow-up']
];

async function renderMhReview(v, id, c) {
  const P = c.proposal, org = P.org, m = P.match, pv = P.preview || { rows: {}, skipped: {} };
  const decided = c.status === 'done';
  const pat = Object.assign({}, pv.patient || {}, c.mhEdits || {});
  $('#title').textContent = org.patient.name || 'Check the file';
  const choice = c.choice || (m.decision === 'update' ? 'update:' + m.mh_id : m.decision === 'new' ? 'new' : '');
  const ex = c.mhExclude || {};
  const diff = {}; (pv.patientDiff || []).forEach(d => { diff[d.column] = d; });

  const pRows = MH_PATIENT_FIELDS.map(([k, label]) => {
    const d = diff[k];
    return `<tr><td>${esc(label)}</td><td><input data-p="${k}" dir="auto" value="${esc(pat[k])}" ${decided ? 'disabled' : ''}>
      ${d && d.kind === 'change' ? `<label class="chg row"><input type="checkbox" data-accept="${k}" ${decided ? 'disabled' : ''}> replace registry value “${esc(d.old)}”</label>` : ''}</td></tr>`;
  }).join('');

  const dx = (pv.rows.diagnoses || []).map(d => `<tr><td><b>${esc(d.dx_group)}</b><div class="small muted">${esc(d.date_of_diagnosis || 'no date')}</div></td>
    <td dir="auto">${esc(d.diagnosis_as_written)}<div class="small muted">${esc([d.stage, d.risk_group, d.karyotype, d.fish_molecular].filter(Boolean).join(' · '))}</div>
    ${d.ipt_positive ? `<div class="small">IPT + ${esc(d.ipt_positive)}${d.ipt_negative ? ' / − ' + esc(d.ipt_negative) : ''}</div>` : ''}
    ${d.histology ? `<div class="small">${esc(d.histology)}${d.ihc_positive ? '; IHC + ' + esc(d.ihc_positive) : ''}</div>` : ''}</td></tr>`).join('');

  const lines = (pv.rows.lines || []).map(l => `<tr><td>Line ${esc(l.line_no)}<div class="small muted">${esc(l.phase)}</div></td>
    <td><b>${esc(l.regimen)}</b> <span class="small muted" dir="auto">(${esc(l.regimen_as_written)})</span>
    <div class="small">${esc(l.start_date || '?')} → ${esc(l.last_dose_date || '')} · ${esc(l.cycles_given || '?')} cycle(s)${l.cns_directed === 'yes' ? ' · CNS-directed' : ''}${l.radiotherapy ? ' · RT' : ''}</div>
    <div class="small">Best response: <b>${esc(l.best_response || 'not recorded')}</b> ${esc(l.best_response_date || '')}</div>
    ${l.notes ? `<div class="small muted" dir="auto">${esc(l.notes)}</div>` : ''}</td></tr>`).join('');

  const items = [];
  [['treatments', 't', 'Treatment'], ['responses', 'r', 'Response'], ['events', 'e', 'Event']].forEach(([kind, cls, label]) => {
    (pv.rows[kind] || []).forEach((r, i) => items.push({ kind, cls, label, i, r }));
  });
  items.sort((a, b) => String(a.r.date || '9') < String(b.r.date || '9') ? -1 : 1);
  const tl = items.map(({ kind, cls, label, i, r }) => {
    const off = (ex[kind] || []).includes(r._key);
    const text = kind === 'treatments' ? `<b>${esc(r.regimen || r.regimen_as_written)}</b>${r.cycle_no ? ' C' + esc(r.cycle_no) : ''} <span class="small muted" dir="auto">${esc(r.regimen_as_written)}</span>`
      : kind === 'responses' ? `${esc(r.method)}: <span dir="auto">${esc(r.result_as_written)}</span> → <b>${esc(r.response)}</b>`
      : `${esc(r.event)}: <span dir="auto">${esc(r.details)}</span>`;
    const lowDate = r.date_certainty && r.date_certainty !== 'exact';
    return `<tr class="${off ? 'off' : ''} ${r.confidence === 'low' ? 'conf-low' : ''}"><td><input type="checkbox" data-x="${kind}" data-k="${esc(r._key)}" ${off ? '' : 'checked'} ${decided ? 'disabled' : ''}></td>
      <td>${esc(r.date || '?')}<div class="small ${lowDate ? '' : 'muted'}" style="${lowDate ? 'color:var(--bad)' : ''}">${esc(r.date_as_written)}${lowDate ? ' · ' + esc(r.date_certainty) : ''}</div></td>
      <td><span class="kind ${cls}">${label}</span> ${text}<div class="small muted">p${esc(r.page)}${r.line_id ? ' · ' + esc(r.line_id.replace(/^MH-NEW-/, '')) : ''}</div></td></tr>`;
  }).join('');

  const skipped = Object.keys(pv.skipped || {}).filter(k => pv.skipped[k]).map(k => pv.skipped[k] + ' ' + k).join(', ');
  v.innerHTML = `<div class="mh">
    <section class="card">
      <div class="big" dir="auto">${esc(org.patient.name)}</div>
      <div class="muted">Malignant hematology · ${(org.diagnoses || []).map(d => esc(d.diagnosis_as_written)).join(' → ')} · ${P.mode === 'test' ? 'TEST MODE (writes to the test tabs)' : 'live registry'}</div>
      ${c.result ? `<p class="flag" style="border-color:var(--ok);background:#e9f7ef">Saved as <b>${esc(c.result.mhId)}</b>: ${esc(Object.keys(c.result.written).map(k => k === 'patient' ? 'patient ' + c.result.written[k] : c.result.written[k] + ' ' + k).join(', '))}</p>` : ''}
    </section>
    <section class="card"><h2>Is this patient already in the registry?</h2>
      <p class="small">${esc(m.why)}${skipped ? '. Already in the registry and left out: ' + esc(skipped) : ''}</p>
      <label class="row"><input type="radio" name="dec" value="new" ${choice === 'new' ? 'checked' : ''} ${decided ? 'disabled' : ''}> Add as a new patient</label>
      ${m.mh_id ? `<label class="row"><input type="radio" name="dec" value="update:${esc(m.mh_id)}" ${choice === 'update:' + m.mh_id ? 'checked' : ''} ${decided ? 'disabled' : ''}> Add to ${esc(m.mh_id)}</label>` : ''}
    </section>
    ${org.flags.length ? `<section class="card"><h2>Please check</h2>${org.flags.map(f => `<div class="flag" dir="auto">${esc(f)}</div>`).join('')}
      ${/^fallback/.test(P.how) ? '<p class="small muted">Lines were grouped automatically because the organising step could not run.</p>' : ''}</section>` : ''}
    <section class="card"><h2>Patient</h2><table>${pRows}</table></section>
    <section class="card"><h2>Diagnosis</h2><table>${dx || '<tr><td class="muted">none read</td></tr>'}</table></section>
    <section class="card"><h2>Treatment lines</h2><table>${lines || '<tr><td class="muted">none read</td></tr>'}</table></section>
    <section class="card"><h2>Every dated entry (${items.length})</h2>
      <p class="small muted">Untick an entry to leave it out. Red dates had no year on the chart or are uncertain.
      <a href="${esc(P.transcriptUrl)}" target="_blank" rel="noopener">Clean typed transcript</a> · <a href="${esc(P.folderUrl)}" target="_blank" rel="noopener">Photos</a></p>
      <table class="tl">${tl}</table>
    </section>
    ${decided ? '' : `<button class="fab" id="approve">Save to registry</button>`}</div>`;

  v.querySelectorAll('input[data-p]').forEach(inp => inp.onchange = async () => {
    const x = await getCase(id); x.mhEdits = x.mhEdits || {}; x.mhEdits[inp.dataset.p] = inp.value; await putCase(x);
  });
  v.querySelectorAll('input[data-x]').forEach(cb => cb.onchange = async () => {
    const kind = cb.dataset.x, x = await getCase(id);
    x.mhExclude = x.mhExclude || {}; const l = x.mhExclude[kind] = x.mhExclude[kind] || [];
    const n = cb.dataset.k, at = l.indexOf(n);
    if (cb.checked && at >= 0) l.splice(at, 1); if (!cb.checked && at < 0) l.push(n);
    await putCase(x); cb.closest('tr').classList.toggle('off', !cb.checked);
  });
  v.querySelectorAll('input[name=dec]').forEach(r => r.onchange = async () => { const x = await getCase(id); x.choice = r.value; await putCase(x); });
  const ap = $('#approve');
  if (ap) ap.onclick = async () => {
    const x = await getCase(id);
    const pick = (v.querySelector('input[name=dec]:checked') || {}).value;
    if (!pick) return toast('Choose new patient or the record to add to.');
    const [decision, mhId] = pick.split(':');
    const acceptChanges = [...v.querySelectorAll('input[data-accept]:checked')].map(i => i.dataset.accept);
    if (!confirm(decision === 'new' ? 'Add this patient to the ' + (P.mode === 'test' ? 'TEST ' : '') + 'malignant hematology registry?' : 'Add the new entries to ' + mhId + '?')) return;
    ap.disabled = true; ap.textContent = 'Saving…';
    try {
      const r = await call('approve', { registry: 'malignant', caseId: id, decision, mhId, patient: x.mhEdits || {}, acceptChanges, exclude: x.mhExclude || {} });
      x.result = r; x.status = 'done'; await putCase(x); toast('Saved as ' + r.mhId); render();
    } catch (e) { ap.disabled = false; ap.textContent = 'Save to registry'; toast(e.message); }
  };
}
