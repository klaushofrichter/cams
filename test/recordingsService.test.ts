import { describe, expect, it } from 'vitest';
import { byStartTime, CAMERA_PATHS_MAX, isRecentDay, mergeDay, pickStream, RecordingsService } from '../server/recordings/service';
import { timeInfoFromGetTime } from '../server/recordings/clipNames';
import type { DiskCache } from '../server/recordings/cache';

// Fix round 1, item 6: TODAY_TTL must cover today AND the trailing 24h
// window, not just an exact string match against "today", so the
// DST-enabled-but-inactive hour and the last minutes before local midnight
// still get the short TTL.
describe('isRecentDay', () => {
  it('treats today (offset 0) as recent', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    expect(isRecentDay('2026-06-15', 0, now)).toBe(true);
  });

  it('treats yesterday as recent too (the day boundary window)', () => {
    const now = Date.parse('2026-06-15T00:05:00Z'); // just after UTC midnight
    expect(isRecentDay('2026-06-14', 0, now)).toBe(true);
  });

  it('treats two days ago as not recent', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    expect(isRecentDay('2026-06-13', 0, now)).toBe(false);
  });

  it('applies the camera\'s UTC offset, not UTC, when deciding "today"', () => {
    // now is 2026-06-15T02:00:00Z; at offset -300 (UTC-5) that's still
    // 2026-06-14 camera-local, so camera-local "yesterday" is 06-13.
    const now = Date.parse('2026-06-15T02:00:00Z');
    expect(isRecentDay('2026-06-14', -300, now)).toBe(true); // camera-local today
    expect(isRecentDay('2026-06-13', -300, now)).toBe(true); // camera-local yesterday
    expect(isRecentDay('2026-06-12', -300, now)).toBe(false);
  });
});

// Fix round 1, item 9: the filename's quality suffix must name the stream
// actually served, not the one requested, when it falls back.
describe('pickStream', () => {
  it('serves the requested quality when it exists', () => {
    expect(pickStream('sub', { sub: 'a.mp4', main: 'b.mp4' })).toEqual({ name: 'a.mp4', served: 'sub' });
    expect(pickStream('main', { sub: 'a.mp4', main: 'b.mp4' })).toEqual({ name: 'b.mp4', served: 'main' });
  });

  it('falls back to the other stream and reports the stream actually served', () => {
    expect(pickStream('main', { sub: 'a.mp4' })).toEqual({ name: 'a.mp4', served: 'sub' });
    expect(pickStream('sub', { main: 'b.mp4' })).toEqual({ name: 'b.mp4', served: 'main' });
  });

  it('returns null when neither stream exists', () => {
    expect(pickStream('sub', {})).toBeNull();
  });
});

// M3: string order on `start` gets the fall-back night wrong, since
// "01:10...-06:00" sorts before "01:30...-05:00" even though 01:30 CDT
// (06:30 UTC) happens before 01:10 CST (07:10 UTC).
describe('byStartTime', () => {
  it('orders clips by real time, not by their start string, across a DST fall-back', () => {
    const later = { start: '2026-11-01T01:10:00-06:00' }; // 07:10 UTC
    const earlier = { start: '2026-11-01T01:30:00-05:00' }; // 06:30 UTC
    expect(byStartTime(earlier, later)).toBeLessThan(0);
    expect([later, earlier].sort(byStartTime)).toEqual([earlier, later]);
  });
});

// Task 4 review → Task 5: the camera Search cache behind cameraPath() (bare
// name → the camera's path, per camera/day/stream) is bounded: the least
// recently used day goes first.
describe('the camera path cache', () => {
  type Internals = { client: () => unknown; cameraPath(c: string, id: string, n: string, s: 'sub' | 'main'): Promise<string> };
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  const clipOf = (date: string) => `${date.replaceAll('-', '')}-120000-120030`;

  it('keeps at most CAMERA_PATHS_MAX days, dropping the least recently used', async () => {
    const svc = new RecordingsService({} as DiskCache) as unknown as Internals;
    const searched: string[] = [];
    svc.client = () => ({
      searchDay: async (date: string) => {
        searched.push(date);
        return [{ name: `Mp4Record/${date}/RecS01_x.mp4`, size: 1 }];
      },
    });
    const path = (i: number) => svc.cameraPath('cam1', clipOf(day(i)), 'RecS01_x.mp4', 'sub');
    expect(await path(0)).toBe(`Mp4Record/${day(0)}/RecS01_x.mp4`);
    for (let i = 1; i < CAMERA_PATHS_MAX; i++) await path(i);
    await path(0); // used again: now the most recent
    await path(CAMERA_PATHS_MAX); // one more day: day 1 goes, day 0 stays
    expect(searched.length).toBe(CAMERA_PATHS_MAX + 1);
    await path(0);
    expect(searched.length).toBe(CAMERA_PATHS_MAX + 1);
    await path(1);
    expect(searched.length).toBe(CAMERA_PATHS_MAX + 2);
    expect(searched.at(-1)).toBe(day(1));
  });
});

// A proxy message that the recordings changed drops the day list; a list
// already being fetched started before the change, so it must not be cached
// and new requests must not join it.
describe('invalidateAround during a day fetch', () => {
  it('does not cache the stale list and lets the next request fetch again', async () => {
    const svc = new RecordingsService({} as DiskCache) as unknown as {
      client: () => unknown;
      events(c: string, date: string): Promise<unknown[]>;
      invalidateAround(c: string, ts: number): Promise<void>;
    };
    const releases: (() => void)[] = [];
    let searches = 0;
    svc.client = () => ({
      timeInfo: async () => ({ stdOffsetMinutes: 0, dstOffsetMinutes: 0 }),
      searchDay: () => {
        searches++;
        return new Promise<unknown[]>((resolve) => releases.push(() => resolve([])));
      },
    });
    const date = new Date().toISOString().slice(0, 10);
    const first = svc.events('cam1', date);
    await new Promise((r) => setTimeout(r, 20)); // both streams are being searched
    expect(searches).toBe(2);
    await svc.invalidateAround('cam1', Date.now());
    const second = svc.events('cam1', date);
    await new Promise((r) => setTimeout(r, 20));
    expect(searches).toBe(4); // did not join the old fetch
    releases.splice(0).forEach((r) => r());
    await Promise.all([first, second]);
    await svc.events('cam1', date); // the old answer is not cached: served by the second
    expect(searches).toBe(4);
  });
});

// The firmware can finish an event's main copy a few seconds after the sub copy
// (065221_065224 vs 065221_065226). Listed in between, the event must keep its id,
// or an open dialog, a link and the cached thumbnail lose it.
describe('mergeDay', () => {
  const time = timeInfoFromGetTime({ Time: { timeZone: 21600 }, Dst: { enable: 0 } });
  const sub = { name: 'RecS0A_20260925_065221_065224_0_55148080000000_100.mp4', size: 100 };
  const main = { name: 'RecM0A_20260925_065221_065226_0_55148080000000_900.mp4', size: 900 };

  it('keeps an event\'s id when its main copy ends later than the sub copy listed before it', () => {
    const before = mergeDay([sub], [], '2026-09-25', time);
    const after = mergeDay([sub], [main], '2026-09-25', time);
    expect(before.events.map((e) => e.id)).toEqual(['20260925-065221']);
    expect(after.events.map((e) => e.id)).toEqual(['20260925-065221']);
    expect(after.events[0].end).not.toBe(before.events[0].end); // the end still follows the longer copy
    expect(after.names.get('20260925-065221')).toEqual({ sub: sub.name, main: main.name });
  });
});
