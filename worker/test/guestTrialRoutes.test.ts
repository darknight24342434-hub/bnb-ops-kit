import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGuestTrial, default as defaultTrialApp } from '../src/guest/trial';
import { authenticateTrial } from '../src/guest/trialAuth';
import { WorkflowD1 } from './workflowD1';
import type { GuestTrialEnv } from '../src/guest/trial';

const stores: WorkflowD1[] = [];
const trialOrigin = 'https://trial.example.test';
const inquiry = {
  schemaVersion: '1', type: 'booking_inquiry', propertyId: 'demo-property', stayPlanId: 'demo-whole',
  checkIn: '2090-01-02', checkOut: '2090-01-04', adults: 2, childrenAges: [5], extras: ['pet'], note: '路由測試',
};

function setupDb(withMarker = true) {
  const store = new WorkflowD1();
  stores.push(store);
  if (withMarker) {
    store.sqlite.exec("CREATE TABLE trial_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO trial_metadata VALUES ('purpose','bnb-owner-trial-v1');");
  } else {
    store.sqlite.exec('CREATE TABLE trial_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  }
  return store;
}

function env(db: D1Database, overrides: Partial<GuestTrialEnv> = {}): GuestTrialEnv {
  return {
    TRIAL_DB: db,
    TRIAL_ENABLED: 'true',
    TRIAL_ORIGIN: trialOrigin,
    TRIAL_ACCESS_ISSUER: 'https://trial.cloudflareaccess.com',
    TRIAL_ACCESS_AUD: 'trial-aud',
    TRIAL_ALLOWED_EMAILS: 'guest@example.com,owner@example.com',
    TRIAL_OWNER_EMAILS: 'owner@example.com',
    ...overrides,
  };
}

function injectedApp() {
  return createGuestTrial(async request => {
    const role = request.headers.get('x-test-identity');
    if (role === 'guest') return { actor: 'trial:guest-sub', email: 'guest@example.com', isOwner: false };
    if (role === 'owner') return { actor: 'trial:owner-sub', email: 'owner@example.com', isOwner: true };
    return null;
  });
}

function req(app: ReturnType<typeof createGuestTrial>, path: string, db: D1Database, init: RequestInit = {}, role?: 'guest' | 'owner') {
  const headers = new Headers(init.headers);
  if (role) headers.set('x-test-identity', role);
  return app.request(`${trialOrigin}${path}`, { ...init, headers }, env(db));
}

function postOptions(body: unknown, origin = trialOrigin): RequestInit {
  return { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe('guest owner trial routes', () => {
  it('stays closed by default without invoking authentication or touching storage', async () => {
    const verify = vi.fn(async () => null);
    const prepare = vi.fn();
    const app = createGuestTrial(verify as typeof authenticateTrial);
    const response = await app.request(`${trialOrigin}/`, {}, env({ prepare } as unknown as D1Database, { TRIAL_ENABLED: 'false' }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'trial_not_open' });
    expect(verify).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('requires the configured HTTPS origin and a verified identity; plain email headers do not authenticate', async () => {
    const store = setupDb();
    const app = createGuestTrial();
    expect((await app.request('http://trial.example.test/', {}, env(store.db))).status).toBe(403);
    expect((await app.request('https://attacker.example.test/', {}, env(store.db))).status).toBe(403);
    const plainEmail = await app.request(`${trialOrigin}/`, { headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.com' } }, env(store.db));
    expect(plainEmail.status).toBe(403);
    expect(((await plainEmail.json()) as { error: string }).error).toBe('trial_login_required');
  });

  it('blocks non-owners from owner pages and APIs, including writes', async () => {
    const store = setupDb();
    const app = injectedApp();
    expect((await req(app, '/test/owner', store.db, {}, 'guest')).status).toBe(403);
    expect((await req(app, '/test/owner/inquiries', store.db, {}, 'guest')).status).toBe(403);
    const write = await req(app, '/test/owner/inquiries/any-id/handle', store.db, postOptions({ reason: '測試' }), 'guest');
    expect(write.status).toBe(403);
    expect(((await write.json()) as { error: string }).error).toBe('owner_required');
  });

  it('rejects cross-origin POSTs and bodies larger than 16 KB', async () => {
    const store = setupDb();
    const app = injectedApp();
    expect((await req(app, '/guest/v1/requests', store.db, postOptions(inquiry, 'https://elsewhere.test'), 'guest')).status).toBe(403);
    const tooLarge = await req(app, '/guest/v1/requests', store.db, postOptions({ ...inquiry, note: 'x'.repeat(17000) }), 'guest');
    expect(tooLarge.status).toBe(413);
    expect(((await tooLarge.json()) as { error: string }).error).toBe('body_too_large');
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM guest_submissions').get()?.n).toBe(0);
  });

  it('persists one guest inquiry for duplicate keys, isolates receipts, and audits owner handling by trial actor', async () => {
    const store = setupDb();
    const app = injectedApp();
    const first = await req(app, '/guest/v1/requests', store.db, { ...postOptions(inquiry), headers: { ...postOptions(inquiry).headers as Record<string, string>, 'Idempotency-Key': 'trial-key-123456' } }, 'guest');
    const second = await req(app, '/guest/v1/requests', store.db, { ...postOptions(inquiry), headers: { ...postOptions(inquiry).headers as Record<string, string>, 'Idempotency-Key': 'trial-key-123456' } }, 'guest');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const saved = await first.json() as { request: { id: string } };
    expect((await second.json() as { request: { id: string } }).request.id).toBe(saved.request.id);
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM guest_submissions').get()?.n).toBe(1);

    const otherActor = createGuestTrial(async () => ({ actor: 'trial:other-sub', email: 'guest@example.com', isOwner: false }));
    expect((await req(otherActor, `/guest/v1/requests/${saved.request.id}`, store.db, {}, 'guest')).status).toBe(404);

    const handled = await req(app, `/test/owner/inquiries/${saved.request.id}/handle`, store.db, postOptions({ reason: '業主已查核' }), 'owner');
    expect(handled.status).toBe(200);
    expect(store.sqlite.prepare('SELECT actor,reason FROM guest_owner_audit').get()).toMatchObject({ actor: 'trial:owner-sub', reason: '業主已查核' });
    const receipt = await req(app, `/guest/v1/requests/${saved.request.id}`, store.db, {}, 'guest');
    expect((await receipt.json() as { request: { status: string } }).request.status).toBe('handled');
  });

  it('fails closed when the isolated trial database purpose marker is missing', async () => {
    const store = setupDb(false);
    const response = await req(injectedApp(), '/', store.db, {}, 'owner');
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toBe('trial_storage_required');
  });

  it('exports a separate app without production admin or LINE sender routes', () => {
    const paths = defaultTrialApp.routes.map(route => route.path);
    expect(paths).not.toContain('/admin');
    expect(paths).not.toContain('/line/webhook');
    expect(paths.some(path => path.startsWith('/admin/'))).toBe(false);
    expect(paths.some(path => path.startsWith('/line/'))).toBe(false);
  });
});
