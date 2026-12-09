// Copyright Bradley J Erickson, 2026.
/**
 * DICOM Query/Retrieve popup. Search the DICOM server (Orthanc) by patient name, MRN or
 * accession number, tick the studies wanted and retrieve them into Sigma's volume list.
 */
import { queryOrthanc, retrieveStudies } from '../api.js';
import { formatStudyDate } from '../viewer/GridLayout.js';

const NO_DICOM_SERVER = 'No DICOM Server Available';   // the server answers 502 when Orthanc is unreachable

/**
 * @param {{ onRetrieved: (released: boolean) => Promise<void>, hasVolumes: () => boolean }} opts
 *   onRetrieved is called after studies were added to the list; released is true when the
 *   previously loaded volumes were dropped.
 */
export function openDicomQrModal({ onRetrieved, hasVolumes }) {
  const overlay = document.createElement('div');
  overlay.className = 'qr-overlay';
  const modal = document.createElement('div');
  modal.className = 'qr-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'DICOM query and retrieve');

  const title = document.createElement('h2');
  title.textContent = 'DICOM Query / Retrieve';
  modal.appendChild(title);

  const form = document.createElement('form');
  form.className = 'qr-form';
  const inputs = {};
  for (const [key, label] of [['patientName', 'Patient name'], ['patientId', 'MRN'], ['accession', 'Accession #']]) {
    const l = document.createElement('label');
    l.textContent = label;
    const i = document.createElement('input');
    i.type = 'text';
    i.maxLength = 64;
    i.autocomplete = 'off';
    l.appendChild(i);
    form.appendChild(l);
    inputs[key] = i;
  }
  const searchBtn = document.createElement('button');
  searchBtn.type = 'submit';
  searchBtn.className = 'btn btn-primary';
  searchBtn.textContent = 'Search';
  form.appendChild(searchBtn);
  modal.appendChild(form);

  const status = document.createElement('div');
  status.className = 'qr-status';
  status.setAttribute('role', 'status');
  modal.appendChild(status);

  const tableWrap = document.createElement('div');
  tableWrap.className = 'qr-results';
  modal.appendChild(tableWrap);

  const actions = document.createElement('div');
  actions.className = 'qr-actions';
  const retrieveBtn = document.createElement('button');
  retrieveBtn.className = 'btn btn-primary';
  retrieveBtn.textContent = 'Retrieve selected';
  retrieveBtn.disabled = true;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn btn-secondary';
  closeBtn.textContent = 'Close';
  actions.append(retrieveBtn, closeBtn);
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  inputs.patientName.focus();

  let rows = [];
  const checks = [];

  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });

  // Inline Yes/No in the status line; resolves true for Yes, false for No.
  const askRelease = () => new Promise((resolve) => {
    setStatus('Release the volumes currently loaded in Sigma? Only the newly retrieved volumes will remain. ');
    const yes = document.createElement('button');
    yes.className = 'btn btn-primary';
    yes.textContent = 'Yes, release';
    const no = document.createElement('button');
    no.className = 'btn btn-secondary';
    no.textContent = 'No, keep them';
    const answer = (v) => () => { yes.remove(); no.remove(); resolve(v); };
    yes.addEventListener('click', answer(true));
    no.addEventListener('click', answer(false));
    status.append(yes, ' ', no);
    yes.focus();
  });

  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle('error', isError);
  };
  const reportError = (e) => setStatus(e.status === 502 ? NO_DICOM_SERVER : e.message, e.status !== 502);
  const selected = () => rows.filter((_, i) => checks[i].checked);
  const updateButtons = () => { retrieveBtn.disabled = selected().length === 0; };

  function renderRows() {
    tableWrap.replaceChildren();
    checks.length = 0;
    if (!rows.length) return;
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.setAttribute('aria-label', 'Select all');
    all.addEventListener('change', () => { checks.forEach(c => { c.checked = all.checked; }); updateButtons(); });
    head.insertCell().appendChild(all);
    for (const h of ['Patient', 'MRN', 'Accession', 'Date', 'Description', 'Series']) {
      const th = document.createElement('th');
      th.textContent = h;
      head.appendChild(th);
    }
    const body = table.createTBody();
    rows.forEach((r) => {
      const tr = body.insertRow();
      const c = document.createElement('input');
      c.type = 'checkbox';
      c.setAttribute('aria-label', `Select study ${r.description || r.study_uid}`);
      c.addEventListener('change', updateButtons);
      checks.push(c);
      tr.insertCell().appendChild(c);
      for (const v of [r.patient_name.replace(/\^/g, ' '), r.patient_id, r.accession,
        formatStudyDate(r.study_date), r.description, String(r.series_count)]) {
        tr.insertCell().textContent = v;
      }
    });
    tableWrap.appendChild(table);
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
    if (!q.patientName && !q.patientId && !q.accession) {
      setStatus('Enter a patient name, MRN or accession number.', true);
      return;
    }
    searchBtn.disabled = true;
    setStatus('Searching…');
    rows = [];
    renderRows();
    updateButtons();
    try {
      rows = await queryOrthanc(q);
      renderRows();
      setStatus(rows.length ? `${rows.length} stud${rows.length === 1 ? 'y' : 'ies'} found` : 'No studies found');
    } catch (err) {
      reportError(err);
    } finally {
      searchBtn.disabled = false;
    }
  });

  retrieveBtn.addEventListener('click', async () => {
    const picked = selected();
    retrieveBtn.disabled = searchBtn.disabled = true;
    const release = hasVolumes() && await askRelease();
    setStatus(`Retrieving ${picked.length} stud${picked.length === 1 ? 'y' : 'ies'}…`);
    try {
      const vols = await retrieveStudies(picked.map(r => r.orthanc_id), release);
      await onRetrieved(release);
      setStatus(`${vols.length} series added to the volume list`);
    } catch (err) {
      reportError(err);
    } finally {
      searchBtn.disabled = false;
      updateButtons();
    }
  });

  return { close };
}
