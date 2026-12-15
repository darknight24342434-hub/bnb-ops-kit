import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { authenticateTrial, type TrialAuthConfig, type TrialIdentity } from './trialAuth';
import { guestFormHtml } from './page';
import { guestOwnerHtml } from './pilot';
import { trialHomeHtml } from './trialHome';
import { GuestError, pilotCatalog } from './validation';
import { findSubmission, handleGuestInquiry, listGuestInquiries, receipt, submitBookingInquiry } from './service';

export interface GuestTrialEnv extends TrialAuthConfig {
  TRIAL_DB: D1Database;
  TRIAL_ENABLED?: string;
  TRIAL_ORIGIN?: string;
}
type TrialApp = { Bindings: GuestTrialEnv; Variables: { identity: TrialIdentity } };
const backLink = '<nav style="max-width:680px;margin:16px auto;padding:0 16px"><a href="/">← 回試用首頁</a></nav>';
const guestHtml = guestFormHtml.replace('<main>', backLink + '<main>');
const ownerHtml = guestOwnerHtml.replace('僅供本機測試', '業主專用試用環境').replace('<main>', '<main><p><a href="/">← 回試用首頁</a></p>');

/** Separate entry point: never mounts production admin, webhook, model or LINE sender routes. */
export function createGuestTrial(verify: typeof authenticateTrial = authenticateTrial) {
  const app = new Hono<TrialApp>();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    c.header('Strict-Transport-Security', 'max-age=31536000');
    c.header('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if (c.env.TRIAL_ENABLED !== 'true') return c.json({ ok: false, error: 'trial_not_open', message: '試用站準備中，尚未開放登入。' }, 503);
    const url = new URL(c.req.url);
    if (url.protocol !== 'https:' || url.origin !== c.env.TRIAL_ORIGIN) return c.json({ ok: false, error: 'trial_origin_required' }, 403);
    const identity = await verify(c.req.raw, c.env);
    if (!identity) return c.json({ ok: false, error: 'trial_login_required', message: '請使用獲准的信箱登入試用站。' }, 403);
    c.set('identity', identity);
    if (c.req.path.startsWith('/test/owner') && !identity.isOwner) return c.json({ ok: false, error: 'owner_required' }, 403);
    // Prevent an accidental production DB binding from exposing or changing real inquiries.
    const marker = await c.env.TRIAL_DB.prepare("SELECT value FROM trial_metadata WHERE key='purpose'").first<{ value: string }>();
    if (marker?.value !== 'bnb-owner-trial-v1') return c.json({ ok: false, error: 'trial_storage_required' }, 503);
    if (!['GET', 'HEAD'].includes(c.req.method)) {
      if (c.req.method !== 'POST') return c.json({ ok: false, error: 'method_not_allowed' }, 405);
      if (c.req.header('origin') !== url.origin || c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return c.json({ ok: false, error: 'same_origin_required' }, 403);
      }
    }
    await next();
  });
  app.use('*', bodyLimit({ maxSize: 16000, onError: c => c.json({ ok: false, error: 'body_too_large' }, 413) }));
  app.onError((error, c) => error instanceof GuestError
    ? c.json({ ok: false, error: error.code, fields: error.fields }, error.status)
    : c.json({ ok: false, error: 'trial_temporarily_unavailable' }, 503));
  const body = async (request: { json(): Promise<unknown> }) => {
    try { return await request.json(); } catch { throw new GuestError('invalid_json', 400); }
  };
  app.get('/', c => c.html(trialHomeHtml(c.get('identity').isOwner)));
  app.get('/guest', c => c.html(guestHtml));
  app.get('/guest/v1/catalog', c => c.json({ ok: true, catalog: pilotCatalog }));
  app.post('/guest/v1/requests', async c => c.json({ ok: true, request: await submitBookingInquiry(c.env.TRIAL_DB, c.get('identity').actor, c.req.header('Idempotency-Key') ?? '', await body(c.req)) }));
  for (const [path, byKey] of [['/guest/v1/requests/:id', false], ['/guest/v1/submissions/:id', true]] as const) {
    app.get(path, async c => {
      const row = await findSubmission(c.env.TRIAL_DB, c.get('identity').actor, c.req.param('id'), byKey);
      if (!row) throw new GuestError('request_not_found', 404);
      return c.json({ ok: true, request: receipt(row) });
    });
  }
  app.get('/test/health', c => c.json({ ok: true, service: 'bnb-owner-trial', testMode: true, sendsLine: false }));
  app.get('/test/owner', c => c.html(ownerHtml));
  app.get('/test/owner/inquiries', async c => c.json({ ok: true, requests: await listGuestInquiries(c.env.TRIAL_DB) }));
  app.post('/test/owner/inquiries/:id/handle', async c => {
    const input = await body(c.req) as { reason?: unknown };
    if (!input || typeof input.reason !== 'string') throw new GuestError('reason_required', 422);
    const ok = await handleGuestInquiry(c.env.TRIAL_DB, c.req.param('id'), input.reason, c.get('identity').actor);
    return c.json({ ok }, ok ? 200 : 409);
  });
  return app;
}

export default createGuestTrial();
