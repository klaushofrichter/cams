// CONFIG_SOURCE (migration P4, M §9.4): file (the default, as before),
// shadow (the file's fleet, compared with cams-admin's) and cams-admin (the
// verified snapshot, from the signed cache when cams-admin is unreachable).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { join, resolve } from 'path';
import request from 'supertest';
import { writeCache } from '../server/admin/cache';
import { enroll } from '../server/admin/enroll';
import { writeKeyFile } from '../server/admin/keyfile';
import type { Snapshot } from '../server/admin/snapshot';
import { adminTokenWaiting, configStatus, nextDelayMs, pullNow, pullSoon, startConfig, stopConfig, tokensSettled } from '../server/configSource';
import { createApp } from '../server/app';
import { listCameras, setCameras } from '../server/cameraRegistry';
import { fileAccount, fleetAccounts, setFileAccountId, DEFAULT_FILE_ACCOUNT_ID } from '../server/fleet';
import { membershipsOf } from '../server/membership';
import { getPreferences } from '../server/preferences';
import { loadProxyState, proxyEnabled } from '../server/proxyState';
import { ALPHA, BETA, cookieFor } from './helpers/fleet';
import { startFakeAdmin, signSnapshot, type FakeAdmin } from './admin/fakeAdmin';
import { PRX_A, PRX_C, snapCamera, twoAccountsSnapshot } from './admin/snapshots';
import { camKey } from '../server/fleet';

let fake: FakeAdmin, dir: string;
const ENV = ['CONFIG_SOURCE', 'CAMS_DATA_DIR', 'CAMERAS_FILE', 'ALLOWED_EMAILS', 'PROXY_STATE_FILE', 'PROXY_TLS_FILE', 'PREFS_FILE', 'CAMS_FILE_ACCOUNT'] as const;
const saved: Record<string, string | undefined> = {};
const SNAP = (o: Parameters<typeof twoAccountsSnapshot>[0] = {}) => signSnapshot(twoAccountsSnapshot(o)) as unknown as Snapshot;
const FAST = { pullIntervalMs: 60_000, debounceMs: 30 };

beforeEach(async () => {
  for (const n of ENV) saved[n] = process.env[n];
  fake = await startFakeAdmin();
  dir = mkdtempSync(join(tmpdir(), 'cams-config-'));
  process.env.CAMS_DATA_DIR = dir;
  process.env.PREFS_FILE = join(dir, 'prefs.json');
  process.env.PROXY_STATE_FILE = join(dir, 'proxy-state.json');
  process.env.PROXY_TLS_FILE = join(dir, 'proxy-tls.json');
  delete process.env.CAMERAS_FILE;
});
afterEach(async () => {
  stopConfig();
  await fake.stop();
  for (const n of ENV) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
  setFileAccountId(DEFAULT_FILE_ACCOUNT_ID);
  setCameras([]);
  loadProxyState();
});

async function enrolled() {
  writeKeyFile(await enroll(fake.url, fake.code, 'test'), dir);
}
const cams = (accountId: string) => listCameras(accountId).map((c) => c.id);

describe('cams-admin mode', () => {
  it('starts from the cache with cams-admin down; sign-in, roles and cameras come from it', async () => {
    await enrolled();
    writeCache(SNAP(), dir);
    fake.down();
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    expect(cams(ALPHA)).toEqual(['cam1']);
    expect(cams(BETA)).toEqual(['cam1']);
    expect(membershipsOf('both@example.org').map((m) => m.role)).toEqual(['admin', 'viewer']);
    expect(configStatus()).toMatchObject({ mode: 'cams-admin', appliedRevision: 'r:00000000000000a1' });
    const me = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', BETA));
    expect(me.body).toMatchObject({ role: 'viewer', account: { id: BETA } });
  });

  it('a tampered cache is ignored and logged config_cache_untrusted; start continues with the next pull', async () => {
    await enrolled();
    writeCache({ ...SNAP(), generatedAt: 5 } as Snapshot, dir);
    fake.setSnapshot(twoAccountsSnapshot({ revision: 'r:00000000000000b2' }));
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000b2');
    expect(cams(ALPHA)).toEqual(['cam1']);
  });

  it('neither cache nor cams-admin: empty fleet, the sign-in page says "No cameras are configured yet"', async () => {
    await enrolled();
    fake.down();
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    expect(fleetAccounts()).toEqual([]);
    const saveWeb = process.env.WEB_DIST;
    process.env.WEB_DIST = resolve(__dirname, 'fixtures/web');
    try {
      const page = await request(createApp()).get('/');
      expect(page.text).toContain('<meta name="cams-config" content="none" />');
    } finally {
      if (saveWeb === undefined) delete process.env.WEB_DIST;
      else process.env.WEB_DIST = saveWeb;
    }
  });

  it('pull: 304 changes nothing; 200 applies, writes the cache, reports; a failed pull backs off to 5 min and keeps the configuration', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot());
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    expect(JSON.parse(readFileSync(join(dir, 'admin/config-cache.json'), 'utf8')).sig).toBeTruthy();
    await expect.poll(() => fake.reports.length).toBeGreaterThan(0);
    
    const gets = fake.configGets;
    await pullNow();
    expect(fake.configGets).toBe(gets + 1);
    // The last config GET, not the last request: a report (201) may land in between (#300).
    expect(fake.requests.filter((r) => r.path.startsWith('/cams/v1/config')).at(-1)!.status).toBe(304);
    fake.setSnapshot(twoAccountsSnapshot({ revision: 'r:00000000000000c3', alphaCameras: [] }));
    await pullNow();
    expect(cams(ALPHA)).toEqual([]);
    fake.down();
    for (let i = 0; i < 6; i++) await pullNow();
    expect(cams(BETA)).toEqual(['cam1']);
    expect(nextDelayMs()).toBeGreaterThanOrEqual(270_000);
    expect(nextDelayMs()).toBeLessThanOrEqual(330_000);
    expect(configStatus().appliedRevision).toBe('r:00000000000000c3');
  });

  it('a snapshot with one bad account keeps that account\'s last good part and reports snapshot_invalid', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot());
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    fake.setSnapshot(twoAccountsSnapshot({ revision: 'r:00000000000000d4', alphaCameras: [{ id: 'cam_X', camsId: 'cam1', name: 'x', proxyId: null, proxyCameraId: null, host: 'h', protocol: 'ftp', tlsServername: null, cameraUser: 'c', webUiUrl: null, webUiNote: null }] }));
    
    await pullNow();
    expect(cams(ALPHA)).toEqual(['cam1']);
    expect(listCameras(ALPHA)[0].name).toBe('Alpha cam');
    expect(configStatus().problems).toContainEqual(expect.objectContaining({ code: 'snapshot_invalid', accountId: ALPHA }));
  });

  it('an older signed snapshot (a replay) is refused: the newer configuration stays', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot({ revision: 'r:00000000000000a7' }));
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a7');
    fake.setSnapshot({ ...twoAccountsSnapshot({ revision: 'r:00000000000000a6', alphaCameras: [] }), generatedAt: 1791273600000 - 1000 });
    await pullNow();
    expect(configStatus().appliedRevision).toBe('r:00000000000000a7');
    expect(cams(ALPHA)).toEqual(['cam1']);
    expect(configStatus().problems).toContainEqual(expect.objectContaining({ code: 'snapshot_older' }));
  });

  it('a revoked instance (or an unknown key): the cached configuration stays, admins see the state on /api/me', async () => {
    await enrolled();
    writeCache(SNAP(), dir);
    fake.setSnapshot(twoAccountsSnapshot());
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().lastPullOkAt).not.toBeNull();
    fake.revoked = true;
    await pullNow();
    expect(cams(ALPHA)).toEqual(['cam1']);
    expect(configStatus().adminRefusal).toBe('revoked');
    const admin = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', ALPHA));
    expect(admin.body.configProblem).toBe('revoked');
    const viewer = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', BETA));
    expect(viewer.body.configProblem).toBeNull();
    fake.revoked = false;
    await pullNow();
    expect(configStatus().adminRefusal).toBeNull();
    fake.keyId = 'key_99999999999999999999'; // re-enrolled elsewhere: our key is unknown now
    await pullNow();
    expect(configStatus().adminRefusal).toBe('unknown_key');
  });

  it('the file account under another id (a snapshot naming "home" anew) is not the file account: no cameras.json password or token, held, and admins are told (I2)', async () => {
    await enrolled();
    process.env.CONFIG_SOURCE = 'cams-admin';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Alpha cam', host: '127.0.0.1:9', protocol: 'http', user: 'cams', password: 'file-pw', proxy: { url: 'http://127.0.0.1:1/alpha', token: 'L'.repeat(40) } }]));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    const { getCamera } = await import('../server/cameraRegistry.js');
    expect(getCamera(camKey(ALPHA, 'cam1'))).toMatchObject({ credentials: 'ok', password: 'file-pw' });
    // cams-admin now says "home" is another account (re-created, or an attacker)
    const NEW = 'acc_0000000000000000NEWH';
    const snap = twoAccountsSnapshot({ homeName: 'beta-old', revision: 'r:00000000000000a9' });
    const accounts = (snap.accounts as Record<string, unknown>[]).map((acc) => (acc.id === ALPHA ? { ...acc, id: NEW, name: 'home' } : acc));
    fake.setSnapshot({ ...snap, accounts, generatedAt: 1791273600000 + 5 });
    await pullNow();
    expect(fileAccount().id).toBe(ALPHA);
    const moved = getCamera(camKey(NEW, 'cam1'))!;
    expect(moved).toMatchObject({ credentials: 'unconfirmed', password: '' });
    expect(moved.proxy).toBeUndefined();
    expect(configStatus().configProblem).toBe('file_account_changed');
  });

  it('an older snapshot shows to admins on /api/me (M8)', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot({ revision: 'r:00000000000000b7' }));
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000b7');
    fake.setSnapshot({ ...twoAccountsSnapshot({ revision: 'r:00000000000000b6' }), generatedAt: 1791273600000 - 1000 });
    await pullNow();
    const me = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', ALPHA));
    expect(me.body.configProblem).toBe('snapshot_older');
  });

  it('a pull at once after a sign-in (debounced)', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot());
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    await new Promise((r) => setTimeout(r, 150)); // the start report's own "changed" pull settles first
    const gets = fake.configGets;
    pullSoon('login');
    pullSoon('login');
    await expect.poll(() => fake.configGets).toBe(gets + 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(fake.configGets).toBe(gets + 1);
  });

  it('staleSince: null for 24 h after the last good pull, then that time (admins see it on /api/me)', async () => {
    await enrolled();
    writeCache(SNAP(), dir);
    const old = Date.now() - 30 * 3_600_000;
    utimesSync(join(dir, 'admin/config-cache.json'), old / 1000, old / 1000);
    fake.down();
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    expect(configStatus().staleSince).toBeCloseTo(old, -3);
    const admin = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', ALPHA));
    expect(admin.body.staleSince).toBeCloseTo(old, -3);
    const viewer = await request(createApp()).get('/api/me').set('Cookie', cookieFor('both@example.org', BETA));
    expect(viewer.body.staleSince).toBeNull();
    fake.up();
    fake.setSnapshot(twoAccountsSnapshot());
    
    await pullNow();
    expect(configStatus().staleSince).toBeNull();
  });

  it('the first cams-admin start moves preferences, proxy switch and pins into the account named home; file mode afterwards still reads them', async () => {
    await enrolled();
    writeFileSync(process.env.PREFS_FILE!, JSON.stringify({ 'both@example.org': { liveQuality: 'main' } }));
    writeFileSync(process.env.PROXY_STATE_FILE!, JSON.stringify({ cam1: false }));
    writeCache(signSnapshot(twoAccountsSnapshot({ homeName: 'home' })) as unknown as Snapshot, dir);
    fake.down();
    process.env.CONFIG_SOURCE = 'cams-admin';
    await startConfig(FAST);
    expect(JSON.parse(readFileSync(process.env.PREFS_FILE!, 'utf8')).accounts[ALPHA].name).toBe('home');
    expect(existsSync(`${process.env.PREFS_FILE}.pre-accounts.bak`)).toBe(true);
    expect(proxyEnabled(camKey(ALPHA, 'cam1'))).toBe(false);
    expect(proxyEnabled(camKey(BETA, 'cam1'))).toBe(true);
    stopConfig();
    // rollback: file mode, with the cache telling it the home account's id
    process.env.CONFIG_SOURCE = 'file';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'u', password: 'p' }]));
    await startConfig(FAST);
    expect(fileAccount().id).toBe(ALPHA);
    expect((await getPreferences(fileAccount(), 'both@example.org')).liveQuality).toBe('main');
    expect(proxyEnabled(camKey(ALPHA, 'cam1'))).toBe(false);
  });

  it('ALLOWED_EMAILS in cams-admin mode is ignored (a start warning)', async () => {
    await enrolled();
    writeCache(SNAP(), dir);
    fake.down();
    process.env.CONFIG_SOURCE = 'cams-admin';
    process.env.ALLOWED_EMAILS = 'stranger@example.org';
    await startConfig(FAST);
    expect(membershipsOf('stranger@example.org')).toEqual([]);
    expect(configStatus().problems).toContainEqual(expect.objectContaining({ code: 'allowed_emails_ignored' }));
  });
});

describe('the pull interval', () => {
  it('CAMS_ADMIN_PULL_MS shortens it (1–60 s, for tests and the local stack); anything else is the 60 s default', async () => {
    await enrolled();
    fake.setSnapshot(twoAccountsSnapshot());
    process.env.CONFIG_SOURCE = 'cams-admin';
    const saved = process.env.CAMS_ADMIN_PULL_MS;
    try {
      process.env.CAMS_ADMIN_PULL_MS = '2000';
      await startConfig();
      expect(nextDelayMs()).toBe(2000);
      stopConfig();
      for (const v of ['500', '120000', 'x']) {
        process.env.CAMS_ADMIN_PULL_MS = v;
        await startConfig();
        expect([v, nextDelayMs()]).toEqual([v, 60_000]);
        stopConfig();
      }
    } finally {
      if (saved === undefined) delete process.env.CAMS_ADMIN_PULL_MS;
      else process.env.CAMS_ADMIN_PULL_MS = saved;
    }
  });
});

describe('tokens in cams-admin mode (R4-12)', () => {
  it('registers its own tokens; uses the legacy file token until the snapshot lists them active, then switches', async () => {
    await enrolled();
    process.env.CONFIG_SOURCE = 'cams-admin';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'cams', password: 'p', proxy: { url: 'http://127.0.0.1:1/alpha', token: 'L'.repeat(40) } }]));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig(FAST);
    await tokensSettled();
    expect(fake.registered.length).toBe(4);
    const { getCamera } = await import('../server/cameraRegistry.js');
    expect(getCamera(camKey(ALPHA, 'cam1'))?.proxy?.token).toBe('L'.repeat(40)); // legacy, the file account's
    expect(getCamera(camKey(BETA, 'cam1'))?.proxy).toBeUndefined(); // new here: held, no token
    for (const t of fake.tokens) t.state = 'active';
    const rows = (proxyId: string) => fake.tokens.filter((t) => t.proxyId === proxyId).map((t) => ({ id: t.tokenId, kind: t.kind, state: t.state, retireAt: null }));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home', revision: 'r:00000000000000f1', tokens: { a: rows('prx_AAAAAAAAAAAAAAAAAAAA'), b: rows('prx_BBBBBBBBBBBBBBBBBBBB') } }));
    await pullNow();
    const local = JSON.parse(readFileSync(join(dir, 'admin/tokens.json'), 'utf8')).tokens as { proxyId: string; kind: string; token: string }[];
    expect(getCamera(camKey(ALPHA, 'cam1'))?.proxy?.token).toBe(local.find((t) => t.proxyId === 'prx_AAAAAAAAAAAAAAAAAAAA' && t.kind === 'client')!.token);
    expect(getCamera(camKey(ALPHA, 'cam1'))?.proxy?.adminToken).toBe(local.find((t) => t.proxyId === 'prx_AAAAAAAAAAAAAAAAAAAA' && t.kind === 'admin')!.token);
    expect(getCamera(camKey(BETA, 'cam1'))?.proxy).toBeUndefined(); // Beta's camera is new here: held, no token until confirmed
    await expect.poll(() => fake.reports.at(-1)?.tokens).toEqual({ managed: 4, pending: 0, legacy: 0 });
  });
});

// A registration that failed is tried again on a short schedule, without a
// new snapshot, until a run is clean (an admin may have fixed the cause in
// cams-admin); the admin-token refusal has its own back-off (5 min to 1 h).
describe('token registration retries', () => {
  const RETRY = { ...FAST, tokenRetryMs: [40, 40] };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function start() {
    await enrolled();
    process.env.CONFIG_SOURCE = 'cams-admin';
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
  }

  it('registers after proxy_ahead once cams-admin accepts, with no new snapshot', async () => {
    await start();
    fake.tokenAnswer = { status: 409, body: { error: 'proxy_ahead' } };
    await startConfig(RETRY);
    await expect.poll(() => configStatus().appliedRevision).not.toBeNull();
    await expect.poll(() => configStatus().problems.map((p) => p.code)).toContain('token_proxy_ahead');
    await expect.poll(() => fake.tokens.length, { timeout: 3000 }).toBe(4);
    await expect.poll(() => configStatus().problems.map((p) => p.code)).not.toContain('token_proxy_ahead');
  });

  it('does not retry when a run has no problems', async () => {
    await start();
    await startConfig(RETRY);
    await tokensSettled();
    const n = fake.registered.length;
    expect(n).toBe(4);
    await wait(300);
    expect(fake.registered.length).toBe(n);
  });

  it('tries the admin-token refusal again on its own back-off, with no new snapshot (#249)', async () => {
    await start();
    fake.tokenAnswer = { status: 409, body: { error: 'not_allowed_on_proxy' }, kind: 'admin' };
    // The refusal shows only until the retry succeeds: keep that window well above
    // expect.poll's 50 ms interval, and allow a slow runner time to get there.
    await startConfig({ ...RETRY, adminTokenRetryMs: [500] });
    await expect.poll(() => configStatus().problems.map((p) => p.code), { timeout: 5000 }).toContain('admin_token_not_allowed');
    // The proxy allows admin tokens now (the fake answers normally): registered without a pull.
    await expect.poll(() => fake.tokens.filter((t) => t.kind === 'admin').length, { timeout: 5000 }).toBe(2);
    // Refused at least once, then both proxies (a slow runner may fit in one more refused try).
    expect(fake.registered.filter((r) => r.kind === 'admin').length).toBeGreaterThanOrEqual(3);
    await expect.poll(() => configStatus().problems.map((p) => p.code)).not.toContain('admin_token_not_allowed');
  });

  // #249: Settings says when cams's admin token waits for a proxy.
  it('knows which proxy\'s admin token waits for the proxy to allow it', async () => {
    await start();
    fake.tokenAnswer = { status: 409, body: { error: 'not_allowed_on_proxy' }, kind: 'admin' };
    await startConfig({ ...RETRY, adminTokenRetryMs: [3_600_000] });
    await expect.poll(() => configStatus().problems.map((p) => p.code), { timeout: 5000 }).toContain('admin_token_not_allowed');
    const refused = configStatus().problems.filter((p) => p.code === 'admin_token_not_allowed');
    expect(refused).toHaveLength(1);
    const proxyId = refused[0].detail!.replace('proxy ', '');
    expect(adminTokenWaiting(refused[0].accountId!, proxyId)).toBe(true);
    const otherAcc = refused[0].accountId === ALPHA ? BETA : ALPHA;
    expect(adminTokenWaiting(otherAcc, proxyId)).toBe(false);
    expect(adminTokenWaiting(refused[0].accountId!, 'prx_XXXXXXXXXXXXXXXXXXXX')).toBe(false);
  });
});

// A legacy cameras.json token belongs to the proxy its entry names: never
// sent to another proxy (a moved camera, or a confirmed new proxy URL); the
// camera then waits for cams's own token, as on any new proxy.
describe('the legacy token stays with its proxy', () => {
  const ALPHA_URL = 'http://127.0.0.1:1/alpha';
  const L = 'L'.repeat(40);
  async function startWithLegacyUrl(legacyUrl: string) {
    await enrolled();
    process.env.CONFIG_SOURCE = 'cams-admin';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'cams', password: 'p', proxy: { url: legacyUrl, token: L } }]));
    // The snapshot's values for Alpha's cam1 are confirmed already (an admin confirmed the new proxy URL).
    const confirmed = { proxyUrl: ALPHA_URL, caFingerprints: [], proxyTlsServername: null, host: '127.0.0.1:9', protocol: 'http', tlsServername: null };
    writeFileSync(join(dir, 'admin/trust.json'), JSON.stringify({ v: 1, fileAccountId: ALPHA, confirmed: { [`${ALPHA}/cam1`]: confirmed }, keptOld: {}, proxies: {}, log: [] }), { mode: 0o600 });
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    const { getCamera } = await import('../server/cameraRegistry.js');
    const { proxyEndpoint, secretAllowed } = await import('../server/secretGuard.js');
    return { cam: getCamera(camKey(ALPHA, 'cam1')), allowed: secretAllowed(L, proxyEndpoint({ url: ALPHA_URL, pins: null, tlsServername: null })) };
  }

  it('another proxy URL than its legacy entry: no legacy token, nothing bound to the new proxy', async () => {
    const { cam, allowed } = await startWithLegacyUrl('http://127.0.0.1:1/old');
    expect(cam?.proxy).toBeUndefined();
    expect(allowed).toBe(false);
    expect(configStatus().problems).toContainEqual(expect.objectContaining({ code: 'proxy_token_missing', accountId: ALPHA }));
  });

  it('the same proxy URL (normalised as trust compares it): the legacy token as before', async () => {
    const { cam, allowed } = await startWithLegacyUrl(`${ALPHA_URL}/`);
    expect(cam?.proxy?.token).toBe(L);
    expect(allowed).toBe(true);
  });
});

// Every proxy token is decided by the URL the camera actually connects to
// (the confirmed one while a change is held): a token goes only to its own
// proxy's URL, never to another's.
describe('proxy tokens follow the URL in use', () => {
  const A_URL = 'http://127.0.0.1:1/alpha';
  const C_URL = 'http://127.0.0.1:1/charlie';
  const L = 'L'.repeat(40);
  const confirmedOn = (proxyUrl: string) => ({ proxyUrl, caFingerprints: [], proxyTlsServername: null, host: '127.0.0.1:9', protocol: 'http', tlsServername: null });
  const proxyC = (tokens: unknown[] = [], url = C_URL) => ({ id: PRX_C, name: 'pc', displayName: 'pc', url, adminUiUrl: null, tlsServername: null, caFingerprints: [], site: 'charlie', tokens });
  const cam1 = (o: Record<string, unknown> = {}) => snapCamera({ id: 'cam_AAAAAAAAAAAAAAAAAAA1', name: 'Alpha cam', proxyId: PRX_A, proxyCameraId: 'cam1', ...o });
  async function start(trust: Record<string, unknown>, snap: Record<string, unknown>) {
    await enrolled();
    process.env.CONFIG_SOURCE = 'cams-admin';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'cams', password: 'p', proxy: { url: A_URL, token: L } }]));
    writeFileSync(join(dir, 'admin/trust.json'), JSON.stringify({ v: 1, fileAccountId: ALPHA, keptOld: {}, log: [], ...trust }), { mode: 0o600 });
    fake.setSnapshot(snap);
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe(snap.revision);
  }
  const lib = async () => ({ ...(await import('../server/cameraRegistry.js')), ...(await import('../server/secretGuard.js')) });
  const bound = async (secret: string, url: string) => (await lib()).secretAllowed(secret, (await lib()).proxyEndpoint({ url, pins: null, tlsServername: null }));
  // cams's own tokens, registered and then listed active on their proxies.
  async function activate(o: { revision: string; cameras: Record<string, unknown>[]; alphaUrl?: string; cUrl?: string }) {
    await tokensSettled();
    expect(fake.registered.length).toBe(6);
    for (const t of fake.tokens) t.state = 'active';
    const rows = (proxyId: string) => fake.tokens.filter((t) => t.proxyId === proxyId).map((t) => ({ id: t.tokenId, kind: t.kind, state: t.state, retireAt: null }));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home', revision: o.revision, tokens: { a: rows(PRX_A) }, alphaMoreProxies: [proxyC(rows(PRX_C), o.cUrl)], alphaCameras: o.cameras, ...(o.alphaUrl && { alphaUrl: o.alphaUrl }) }));
    await pullNow();
    expect(configStatus().appliedRevision).toBe(o.revision);
    const local = JSON.parse(readFileSync(join(dir, 'admin/tokens.json'), 'utf8')).tokens as { proxyId: string; kind: string; token: string }[];
    return (proxyId: string) => local.find((t) => t.proxyId === proxyId && t.kind === 'client')!.token;
  }

  it('a held proxy URL change: the camera keeps the confirmed URL with its legacy token there', async () => {
    await start({ confirmed: { [`${ALPHA}/cam1`]: confirmedOn(A_URL) }, proxies: {} }, twoAccountsSnapshot({ homeName: 'home', alphaUrl: 'http://127.0.0.1:1/alpha2' }));
    const cam = (await lib()).getCamera(camKey(ALPHA, 'cam1'));
    expect(cam?.proxy).toMatchObject({ url: A_URL, token: L });
    expect(await bound(L, A_URL)).toBe(true);
    expect(await bound(L, 'http://127.0.0.1:1/alpha2')).toBe(false);
  });

  it('a held reassignment to another proxy: that proxy\'s own token is never bound to or sent to the confirmed URL', async () => {
    await start({ confirmed: { [`${ALPHA}/cam1`]: confirmedOn(A_URL) }, proxies: {} }, twoAccountsSnapshot({ homeName: 'home', revision: 'r:00000000000000c1', alphaMoreProxies: [proxyC()] }));
    const own = await activate({ revision: 'r:00000000000000c2', cameras: [cam1({ proxyId: PRX_C })] });
    const cam = (await lib()).getCamera(camKey(ALPHA, 'cam1'));
    expect(cam?.proxy?.url).toBe(A_URL); // held: the confirmed proxy
    expect(cam?.proxy?.token).toBe(own(PRX_A)); // A's own token, for A's URL
    expect(cam?.proxy?.proxyId).toBe(PRX_A); // the token's proxy, not the offered one
    expect(await bound(own(PRX_C), A_URL)).toBe(false);
  });

  const trusted = (...list: [string, string][]) => Object.fromEntries(list.map(([id, url]) => [`${ALPHA}/${id}`, { proxyUrl: url, caFingerprints: [], proxyTlsServername: null }]));

  it('a held URL change of the same proxy with its own tokens: its own token stays at the confirmed URL, nothing bound to the new one', async () => {
    const A2 = 'http://127.0.0.1:1/alpha2';
    await start({ confirmed: { [`${ALPHA}/cam1`]: confirmedOn(A_URL) }, proxies: trusted([PRX_A, A_URL]) }, twoAccountsSnapshot({ homeName: 'home', revision: 'r:00000000000000e1', alphaMoreProxies: [proxyC()] }));
    const own = await activate({ revision: 'r:00000000000000e2', cameras: [cam1()], alphaUrl: A2 });
    const cam = (await lib()).getCamera(camKey(ALPHA, 'cam1'));
    expect(cam?.proxy).toMatchObject({ url: A_URL, token: own(PRX_A), proxyId: PRX_A });
    expect(await bound(own(PRX_A), A2)).toBe(false);
    expect(await bound(L, A2)).toBe(false);
  });

  it('cams-admin re-points another proxy at the confirmed URL: that proxy\'s token is never bound there', async () => {
    await start({ confirmed: { [`${ALPHA}/cam1`]: confirmedOn(A_URL) }, proxies: trusted([PRX_A, A_URL], [PRX_C, C_URL]) }, twoAccountsSnapshot({ homeName: 'home', revision: 'r:00000000000000f3', alphaMoreProxies: [proxyC()] }));
    const own = await activate({ revision: 'r:00000000000000f4', cameras: [cam1({ proxyId: PRX_C })], alphaUrl: 'http://127.0.0.1:1/alpha2', cUrl: A_URL });
    const cam = (await lib()).getCamera(camKey(ALPHA, 'cam1'));
    expect(cam?.proxy?.url).toBe(A_URL);
    expect(cam?.proxy?.token).not.toBe(own(PRX_C));
    expect(await bound(own(PRX_C), A_URL)).toBe(false);
    if (cam?.proxy) expect(cam.proxy.proxyId).toBe(PRX_A); // A's trusted URL: A's token (or none)
  });

  it('a move to a trusted proxy: the camera gets that proxy\'s own token', async () => {
    await start({ confirmed: { [`${ALPHA}/cam1`]: confirmedOn(A_URL) }, proxies: { [`${ALPHA}/${PRX_A}`]: { proxyUrl: A_URL, caFingerprints: [], proxyTlsServername: null }, [`${ALPHA}/${PRX_C}`]: { proxyUrl: C_URL, caFingerprints: [], proxyTlsServername: null } } },
      twoAccountsSnapshot({ homeName: 'home', revision: 'r:00000000000000d1', alphaMoreProxies: [proxyC()] }));
    const own = await activate({ revision: 'r:00000000000000d2', cameras: [cam1({ proxyId: PRX_C, tlsServername: 'cam1.charlie.internal', moveId: 'mv_0000000000000000MV5T' })] });
    const cam = (await lib()).getCamera(camKey(ALPHA, 'cam1'));
    expect(cam?.proxy).toMatchObject({ url: C_URL, token: own(PRX_C), proxyId: PRX_C });
    expect(await bound(own(PRX_C), C_URL)).toBe(true);
    expect(await bound(L, C_URL)).toBe(false);
  });
});

describe('file and shadow mode', () => {
  it('file mode: today\'s file, no key file needed, no pulls', async () => {
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'cam1', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'u', password: 'p' }]));
    await startConfig(FAST);
    expect(cams(fileAccount().id)).toEqual(['cam1']);
    expect(fake.configGets).toBe(0);
    expect(configStatus().mode).toBe('file');
  });

  it('shadow mode serves the file\'s fleet even when the snapshot differs', async () => {
    await enrolled();
    process.env.CONFIG_SOURCE = 'shadow';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ id: 'den', name: 'Den', host: '127.0.0.1:9', protocol: 'http', user: 'u', password: 'p' }]));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig(FAST);
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000a1');
    expect(fleetAccounts().map((a) => a.name)).toEqual(['home']);
    expect(cams(fileAccount().id)).toEqual(['den']);
    expect(membershipsOf('both@example.org')).toEqual([]); // ALLOWED_EMAILS still decides
  });

  it('shadow mode reports 0 differences when the file equals cams-admin\'s file account, else names them', async () => {
    await enrolled();
    process.env.CONFIG_SOURCE = 'shadow';
    process.env.CAMERAS_FILE = join(dir, 'cameras.json');
    const cam = { id: 'cam1', name: 'Alpha cam', host: '127.0.0.1:9', protocol: 'http', user: 'cams', password: 'p', proxy: { url: 'http://127.0.0.1:1/alpha', token: 'L'.repeat(40) } };
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([cam]));
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig(FAST);
    await expect.poll(() => fake.reports.at(-1)?.shadow).toEqual({ accountId: ALPHA, differences: 0, items: [] });
    expect(fake.reports.at(-1)?.mode).toBe('shadow');
    stopConfig();
    writeFileSync(process.env.CAMERAS_FILE, JSON.stringify([{ ...cam, host: '127.0.0.1:10' }]));
    await startConfig(FAST);
    await expect.poll(() => fake.reports.at(-1)?.shadow).toEqual({ accountId: ALPHA, differences: 1, items: ['cam1: host'] });
    expect(JSON.stringify(fake.reports)).not.toContain('127.0.0.1:10');
  });

  it('reports again every 10 min while nothing changes (cams-admin keeps reports in memory only, so it learns the mode again after its own restart)', async () => {
    await enrolled();
    process.env.CONFIG_SOURCE = 'shadow';
    let now = 1_800_000_000_000;
    fake.setSnapshot(twoAccountsSnapshot({ homeName: 'home' }));
    await startConfig({ ...FAST, now: () => now });
    await expect.poll(() => fake.reports.length).toBe(1);
    now += 9 * 60_000;
    await pullNow();
    // the last config pull (a token registration may land after it)
    expect(fake.requests.filter((q) => q.path.startsWith('/cams/v1/config')).at(-1)!.status).toBe(304);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.reports.length).toBe(1);
    now += 60_000 + 1;
    await pullNow();
    await expect.poll(() => fake.reports.length).toBe(2);
    expect(fake.reports.at(-1)?.mode).toBe('shadow');
  });

  it('CONFIG_SOURCE=bogus fails start naming CONFIG_SOURCE; shadow without a key file fails naming admin-enroll', async () => {
    process.env.CONFIG_SOURCE = 'bogus';
    await expect(startConfig(FAST)).rejects.toThrow(/CONFIG_SOURCE/);
    process.env.CONFIG_SOURCE = 'shadow';
    await expect(startConfig(FAST)).rejects.toThrow(/admin-enroll/);
    process.env.CONFIG_SOURCE = 'cams-admin';
    await expect(startConfig(FAST)).rejects.toThrow(/admin-enroll/);
  });
});

// Viewer tokens through the real pull (cams-admin design 2026-11-05 §9): a
// token in the pulled snapshot signs in; the next pull without it (a revoke
// in cams-admin) ends the session; the use goes into a report.
describe('viewer tokens through the pull', () => {
  const TOKEN = 'cav_PullTestFakeTokenNo001';
  const fp = 'sha256:' + createHash('sha256').update(`cams-viewer-token v1\n${TOKEN}`).digest('hex');
  const withToken = (revision: string, tokens: unknown[]) => {
    const s = twoAccountsSnapshot({ revision });
    (s.accounts as Record<string, unknown>[])[0].viewerTokens = tokens;
    return s;
  };

  it('signs in from the pulled snapshot, reports the use, and a pull without the token ends the session', async () => {
    await enrolled();
    fake.setSnapshot(withToken('r:00000000000000d1', [{ id: 'vtk_00000000000000000001', name: 'Tablet', fingerprint: fp, expiresAt: Date.now() + 86_400_000 }]));
    process.env.CONFIG_SOURCE = 'cams-admin';
    let t = Date.now();
    await startConfig({ ...FAST, now: () => t });
    await expect.poll(() => configStatus().appliedRevision).toBe('r:00000000000000d1');
    await expect.poll(() => fake.reports.length).toBeGreaterThan(0);
    t += 61_000; // a report may go again (at most one per 60 s)
    const post = (path: string, body: unknown) => request(createApp()).post(path).set('Origin', 'http://127.0.0.1').set('Host', '127.0.0.1').send(body as object);
    const signIn = await post('/auth/viewer-token', { token: TOKEN });
    expect(signIn.status).toBe(200);
    const cookie = (signIn.get('Set-Cookie') ?? []).find((c) => c.startsWith('session='))!.split(';')[0];
    const me = await request(createApp()).get('/api/me').set('Cookie', cookie);
    expect(me.body).toMatchObject({ via: 'viewer-token', name: 'Tablet', role: 'viewer', account: { id: ALPHA } });
    await expect.poll(() => fake.reports.some((r) => JSON.stringify(r.viewerTokens ?? []).includes('vtk_00000000000000000001')), { timeout: 3000 }).toBe(true);
    expect(JSON.stringify(fake.reports)).not.toContain(TOKEN);
    fake.setSnapshot(withToken('r:00000000000000d2', [])); // revoked in cams-admin
    await pullNow();
    expect((await request(createApp()).get('/api/me').set('Cookie', cookie)).status).toBe(401);
  });
});
