// Copyright Bradley J Erickson, 2026.
import { describe, it, expect } from 'vitest';
import { SliceSync, nearestIndex, slicePos } from '../viewer/gridSync.js';

const vp = (study, index, o = {}) => ({ study, axis: 2, origin: 0, spacing: 2, dim: 50, index, ...o });

describe('slice position', () => {
  it('maps index <-> position and clamps', () => {
    const d = vp('a', 0);
    expect(slicePos(d, 10)).toBe(20);
    expect(nearestIndex(d, 21)).toBe(11);   // 10.5 rounds to 11
    expect(nearestIndex(d, -50)).toBe(0);
    expect(nearestIndex(d, 9999)).toBe(49);
  });
});

describe('SliceSync.propagate', () => {
  it('same study tracks by exact world position, across different spacings', () => {
    const s = new SliceSync();
    const src = vp('a', 11);
    const other = vp('a', 5, { spacing: 4 });          // 4 mm slices
    const [r] = s.propagate(src, 10, [other]);
    expect(r.index).toBe(Math.round(22 / 4));            // position 22 mm
  });

  it('a new study is assumed matched at first sync, then offset is remembered', () => {
    const s = new SliceSync();
    const src = vp('2024', 20);
    const prior = vp('2023', 12);                         // unmatched indexes, assumed matched now
    // src 19 -> 20 (+1 slice): prior follows by +1 from where it is
    expect(s.propagate(src, 19, [prior])[0].index).toBe(13);
    // later moves keep the same offset
    expect(s.propagate({ ...src, index: 30 }, 20, [{ ...prior, index: 13 }])[0].index).toBe(23);
  });

  it('clamps at the ends of the other series', () => {
    const s = new SliceSync();
    const r = s.propagate(vp('a', 49), 40, [vp('b', 3, { dim: 8 })]);
    expect(r[0].index).toBe(7);
  });
});

describe('SliceSync.learn (shift gesture)', () => {
  it('stores the offset so later moves apply it', () => {
    const s = new SliceSync();
    const ref = vp('2023', 10);
    const moved = vp('2024', 25);                         // user slid it until it matched ref
    s.learn(moved, [ref]);
    // now scrolling 2024 to 30 should put 2023 at 15
    expect(s.propagate({ ...moved, index: 30 }, 25, [ref])[0].index).toBe(15);
  });

  it('keeps three studies consistent when one is re-aligned', () => {
    const s = new SliceSync();
    const a = vp('a', 10), b = vp('b', 10), c = vp('c', 10);
    s.propagate({ ...a, index: 11 }, 10, [b, c]);         // a/b/c assumed matched
    s.learn({ ...c, index: 14 }, [a, b]);                 // c shifted +4 slices relative to a,b
    const r = s.propagate({ ...a, index: 20 }, 10, [b, c]);
    expect(r.map((x) => x.index)).toEqual([20, 24]);
  });

  it('does nothing when every other viewport is the same study', () => {
    const s = new SliceSync();
    s.learn(vp('a', 3), [vp('a', 9)]);
    expect(s.bias.size).toBe(0);
  });
});

import { formatStudyDate } from '../viewer/GridLayout.js';

describe('SliceSync.locate (crosshair position)', () => {
  it('uses world position within a study and ignores differing slice spacing', () => {
    const s = new SliceSync();
    const axial = vp('a', 10, { axis: 0, spacing: 3 });          // the slice that moved: x = 30 mm
    const other = vp('a', 0, { axis: 0, spacing: 1.5 });         // another series, 1.5 mm in x
    expect(s.locate(axial, other)).toBe(20);
  });
  it('applies a learned study offset but never captures a new one', () => {
    const s = new SliceSync();
    const a = vp('a', 10), b = vp('b', 10);
    expect(s.locate(a, b)).toBe(10);
    expect(s.bias.size).toBe(0);
    s.learn({ ...b, index: 14 }, [a]);                           // b is 4 slices ahead of a
    expect(s.locate(a, b)).toBe(14);
  });
});

describe('GridLayout helpers', () => {
  it('formats DICOM dates', () => {
    expect(formatStudyDate('20170718')).toBe('2017-07-18');
    expect(formatStudyDate('')).toBe('');
  });
});
