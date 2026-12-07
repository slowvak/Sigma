// Copyright Bradley J Erickson, 2026.
/**
 * Slice-position sync for the viewport grid.
 *
 * A viewport is described by { study, axis, origin, spacing, dim, index }:
 *   study   key of the study it shows (study date for DICOM, the path for NIfTI)
 *   axis    RAS+ axis the slices step along (0=x sagittal, 1=y coronal, 2=z axial)
 *   origin  world position (mm) of slice 0 along that axis
 *   spacing mm between slices; dim slice count; index current slice
 *
 * Studies get one bias (mm) per axis: common position = world position - bias.
 * Viewports of the same study share a bias, so they track by exact position.
 * A study first seen in a sync is assumed matched at that moment (bias captured);
 * after that, or after a shift gesture, the stored bias keeps them aligned.
 */

export function slicePos(d, index) {
  return d.origin + index * d.spacing;
}

export function nearestIndex(d, pos) {
  const i = Math.round((pos - d.origin) / d.spacing);
  return Math.max(0, Math.min(d.dim - 1, i));
}

export class SliceSync {
  constructor() {
    /** @type {Map<string, number>} `${study}|${axis}` -> bias in mm */
    this.bias = new Map();
  }

  _key(d) { return `${d.study}|${d.axis}`; }

  /** Bias of d's study, capturing it from `commonNow` if the study is new. */
  _bias(d, commonNow) {
    const k = this._key(d);
    if (!this.bias.has(k)) this.bias.set(k, slicePos(d, d.index) - commonNow);
    return this.bias.get(k);
  }

  /**
   * `source` moved from oldIndex to source.index; `others` are the other viewports on the
   * same axis. Returns [{ target, index }] for each of them.
   */
  propagate(source, oldIndex, others) {
    const common = slicePos(source, oldIndex) - this._bias({ ...source, index: oldIndex }, slicePos(source, oldIndex));
    const newCommon = slicePos(source, source.index) - this.bias.get(this._key(source));
    return others.map((o) => {
      const b = this._bias(o, common);
      return { target: o, index: nearestIndex(o, newCommon + b) };
    });
  }

  /**
   * `moved` was repositioned by hand (shift gesture) and `others` did not follow:
   * learn its study's bias against the first other study on the same axis.
   */
  learn(moved, others) {
    const ref = others.find((o) => o.study !== moved.study);
    if (!ref) return;
    const common = slicePos(ref, ref.index) - this._bias(ref, slicePos(ref, ref.index));
    this.bias.set(this._key(moved), slicePos(moved, moved.index) - common);
  }

  /**
   * Index in `target` (same axis as `source`) at the slice position of source's current slice.
   * Used to place a crosshair line; unlike propagate() it never captures a new offset, so a
   * study with no learned offset is located by world position.
   */
  locate(source, target) {
    const sb = this.bias.get(this._key(source)) ?? 0;
    const tb = this.bias.get(this._key(target)) ?? 0;
    return nearestIndex(target, slicePos(source, source.index) - sb + tb);
  }
}
