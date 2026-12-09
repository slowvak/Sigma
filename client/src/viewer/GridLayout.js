// Copyright Bradley J Erickson, 2026.
/**
 * GridLayout — rows x cols viewports, each with its own series, slice and window/level.
 *
 * Every viewport owns a ViewerState + ViewerPanel on the plane the series was acquired in
 * (from its geometry, never a reformat). Scrolling one viewport moves every viewport on the same
 * plane to the closest slice position (see gridSync.js). Holding Shift while scrolling or
 * dragging moves only that viewport; on release its offset to the other studies is learned.
 * The bottom label shows "study date / series description" (DICOM) or the path (NIfTI);
 * clicking it opens a list of the alternatives. Series come from the server (Orthanc).
 */
import { ViewerPanel } from './ViewerPanel.js';
import { ViewerState } from './ViewerState.js';
import { SliceSync } from './gridSync.js';
import { computeWLDrag } from './windowLevel.js';
import {
  fetchVolumeMetadata, fetchVolumeData, fetchVolumes,
  fetchOrthancStudies, fetchOrthancSeries, loadOrthancSeries,
} from '../api.js';
import { showChoicePopup } from '../ui/choicePopup.js';

export const GRID_LAYOUTS = ['1x1', '1x2', '2x2', '2x3', '3x3', '3x4', '4x4'];  // rows x cols

const PLANES = ['sagittal', 'coronal', 'axial'];  // indexed by RAS+ axis
const NO_DICOM_SERVER = 'No DICOM Server Available';
const PX_PER_SLICE = 6;                            // shift+drag sensitivity

export function formatStudyDate(d) {
  return /^\d{8}$/.test(d || '') ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : (d || '');
}

const isDicom = (m) => m.format !== 'nifti';

class Viewport {
  constructor(grid, index) {
    this.grid = grid;
    this.index = index;
    this.cell = document.createElement('div');
    this.cell.className = 'grid-cell';
    this.host = document.createElement('div');
    this.host.className = 'grid-cell-host';
    this.labelBar = document.createElement('div');
    this.labelBar.className = 'grid-cell-label';
    this.cell.append(this.host, this.labelBar);
    this.panel = null;
    this.state = null;
    this.meta = null;
    this.orthancStudyId = null;
    this.axis = 2;
    this.lastIdx = null;
    this._unsub = null;
    this.renderLabel();
  }

  get studyKey() {
    const m = this.meta;
    return isDicom(m) ? (m.study_date || m.study_instance_uid) : `nifti:${m.path}`;
  }

  /** Remove the series (and any message), leaving a blank viewport. */
  clear() {
    if (this._unsub) { this._unsub(); this._unsub = null; }
    if (this.panel) { this.panel.destroy(); this.panel = null; }
    this.host.replaceChildren();
    this.state = null;
    this.meta = null;
    this.orthancStudyId = null;
    this.lastIdx = null;
    this.renderLabel();
  }

  message(text, isError = false) {
    this.host.replaceChildren();
    const m = document.createElement('div');
    m.className = 'grid-cell-message' + (isError ? ' error' : '');
    m.textContent = text;
    this.host.appendChild(m);
  }

  show(meta, volume, state) {
    this.clear();
    this.meta = meta;
    this.state = state;
    // Show the plane the series was acquired in, never a reformat.
    if (![0, 1, 2].includes(meta.slice_axis)) throw new Error(`Volume ${meta.id} has no acquisition plane`);
    this.axis = meta.slice_axis;
    this.host.replaceChildren();
    this.panel = new ViewerPanel({ container: this.host, axis: PLANES[this.axis], state });
    this.panel.toggleBtn.style.display = 'none';
    // Orientation + slice readout live at the right end of the bottom bar (see renderLabel).
    this.panel.container.querySelector('.panel-label-bar').style.display = 'none';
    this.panel.showOblique = false;
    state.volume = volume;
    this.panel.setVolume(volume, meta.dimensions, meta.voxel_spacing);
    this.lastIdx = state.cursor[this.axis];
    this._unsub = state.subscribe(() => {
      this.panel.render();           // ViewerPanel does not subscribe itself (FourPanelLayout drives it)
      this.panel._updateCursor();
      this.grid._onViewportChange(this);
    });
    this.renderLabel();
  }

  renderLabel() {
    this.labelBar.replaceChildren();
    const part = (text, onClick) => {
      const s = document.createElement('span');
      s.className = 'grid-cell-label-part';
      s.textContent = text;
      s.addEventListener('click', onClick);
      return s;
    };
    const m = this.meta;
    if (!m) {
      this.labelBar.append(
        part('NO STUDY', () => this.grid.pickStudy(this)),
        document.createTextNode(' / '),
        part('NO SERIES', () => this.grid.pickSeries(this)),
      );
    } else if (isDicom(m)) {
      this.labelBar.append(
        part(formatStudyDate(m.study_date) || 'NO STUDY', () => this.grid.pickStudy(this)),
        document.createTextNode(' / '),
        part(m.series_description || m.name || 'NO SERIES', () => this.grid.pickSeries(this)),
      );
    } else {
      this.labelBar.append(part(m.relative_path || m.path, () => this.grid.pickNifti(this)));
    }
    if (this.panel) {
      // Move (not copy) the panel's own spans so the live slice readout keeps updating.
      const info = document.createElement('span');
      info.className = 'grid-cell-info';
      const bar = this.panel.container.querySelector('.panel-label-bar');
      info.append(bar.querySelector('.panel-name'), this.panel.sliceReadout);
      this.labelBar.append(info);
    }
  }
}

export class GridLayout {
  /**
   * @param {Object} o
   * @param {HTMLElement} o.container
   * @param {number} o.rows
   * @param {number} o.cols
   * @param {{state: ViewerState, meta: Object, volume: Float32Array}} o.primary  the open volume
   * @param {Array<{meta: Object, orthancStudyId: string|null}>} [o.preset]  series to keep (viewport order)
   * @param {Map<string, Promise<Float32Array>>} [o.cache]  volume cache shared across rebuilds
   */
  constructor({ container, rows, cols, primary, preset = null, cache = null }) {
    this.container = container;
    this.rows = rows;
    this.cols = cols;
    this.primary = primary;
    this.preset = preset;
    this.cache = cache ?? new Map();
    this.cache.set(primary.meta.id, Promise.resolve(primary.volume));
    this.sync = new SliceSync();
    this.studies = null;                    // Orthanc studies of the patient (newest first)
    this.patientId = isDicom(primary.meta) ? (primary.meta.patient_id || null) : null;
    this._propagating = false;
    this._shiftVp = null;
    this._primaryUsed = false;
    this._active = 0;
    this._activeListeners = [];
    this._destroyed = false;

    this.grid = document.createElement('div');
    this.grid.className = 'viewer-grid grid-mode';
    this.grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    this.grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    this.banner = document.createElement('div');
    this.banner.className = 'grid-banner';
    this.banner.style.display = 'none';
    this.viewports = [];
    for (let i = 0; i < rows * cols; i++) {
      const vp = new Viewport(this, i);
      vp.cell.addEventListener('mousedown', () => this._setActive(i));
      this._wireGestures(vp);
      this.viewports.push(vp);
      this.grid.appendChild(vp.cell);
    }
    this.container.append(this.grid, this.banner);
    this._markActive();

    this._onKeyUp = (e) => { if (e.key === 'Shift') this._endGesture(); };
    this._onBlur = () => this._endGesture();
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
  }

  // ── main.js compatibility (the open volume lives in the primary viewport) ──────────────
  get state() { return (this.viewports[this._active].state) ?? this.primary.state; }
  get panels() {
    const p = (this._primaryVp() ?? this.viewports.find(v => v.panel)).panel;
    return { axial: p, coronal: p, sagittal: p, oblique: p };
  }
  setVolume(volume, dims, spacing) {
    const vp = this._primaryVp();
    if (vp) vp.panel.setVolume(volume, dims, spacing);
  }
  _primaryVp() { return this.viewports.find(v => v.state === this.primary.state) ?? null; }

  /** Series currently shown, in viewport order (for rebuilding at another size). */
  snapshot() {
    return this.viewports.map(v => (v.meta ? { meta: v.meta, orthancStudyId: v.orthancStudyId } : null));
  }

  _setActive(i) {
    this._active = i;
    this._markActive();
    for (const fn of this._activeListeners) fn(this.state);
  }

  /** Call fn(state) whenever another viewport becomes the active one. */
  onActiveChange(fn) { this._activeListeners.push(fn); }

  _markActive() {
    this.viewports.forEach((v, i) => v.cell.classList.toggle('active', i === this._active));
  }

  /** The server answers 502 when Orthanc cannot be reached. */
  _noDicomServer(err) { return err.status === 502; }

  _showError(err, vp = null) {
    if (this._noDicomServer(err)) {
      console.warn('[GridLayout] no DICOM server:', err.message);
      if (vp?.meta) showChoicePopup(NO_DICOM_SERVER, []);          // keep the image on screen
      else for (const v of this.viewports) if (!v.meta) v.message(NO_DICOM_SERVER);
      return;
    }
    console.error('[GridLayout]', err);
    this.banner.textContent = err.message || String(err);
    this.banner.style.display = '';
  }

  // ── loading ────────────────────────────────────────────────────────────────────────────
  _volume(meta) {
    if (!this.cache.has(meta.id)) {
      this.cache.set(meta.id, fetchVolumeData(meta.id).then(b => new Float32Array(b)));
    }
    return this.cache.get(meta.id);
  }

  async _mount(vp, meta, orthancStudyId = null) {
    const volume = await this._volume(meta);
    if (this._destroyed) return;
    let state;
    if (meta.id === this.primary.meta.id && !this._primaryUsed) {
      state = this.primary.state;
      this._primaryUsed = true;
    } else {
      state = new ViewerState({
        dims: meta.dimensions, spacing: meta.voxel_spacing, modality: meta.modality || 'unknown',
        windowCenter: meta.window_center ?? 128, windowWidth: meta.window_width ?? 256,
        dataMin: meta.data_min ?? null, dataMax: meta.data_max ?? null,
      });
    }
    vp.show(meta, volume, state);
    vp.orthancStudyId = orthancStudyId;
    // Crosshairs follow the active image (the open volume until you click another), so a series
    // that finishes loading later does not move them.
    const ref = this.viewports[this._active];
    this._updateCrosshairs(ref.state ? ref : vp);
  }

  /** Load a series into a viewport; a failure leaves the message in that viewport and throws. */
  async _load(vp, getMeta, orthancStudyId = null) {
    if (vp.state === this.primary.state) this._primaryUsed = false;
    vp.clear();
    vp.message('Loading…');
    try {
      await this._mount(vp, await getMeta(), orthancStudyId);
    } catch (e) {
      vp.clear();
      vp.message(this._noDicomServer(e) ? NO_DICOM_SERVER : e.message, !this._noDicomServer(e));
      throw e;
    }
  }

  /** Fill the viewports: the kept series first, then the patient's other series from Orthanc. */
  async start() {
    const keep = (this.preset ?? []).slice(0, this.viewports.length);
    if (!keep.length) keep.push({ meta: this.primary.meta, orthancStudyId: null });
    for (let i = 0; i < keep.length; i++) {
      if (keep[i]) await this._mount(this.viewports[i], keep[i].meta, keep[i].orthancStudyId);
    }
    if (!this.patientId) return;     // NIfTI (or anonymised) primary: nothing to look up
    const empty = () => this.viewports.find(v => !v.meta);
    if (!empty()) return;
    try {
      this.studies = await fetchOrthancStudies(this.patientId);
      const own = this.primary.meta.study_instance_uid;
      const cur = this.studies.find(s => s.study_uid === own);
      if (cur && this.viewports[0].meta?.id === this.primary.meta.id) this.viewports[0].orthancStudyId = cur.orthanc_id;
      const shown = new Set(this.viewports.filter(v => v.meta).map(v => v.meta.series_instance_uid));
      const order = cur ? [cur, ...this.studies.filter(s => s !== cur)] : this.studies;
      for (const study of order) {
        for (const s of await fetchOrthancSeries(study.orthanc_id)) {
          const vp = empty();
          if (!vp) return;
          if (shown.has(s.series_uid)) continue;
          shown.add(s.series_uid);
          try {
            await this._load(vp, () => loadOrthancSeries(s.orthanc_id), study.orthanc_id);
            // Same rule as the server's catalog scan: a dimension under 5 is a scout/localizer.
            if (Math.min(...vp.meta.dimensions) < 5) throw new Error('too few slices to be a volume');
          } catch (e) {
            console.warn(`[GridLayout] skipping series ${s.description || s.series_uid}: ${e.message}`);
            vp.clear();   // e.g. a localizer too small to be a volume; try the next series
          }
        }
      }
    } catch (e) {
      this._showError(e);
    }
  }

  // ── label popups ───────────────────────────────────────────────────────────────────────
  async _studies() {
    if (!this.studies) this.studies = await fetchOrthancStudies(this.patientId);
    return this.studies;
  }

  async pickStudy(vp) {
    if (!this.patientId) return this.pickNifti(vp);
    try {
      const studies = await this._studies();
      const study = await showChoicePopup('Studies', studies.map(s => ({
        label: `${formatStudyDate(s.study_date)}  ${s.description}`.trim(), value: s,
        current: s.orthanc_id === vp.orthancStudyId,
      })));
      if (!study) return;
      const series = await fetchOrthancSeries(study.orthanc_id);
      const want = (vp.meta?.series_description || '').toLowerCase();
      const pick = series.find(s => want && s.description.toLowerCase() === want) ?? series[0];
      if (!pick) throw new Error('That study has no series');
      await this._load(vp, () => loadOrthancSeries(pick.orthanc_id), study.orthanc_id);
    } catch (e) { this._showError(e, vp); }
  }

  async pickSeries(vp) {
    if (!this.patientId) return this.pickNifti(vp);
    if (!vp.orthancStudyId) return this.pickStudy(vp);
    try {
      const series = await fetchOrthancSeries(vp.orthancStudyId);
      const pick = await showChoicePopup('Series', series.map(s => ({
        label: `${s.number}  ${s.description || '(no description)'}  [${s.modality}, ${s.instances}]`, value: s,
        current: s.series_uid === vp.meta?.series_instance_uid,
      })));
      if (pick) await this._load(vp, () => loadOrthancSeries(pick.orthanc_id), vp.orthancStudyId);
    } catch (e) { this._showError(e, vp); }
  }

  async pickNifti(vp) {
    try {
      const vols = (await fetchVolumes()).filter(v => v.format === 'nifti');
      const pick = await showChoicePopup('NIfTI volumes', vols.map(v => ({
        label: v.relative_path || v.name, value: v, current: v.id === vp.meta?.id,
      })));
      if (pick) await this._load(vp, () => fetchVolumeMetadata(pick.id));
    } catch (e) { this._showError(e); }
  }

  // ── slice sync ─────────────────────────────────────────────────────────────────────────
  _desc(vp, a = vp.axis) {
    const index = vp.state.cursor[a];
    const { origin, voxel_spacing, dimensions } = vp.meta;
    if (!origin) throw new Error(`Volume ${vp.meta.id} has no origin; cannot place its slices`);
    return { study: vp.studyKey, axis: a, origin: origin[a], spacing: voxel_spacing[a], dim: dimensions[a], index };
  }

  _samePlane(vp) {
    return this.viewports.filter(v => v !== vp && v.state && v.axis === vp.axis);
  }

  _onViewportChange(vp) {
    const idx = vp.state.cursor[vp.axis];
    if (idx === vp.lastIdx) return;            // in-plane click, W/L, etc.
    const old = vp.lastIdx;
    vp.lastIdx = idx;
    if (this._propagating) return;            // followers snap to their own slices; only the scrolled image places crosshairs
    this._updateCrosshairs(vp);               // also while shift-dragging
    if (this._shiftVp === vp) return;
    const others = this._samePlane(vp);
    if (!others.length) return;
    this._propagating = true;
    try {
      const results = this.sync.propagate(this._desc(vp), old, others.map(o => this._desc(o)));
      results.forEach((r, i) => {
        const o = others[i];
        const c = [...o.state.cursor];
        c[o.axis] = r.index;
        o.lastIdx = r.index;
        o.state.setCursor(c[0], c[1], c[2]);
      });
    } finally {
      this._propagating = false;
    }
  }

  /**
   * vp's slice moved: put the crosshair line of every perpendicular viewport (different slice
   * axis) at that slice. The crosshair is the other viewport's cursor on vp's axis, so this
   * sets that cursor component; their own slice (and therefore sync) is untouched.
   */
  _updateCrosshairs(vp) {
    const a = vp.axis;
    const src = this._desc(vp);
    for (const o of this.viewports) {
      if (o === vp || !o.state || o.axis === a) continue;
      const idx = this.sync.locate(src, this._desc(o, a));
      if (idx === o.state.cursor[a]) continue;
      const c = [...o.state.cursor];
      c[a] = idx;
      o.state.setCursor(c[0], c[1], c[2]);
    }
  }

  _step(vp, delta) {
    const c = [...vp.state.cursor];
    c[vp.axis] += delta;
    vp.state.setCursor(c[0], c[1], c[2]);       // clamps; _onViewportChange skips sync (shift)
  }

  _endGesture() {
    const vp = this._shiftVp;
    if (!vp) return;
    this._shiftVp = null;
    if (!vp.state) return;
    const others = this._samePlane(vp);
    this.sync.learn(this._desc(vp), others.map(o => this._desc(o)));
  }

  _wireGestures(vp) {
    // Capture phase so Shift gestures never reach ViewerPanel's own wheel/crosshair handlers.
    vp.cell.addEventListener('wheel', (e) => {
      if (!e.shiftKey || !vp.state) return;
      e.preventDefault(); e.stopPropagation();
      this._shiftVp = vp;
      // With Shift held the browser may report the wheel as deltaX.
      const d = e.deltaY || e.deltaX;
      if (d) this._step(vp, d > 0 ? -1 : 1);
    }, { capture: true, passive: false });

    // Shift+right-drag: window/level of this viewport only (its own ViewerState).
    vp.cell.addEventListener('mousedown', (e) => {
      if (!e.shiftKey || e.button !== 2 || !vp.state) return;
      e.preventDefault(); e.stopPropagation();
      this._setActive(vp.index);
      let last = [e.clientX, e.clientY];
      const move = (m) => {
        const { center, width } = computeWLDrag(m.clientX - last[0], m.clientY - last[1],
          vp.state.windowCenter, vp.state.windowWidth);
        vp.state.setWindowLevel(center, width);
        last = [m.clientX, m.clientY];
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }, { capture: true });

    vp.cell.addEventListener('mousedown', (e) => {
      if (!e.shiftKey || e.button !== 0 || !vp.state) return;
      e.preventDefault(); e.stopPropagation();
      this._shiftVp = vp;
      let lastY = e.clientY;
      const move = (m) => {
        const n = Math.trunc((m.clientY - lastY) / PX_PER_SLICE);
        if (n) { lastY += n * PX_PER_SLICE; this._step(vp, n); }
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        this._endGesture();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }, { capture: true });
  }

  destroy() {
    this._destroyed = true;
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    for (const vp of this.viewports) vp.clear();
    this.grid.remove();
    this.banner.remove();
  }
}
