// The plain save's limit (Klaus, 2026-10-04): a recording as it is, SD or
// 4K, up to 600 s. The Save dialog mirrors it (server/clipLimits.ts).
// The length comes from the day's list: an id holds only the start.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app';
import { setCameras } from '../server/cameraRegistry';
import { getRecordings } from '../server/recordings/service';
import { SESSION_COOKIE, signSession } from '../server/session';

const auth = `${SESSION_COOKIE}=${signSession('klaus@klaushofrichter.net')}`;
const LENGTHS: Record<string, number> = { '20261004-070000': 601, '20261004-235500': 660, '20261004-071650': 600 };
let asked: string[];
beforeEach(() => {
  setCameras([{ id: 'den', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'u', password: 'p' }]);
  asked = [];
  vi.spyOn(getRecordings(), 'clipSecondsOf').mockImplementation(async (_cam, id) => (asked.push(id), LENGTHS[id] ?? null));
});
afterEach(() => {
  vi.restoreAllMocks();
  setCameras([]);
});
const get = (id: string, q = 'sub') => request(createApp()).get(`/api/cameras/den/clips/${id}/download?quality=${q}`).set('Cookie', auth);

describe('the plain save limit', () => {
  it('refuses a recording the list shows longer than 600 s, in either quality', async () => {
    for (const q of ['sub', 'main']) {
      const r = await get('20261004-070000', q);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'too_long', detail: 'At most 10m' });
    }
    expect((await get('20261004-235500')).body).toMatchObject({ error: 'too_long' }); // across midnight
  });

  it('reads an old date-start-end link as the same recording', async () => {
    expect((await get('20261004-070000-071001')).body).toMatchObject({ error: 'too_long' });
    expect(asked.at(-1)).toBe('20261004-070000');
  });

  it('lets one of 600 s through to the camera', async () => {
    const r = await get('20261004-071650');
    expect(r.body.error).not.toBe('too_long');
  });
});
