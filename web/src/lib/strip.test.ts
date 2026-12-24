// web/src/lib/strip.test.ts
import { describe, expect, it } from 'vitest';
import {
  STRIP_ZOOMS, normalizeZoom, parseZoomParam, zoomParam, zoomKey, zoomLabel, tickStep, stripTicks, TICK_CHAR_PX, clipRuns, clipStartFromId, eventsAt, eventStep, inRuns, localDaysBetween, mergeRuns, nextChange, previewRuns, sourceAt, stillRuns, stripSpans, windowAround,
  type Coverage,
} from './strip';
import type { EventClip } from './recordings';
import type { PreviewMinute } from './timeline';

// TZ=America/Chicago (vitest config). 2026-09-27 is CDT (-05:00).
const at = (hhmmss: string, day = '2026-09-27') => Date.parse(`${day}T${hhmmss}-05:00`);
const clip = (id: string, s: string, e: string): EventClip => ({
  id, start: new Date(at(s)).toISOString(), end: new Date(at(e)).toISOString(), durationSec: (at(e) - at(s)) / 1000, triggers: ['motion'], sizeSub: 1, sizeMain: 1,
});
const NOW = at('20:00:00');

// The side list's highlight (Klaus, 2026-11-04): the same runs the strip draws.
describe('eventsAt', () => {
  const runs = clipRuns([
    clip('c', '09:02:00', '09:02:10'),
    clip('a', '09:00:00', '09:00:20'),
    clip('b', '09:00:10', '09:00:30'),
  ]);
  it('names the event around a position, its start included and its end not', () => {
    expect(eventsAt(runs, at('09:00:05'))).toEqual(['a']);
    expect(eventsAt(runs, at('09:02:00'))).toEqual(['c']);
    expect(eventsAt(runs, at('09:02:10') - 1)).toEqual(['c']);
    expect(eventsAt(runs, at('09:02:10'))).toEqual([]);
  });
  it('names nothing before, after and between events', () => {
    expect(eventsAt(runs, at('08:59:59'))).toEqual([]);
    expect(eventsAt(runs, at('09:01:00'))).toEqual([]);
    expect(eventsAt(runs, at('09:03:00'))).toEqual([]);
    expect(eventsAt([], at('09:00:05'))).toEqual([]);
  });
  it('names every event of an overlap', () => {
    expect(eventsAt(runs, at('09:00:15'))).toEqual(['a', 'b']);
    expect(eventsAt(runs, at('09:00:20'))).toEqual(['b']); // a just ended
  });
  it('skips an event without a span, as the strip does when it draws them', () => {
    const open = clipRuns([
      clip('zero', '09:00:00', '09:00:00'),
      { ...clip('noEnd', '09:00:00', '09:00:10'), end: '' },
      clip('real', '09:00:00', '09:00:10'),
    ]);
    expect(eventsAt(open, at('09:00:00'))).toEqual(['real']);
    expect(eventsAt(open, at('09:00:05'))).toEqual(['real']);
  });
});

describe('runs', () => {
  it('merges touching and nearby runs', () => {
    expect(mergeRuns([{ start: 5, end: 8 }, { start: 0, end: 5 }, { start: 20, end: 30 }])).toEqual([{ start: 0, end: 8 }, { start: 20, end: 30 }]);
    expect(mergeRuns([{ start: 0, end: 5 }, { start: 7, end: 9 }], 3)).toEqual([{ start: 0, end: 9 }]);
  });
  it('finds the run containing t, end exclusive', () => {
    const r = [{ start: 0, end: 10 }];
    expect(inRuns(r, 0)).toEqual(r[0]);
    expect(inRuns(r, 10)).toBeNull();
  });
  it('turns still timestamps into runs, bridging gaps under 3 s', () => {
    expect(stillRuns([0, 1000, 2000, 4000, 9000])).toEqual([{ start: 0, end: 5000 }, { start: 9000, end: 10_000 }]);
  });
  it('turns preview minutes into runs of present tiles', () => {
    const m = (minute: number, present: boolean[]): PreviewMinute => ({ minute, cols: 10, rows: 6, tileW: 160, tileH: 90, intervalS: 1, present, url: '' });
    const p = Array(60).fill(true).map((_, i) => i < 30);
    expect(previewRuns([m(60_000, p), m(120_000, Array(60).fill(true))])).toEqual([{ start: 60_000, end: 90_000 }, { start: 120_000, end: 180_000 }]);
  });
  it('builds clip runs, leaving out failed clips', () => {
    const c = clip('20260927-120000', '12:00:00', '12:00:30');
    expect(clipRuns([c])).toEqual([{ start: at('12:00:00'), end: at('12:00:30'), clip: c }]);
    expect(clipRuns([c], new Set([c.id]))).toEqual([]);
  });
});

describe('sourceAt / nextChange', () => {
  const c = clip('20260927-120000', '12:00:00', '12:00:30');
  const cov: Coverage = {
    clips: clipRuns([c]),
    stills: [{ start: at('11:59:00'), end: at('12:05:00') }],
    previews: [{ start: at('11:00:00'), end: at('12:10:00') }],
  };
  it('prefers the clip, then stills, then previews, then nothing; future after now', () => {
    expect(sourceAt(cov, at('12:00:10'), NOW)).toEqual({ kind: 'clip', clip: c, offsetMs: 10_000 });
    expect(sourceAt(cov, at('12:01:00.500'), NOW)).toEqual({ kind: 'still', ts: at('12:01:00') });
    expect(sourceAt(cov, at('12:07:00'), NOW)).toEqual({ kind: 'preview', ts: at('12:07:00') });
    expect(sourceAt(cov, at('13:00:00'), NOW)).toEqual({ kind: 'none' });
    expect(sourceAt(cov, NOW, NOW)).toEqual({ kind: 'future' });
  });
  it('plays a recorded clip even after now (a camera clock ahead of the browser)', () => {
    expect(sourceAt(cov, at('12:00:10'), at('12:00:05'))).toEqual({ kind: 'clip', clip: c, offsetMs: 10_000 });
    expect(nextChange(cov, at('11:59:30'), at('11:59:00'))).toBe(at('12:00:00'));
    expect(nextChange(cov, at('12:30:00'), at('12:00:05'))).toBeNull();
  });

  it('names the next moment the source may change', () => {
    expect(nextChange(cov, at('11:59:30'), NOW)).toBe(at('12:00:00'));
    expect(nextChange(cov, at('12:00:10'), NOW)).toBe(at('12:00:30'));
    expect(nextChange(cov, at('12:11:00'), NOW)).toBe(NOW);
    expect(nextChange(cov, NOW, NOW)).toBeNull();
  });
});

describe('window and spans', () => {
  it('has a 30-minute window', () => {
    expect(windowAround(10 * 3_600_000, 0.5)).toEqual({ start: 9.75 * 3_600_000, end: 10.25 * 3_600_000 });
    expect(STRIP_ZOOMS).toEqual([24, 6, 3, 1, 0.5, 1 / 6, 1 / 60]);
  });

  // Klaus, 2026-10-04: 12 h went; a saved 12 h reads as 6 h, anything else unknown as 24 h.
  it('maps a saved zoom to one it offers, and names each', () => {
    expect(normalizeZoom(12)).toBe(6);
    expect(normalizeZoom(1 / 6)).toBe(1 / 6);
    expect(normalizeZoom(0.1666666667)).toBe(1 / 6);
    expect(normalizeZoom(5)).toBe(24);
    expect(normalizeZoom(undefined)).toBe(24);
    expect(STRIP_ZOOMS.map(zoomKey)).toEqual(['24', '6', '3', '1', '30m', '10m', '1m']);
    expect(STRIP_ZOOMS.map(zoomLabel)).toEqual(['24 h', '6 h', '3 h', '1 h', '30 min', '10 min', '1 min']);
    expect(windowAround(10 * 3_600_000, 1 / 60)).toEqual({ start: 10 * 3_600_000 - 30_000, end: 10 * 3_600_000 + 30_000 });
  });

  it('centres the window on t', () => {
    expect(windowAround(10 * 3_600_000, 1)).toEqual({ start: 9.5 * 3_600_000, end: 10.5 * 3_600_000 });
    expect(windowAround(10 * 3_600_000, 24)).toEqual({ start: -2 * 3_600_000, end: 22 * 3_600_000 });
  });
  it('colours the window: pictures (stills or previews), nothing, and outside (future)', () => {
    const cov: Coverage = { clips: [], stills: [{ start: 0, end: 25 }], previews: [{ start: 0, end: 50 }] };
    expect(stripSpans(cov, { start: 0, end: 100 }, 75)).toEqual([
      { kind: 'pictures', left: 0, width: 50 },
      { kind: 'none', left: 50, width: 25 },
      { kind: 'outside', left: 75, width: 25 },
    ]);
  });

  it('marks before the oldest content as outside too (Klaus, 2026-09-28)', () => {
    const cov: Coverage = { clips: [], stills: [], previews: [{ start: 30, end: 50 }] };
    expect(stripSpans(cov, { start: 0, end: 100 }, 80, 20)).toEqual([
      { kind: 'outside', left: 0, width: 20 },
      { kind: 'none', left: 20, width: 10 },
      { kind: 'pictures', left: 30, width: 20 },
      { kind: 'none', left: 50, width: 30 },
      { kind: 'outside', left: 80, width: 20 },
    ]);
  });
});

describe('ids and days', () => {
  it('reads a clip id as local time', () => {
    expect(clipStartFromId('20260927-120505')).toBe(at('12:05:05'));
    expect(clipStartFromId('20260927-120505-120530')).toBe(at('12:05:05')); // the form before 2026-12
    expect(clipStartFromId('nonsense')).toBeNull();
  });
  it('lists the local days a span touches, DST-safe', () => {
    expect(localDaysBetween(at('23:00:00', '2026-09-26'), at('01:00:00', '2026-09-28'))).toEqual(['2026-09-26', '2026-09-27', '2026-09-28']);
    // 2026-11-01 is 25 hours long in Chicago
    const fallStart = new Date(2026, 10, 1).getTime();
    expect(localDaysBetween(fallStart, fallStart + 24.5 * 3_600_000)).toEqual(['2026-11-01']);
  });
});

// cam2 (cam-sim) drops preview tiles all the time: ~10 800 separate runs over
// three days froze the page (stripSpans is recomputed every second while live).
describe('previews with many missing tiles (production freeze, 2026-09-28)', () => {
  const T0 = Date.parse('2026-09-28T00:00:00-05:00');
  // 72 h of minutes, every 7th tile missing.
  const gappy: PreviewMinute[] = Array.from({ length: 72 * 60 }, (_, k) => ({
    minute: T0 - 48 * 3_600_000 + k * 60_000, url: '', cols: 10, rows: 6, tileW: 160, tileH: 90, intervalS: 1,
    present: Array.from({ length: 60 }, (_, i) => (k * 60 + i) % 7 !== 3),
  }));

  it('reads a single missing tile as part of the run, as with stills', () => {
    expect(previewRuns(gappy).length).toBe(1);
  });

  it('keeps a real hole (over 2 s) in the previews', () => {
    const m: PreviewMinute = { ...gappy[0], present: Array.from({ length: 60 }, (_, i) => i < 10 || i >= 20) };
    expect(previewRuns([m])).toEqual([{ start: m.minute, end: m.minute + 10_000 }, { start: m.minute + 20_000, end: m.minute + 60_000 }]);
  });

  // Counted work, not the clock (#338: a 200 ms budget failed under load):
  // every point looks its run up by binary search, so the runs are read
  // about n·log n times; a scan per point would read them ~n² times.
  it('draws a day of 20 000 separate runs quickly (n log n reads of the runs)', () => {
    const n = 20_000;
    const runs = Array.from({ length: n }, (_, i) => ({ start: T0 + i * 4000, end: T0 + i * 4000 + 1000 }));
    let reads = 0;
    const limit = 50 * n;
    const counted = new Proxy(runs, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key) && ++reads > limit) throw new Error(`more than ${limit} reads of ${n} runs`);
        return Reflect.get(target, key, receiver);
      },
    });
    const cov = { clips: [], stills: [], previews: counted };
    const spans = stripSpans(cov, { start: T0, end: T0 + 86_400_000 }, T0 + 86_400_000, null);
    expect(reads).toBeGreaterThan(n); // the counter sees the reads
    expect(spans.length).toBeGreaterThan(30_000);
    expect(sourceAt(cov, T0 + 4000 * 500 + 500, T0 + 86_400_000)).toMatchObject({ kind: 'preview' });
    expect(sourceAt(cov, T0 + 4000 * 500 + 2500, T0 + 86_400_000)).toMatchObject({ kind: 'none' });
  });
});

// Review of #171: the step comes from the bar's width, so labels never
// collide on a phone; edge labels are pulled inside the bar.
describe('ticks', () => {
  const S = 1000;
  const M = 60 * S;
  const H = 60 * M;
  it('keeps each zoom\'s step where the bar is wide, and widens it on a narrow bar', () => {
    const desktop = STRIP_ZOOMS.map((z) => tickStep(z, 640));
    expect(desktop).toEqual([3 * H, H, 30 * M, 15 * M, 5 * M, 2 * M, 15 * S]);
    const phone = STRIP_ZOOMS.map((z) => tickStep(z, 229));
    expect(phone).toEqual([6 * H, 2 * H, H, 15 * M, 10 * M, 2 * M, 30 * S]);
    expect(STRIP_ZOOMS.map((z) => tickStep(z, 0))).toEqual(desktop); // not measured yet: the zoom's own step
  });

  it('shows the seconds on every tick below a minute, and the date at midnight', () => {
    const at = new Date(2026, 9, 4, 12, 0, 0).getTime();
    const t = stripTicks({ start: at - 30 * S, end: at + 30 * S }, 1 / 60, 229);
    expect(t.map((x) => x.label)).toEqual(['11:59:30', '12:00:00', '12:00:30']);
    expect(t.map((x) => x.align)).toEqual(['start', 'center', 'end']);
    const mid = new Date(2026, 9, 4).getTime();
    expect(stripTicks({ start: mid - 5 * M, end: mid + 5 * M }, 1 / 6, 640).map((x) => x.label)).toEqual(['23:56', '23:58', 'Sun 4', '00:02', '00:04']);
  });

  it('never lets two labels overlap or leave the bar, at any zoom, width and moment', () => {
    for (const z of STRIP_ZOOMS) {
      for (const width of [130, 229, 300, 640, 1100]) {
        const span = z * H;
        for (let k = 0; k < 40; k++) {
          const at = new Date(2026, 9, 4, 12, 0, 0).getTime() + (k * span) / 37 + k * 777;
          const ticks = stripTicks({ start: at - span / 2, end: at + span / 2 }, z, width);
          expect(ticks.length).toBeGreaterThan(0);
          const boxes = ticks.map((x) => {
            const w = x.label.length * TICK_CHAR_PX;
            const px = (x.left / 100) * width;
            const from = x.align === 'start' ? px : x.align === 'end' ? px - w : px - w / 2;
            return [from, from + w];
          });
          for (const [a, b] of boxes) {
            expect(a).toBeGreaterThanOrEqual(-1e-6);
            expect(b).toBeLessThanOrEqual(width + 1e-6);
          }
          for (let i = 1; i < boxes.length; i++) expect(boxes[i][0]).toBeGreaterThanOrEqual(boxes[i - 1][1]);
        }
      }
    }
  });
});

// Previous/next event (HistoryView's step and the fullscreen overlay's ⏮/⏭,
// review of #185): the visible clip it jumps to, or none at the first/last.
describe('eventStep', () => {
  const ev = (id: string, s: number): EventClip => ({ id, start: new Date(s).toISOString(), end: new Date(s + 10_000).toISOString(), durationSec: 10, triggers: ['motion'], sizeSub: 1, sizeMain: 1 });
  const runs = clipRuns([ev('a', 100_000), ev('b', 200_000), ev('c', 300_000)]);
  const all = new Set(['a', 'b', 'c']);
  it('finds the next start after now, the previous before it', () => {
    expect(eventStep(runs, all, 205_000, 1)?.clip.id).toBe('c');
    expect(eventStep(runs, all, 205_000, -1)?.clip.id).toBe('b');
    expect(eventStep(runs, all, 200_500, -1)?.clip.id).toBe('a'); // just after b's start: b is "this" one
  });
  it('has none past the last or before the first', () => {
    expect(eventStep(runs, all, 300_000, 1)).toBeUndefined();
    expect(eventStep(runs, all, 100_000, -1)).toBeUndefined();
  });
  it('skips the events the filter hides', () => {
    expect(eventStep(runs, new Set(['a', 'b']), 205_000, 1)).toBeUndefined();
    expect(eventStep(runs, new Set(['a', 'c']), 250_000, -1)?.clip.id).toBe('a'); // b hidden
  });
});

// The interval in a link (Klaus, 2026-11-05): `zoom=` in hours or minutes.
describe('the zoom in a link', () => {
  it('writes each zoom the strip offers in hours or minutes', () => {
    expect(STRIP_ZOOMS.map(zoomParam)).toEqual(['24h', '6h', '3h', '1h', '30m', '10m', '1m']);
  });

  it('reads them back', () => {
    for (const z of STRIP_ZOOMS) expect(parseZoomParam(zoomParam(z))).toBe(z);
    expect(parseZoomParam('60m')).toBe(1);
  });

  it('ignores a missing zoom, one the strip doesn\'t offer, and junk', () => {
    for (const bad of [null, undefined, '', '12h', '2h', '0m', '5m', '1', 'h', '1H', '1.5h', ' 1h', 'abc']) expect(parseZoomParam(bad)).toBeNull();
  });
});
