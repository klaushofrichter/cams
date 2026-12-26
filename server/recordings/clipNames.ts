export type Trigger = 'person' | 'vehicle' | 'pet' | 'motion' | 'timer';

export interface ParsedClip {
  name: string;
  stream: 'main' | 'sub';
  date: string; // camera-local YYYY-MM-DD
  start: string; // HHMMSS
  end: string; // HHMMSS
  dst: boolean;
  triggers: Trigger[];
}

export interface TimeInfo {
  stdOffsetMinutes: number; // e.g. -360 for UTC-6
  dstOffsetMinutes: number; // added when a clip's name carries the DST flag
  // When DST is in effect (GetTime's Dst rule; cam-sim mirrors the camera's
  // US rule): a month, its week (1-4, 5 = the last), weekday (0 = Sunday)
  // and the local time in minutes, standard time at the start, daylight time
  // at the end. Missing when the camera gave no rule.
  dstRule?: { start: DstEdge; end: DstEdge };
}
export interface DstEdge { mon: number; week: number; weekday: number; minutes: number }

// A recording's id: its camera-local date and start time, YYYYMMDD-HHMMSS. Not
// the end: that changes when the main copy finishes after the sub copy was listed.
export const CLIP_ID = /^\d{8}-\d{6}$/;
// What callers may send: the id, or the date-start-end form ids had until
// 2026-12 (old links, bookmarks, an assistant's notes), the same recording.
export const CLIP_ID_INPUT = /^(\d{8}-\d{6})(?:-\d{6})?$/;

/** A recording id from a caller, in its current form; null if it is none. */
export function clipIdFrom(raw: unknown): string | null {
  const m = typeof raw === 'string' ? CLIP_ID_INPUT.exec(raw) : null;
  return m ? m[1] : null;
}
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

// YYYYMMDD… (a clip id, or a file name's date) → YYYY-MM-DD.
export function clipDate(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

// The regex lets through calendar nonsense like 2026-13-40 or 2026-02-30;
// this rejects that by round-tripping through UTC Date and checking the
// components survived unchanged.
export function isRealDate(date: string): boolean {
  if (!DATE.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export function isRealMonth(month: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(month)) return false;
  const mon = Number(month.slice(5, 7));
  return mon >= 1 && mon <= 12;
}

// RecS0A_DST20260925_125653_125718_0_55148080000000_927C9.mp4
// stream, name version, optional DST, date, start, end, optional animal
// type, flags (hex), size (hex). Anything else is not a clip we know.
// The E1 Outdoor Pro: RecS03_20261101_070556_070624_2B14808_C6A1C.mp4 (no
// animal type, 7-digit flags).
const NAME = /^Rec([MS])([0-9A-F]{2})_(DST)?(\d{8})_(\d{6})_(\d{6})_(?:\d+_)?([0-9A-F]+)_([0-9A-F]+)\.mp4$/i;

// Flag positions counted from the field's top bit, as in the reolink_aio
// library. Verified against real clip names from our cameras: name versions
// 9 and 10 have 14 hex digits; the E1 Outdoor Pro's version 03 has 7, the
// same field without its 7 trailing zeros (CX820 sub 2B148080000000, E1 sub
// 2B14808, measured 2026-11-02). Any other length: no triggers.
const REVERSED_POSITIONS: [Trigger, number][] = [
  ['person', 17],
  ['vehicle', 19],
  ['pet', 20],
  ['timer', 23],
  ['motion', 24],
];

export function decodeTriggers(flagsHex: string): Trigger[] {
  if (!/^(?:[0-9A-F]{7}){1,2}$/i.test(flagsHex)) return [];
  const value = BigInt(`0x${flagsHex}`);
  const bits = flagsHex.length * 4;
  return REVERSED_POSITIONS.filter(([, pos]) => ((value >> BigInt(bits - 1 - pos)) & 1n) === 1n).map(([t]) => t);
}

// A file name without its folder: the proxy's id for a camera path. A day
// list holds either form (bare from the proxy, a path from the camera's Search).
export function baseName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

export function parseClipName(fullName: string): ParsedClip | null {
  const base = baseName(fullName);
  const m = NAME.exec(base);
  if (!m) return null;
  const [, stream, , dst, ymd, start, end, flags] = m;
  return {
    name: fullName,
    stream: stream.toUpperCase() === 'M' ? 'main' : 'sub',
    date: clipDate(ymd),
    start,
    end,
    dst: Boolean(dst),
    triggers: decodeTriggers(flags),
  };
}

export function clipIdOf(p: ParsedClip): string {
  return `${p.date.replaceAll('-', '')}-${p.start}`;
}

export function timeInfoFromGetTime(value: unknown): TimeInfo {
  const v = (value ?? {}) as { Time?: { timeZone?: number }; Dst?: Record<string, unknown> & { enable?: number; offset?: number } };
  const west = Number(v.Time?.timeZone ?? 0);
  const dstOn = Number(v.Dst?.enable ?? 0) === 1;
  const edge = (k: 'start' | 'end'): DstEdge | null => {
    const n = (f: string) => Number(v.Dst?.[`${k}${f}`]);
    const e = { mon: n('Mon'), week: n('Week'), weekday: n('Weekday'), minutes: n('Hour') * 60 + (Number.isFinite(n('Min')) ? n('Min') : 0) };
    const ok = Number.isInteger(e.mon) && e.mon >= 1 && e.mon <= 12 && Number.isInteger(e.week) && e.week >= 1 && e.week <= 5 && Number.isInteger(e.weekday) && e.weekday >= 0 && e.weekday <= 6 && Number.isFinite(e.minutes);
    return ok ? e : null;
  };
  const start = edge('start'), end = edge('end');
  return {
    stdOffsetMinutes: west === 0 ? 0 : -west / 60,
    dstOffsetMinutes: dstOn ? Number(v.Dst?.offset ?? 1) * 60 : 0,
    ...(dstOn && start && end ? { dstRule: { start, end } } : {}),
  };
}

// cam-proxy's time block (its status `time`: {stdOffsetMinutes,
// dstOffsetMinutes, dstRule: {startMon, startWeek, startWeekday, startHour,
// startMin, endMon, …} | null}) as cams's TimeInfo. null for anything odd.
export function timeInfoFromProxy(v: unknown): TimeInfo | null {
  const t = v as { stdOffsetMinutes?: unknown; dstOffsetMinutes?: unknown; dstRule?: unknown } | null;
  const minutes = (x: unknown): x is number => Number.isInteger(x) && Math.abs(x as number) <= 24 * 60;
  if (!t || typeof t !== 'object' || !minutes(t.stdOffsetMinutes) || !minutes(t.dstOffsetMinutes)) return null;
  const r = (t.dstRule ?? null) as Record<string, unknown> | null;
  const edge = (k: 'start' | 'end'): DstEdge | null => {
    const n = (f: string) => r?.[`${k}${f}`];
    const e = { mon: n('Mon'), week: n('Week'), weekday: n('Weekday'), hour: n('Hour'), min: n('Min') ?? 0 };
    const int = (x: unknown, lo: number, hi: number) => Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi;
    if (!int(e.mon, 1, 12) || !int(e.week, 1, 5) || !int(e.weekday, 0, 6) || !int(e.hour, 0, 23) || !int(e.min, 0, 59)) return null;
    return { mon: e.mon as number, week: e.week as number, weekday: e.weekday as number, minutes: (e.hour as number) * 60 + (e.min as number) };
  };
  const start = r && typeof r === 'object' ? edge('start') : null;
  const end = r && typeof r === 'object' ? edge('end') : null;
  return { stdOffsetMinutes: t.stdOffsetMinutes, dstOffsetMinutes: t.dstOffsetMinutes, ...(t.dstOffsetMinutes && start && end ? { dstRule: { start, end } } : {}) };
}

// The day of month of a rule's edge in `year`: the week-th weekday of the
// month, week 5 the last one.
function edgeDay(year: number, e: DstEdge): number {
  const first = new Date(Date.UTC(year, e.mon - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, e.mon, 0)).getUTCDate();
  let day = 1 + ((e.weekday - first + 7) % 7) + (Math.min(e.week, 5) - 1) * 7;
  while (day > days) day -= 7;
  return day;
}

// The camera's UTC offset in minutes in effect at `at` (review of #190: DST
// enabled is not DST in effect). The camera's rule when it gave one; else the
// viewer's zone (`zone`) when its offset at `at` is one the camera can have;
// else standard time.
export function offsetAt(t: TimeInfo, at: number, zone?: string): number {
  const std = t.stdOffsetMinutes, dst = t.dstOffsetMinutes;
  if (!dst) return std;
  if (t.dstRule) {
    // Both edges on the standard-time clock: the end is given in daylight time.
    const local = at + std * 60_000;
    const year = new Date(local).getUTCFullYear();
    const instant = (e: DstEdge, shift: number) => Date.UTC(year, e.mon - 1, edgeDay(year, e)) + (e.minutes - shift) * 60_000;
    const start = instant(t.dstRule.start, 0), end = instant(t.dstRule.end, dst);
    const on = start < end ? local >= start && local < end : local >= start || local < end; // southern summers span the new year
    return std + (on ? dst : 0);
  }
  const viewer = zone ? zoneOffset(at, zone) : null;
  return viewer === std || viewer === std + dst ? viewer : std;
}

// A zone's UTC offset in minutes at `at`, or null for an unknown zone.
function zoneOffset(at: number, zone: string): number | null {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, Number(x.value)]));
    return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000) / 60_000);
  } catch {
    return null;
  }
}

// YYYY-MM-DD_HH-MM-SS of `at` at a UTC offset in minutes, or in a zone.
export const offsetStamp = (at: number, offMin: number): string => new Date(at + offMin * 60_000).toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
export function zoneStamp(at: number, zone: string): string {
  return offsetStamp(at, zoneOffset(at, zone) ?? 0);
}

function offsetString(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function hms(s: string): string {
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

function seconds(s: string): number {
  return Number(s.slice(0, 2)) * 3600 + Number(s.slice(2, 4)) * 60 + Number(s.slice(4, 6));
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Camera-local wall times -> ISO with the exact offset. The DST flag in the
// name decides the offset, so the night the clocks change is still right.
export function clipTimes(p: ParsedClip, t: TimeInfo): { start: string; end: string; durationSec: number } {
  const off = offsetString(t.stdOffsetMinutes + (p.dst ? t.dstOffsetMinutes : 0));
  const startSec = seconds(p.start);
  let endSec = seconds(p.end);
  let endDate = p.date;
  if (endSec < startSec) {
    endDate = nextDay(p.date);
    endSec += 86400;
  }
  return {
    start: `${p.date}T${hms(p.start)}${off}`,
    end: `${endDate}T${hms(p.end)}${off}`,
    durationSec: endSec - startSec,
  };
}
