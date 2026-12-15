import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { authenticateTrial, type TrialAuthConfig } from '../src/guest/trialAuth';

const issuer = 'https://trial-auth-tests.cloudflareaccess.com';
const audience = 'trial-audience';
const now = Math.floor(Date.now() / 1000);
const kid = 'test-key';
let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicJwk = { ...await exportJWK(pair.publicKey), kid, use: 'sig', alg: 'RS256' };
});

afterEach(() => vi.unstubAllGlobals());

function config(overrides: Partial<TrialAuthConfig> = {}): TrialAuthConfig {
  return {
    TRIAL_ACCESS_ISSUER: issuer,
    TRIAL_ACCESS_AUD: audience,
    TRIAL_ALLOWED_EMAILS: 'owner@example.com, guest@example.com',
    TRIAL_OWNER_EMAILS: 'owner@example.com',
    ...overrides,
  };
}

async function token(claims: {
  iss?: string; aud?: string; email?: unknown;
  sub?: string; iat?: number; exp?: number;
} = {}) {
  const { iss = issuer, aud = audience, email = 'guest@example.com',
    sub = 'stable-subject', iat = now, exp = now + 300 } = claims;
  return new SignJWT({ email })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(iss).setAudience(aud as string).setSubject(sub).setIssuedAt(iat).setExpirationTime(exp)
    .sign(privateKey);
}

function stubJwks() {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    expect(String(input)).toBe(`${issuer}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

async function authenticate(signed: string, cfg = config()) {
  return authenticateTrial(new Request('https://service.example/guest', { headers: { 'Cf-Access-Jwt-Assertion': signed } }), cfg);
}

describe('trial Access authentication', () => {
  it('accepts a signed allowed identity and assigns owner role only from the separate owner list', async () => {
    stubJwks();
    const guest = await authenticate(await token());
    expect(guest).toEqual({ actor: 'trial:stable-subject', email: 'guest@example.com', isOwner: false });
    const owner = await authenticate(await token({ email: 'OWNER@example.com', sub: 'owner-sub' }));
    expect(owner).toEqual({ actor: 'trial:owner-sub', email: 'owner@example.com', isOwner: true });
    const allowedButNotOwner = await authenticate(await token({ email: 'owner@example.com' }), config({ TRIAL_OWNER_EMAILS: 'other@example.com' }));
    expect(allowedButNotOwner?.isOwner).toBe(false);
  });

  it('rejects missing JWT and plain email headers', async () => {
    expect(await authenticateTrial(new Request('https://service.example', { headers: { 'Cf-Access-Authenticated-User-Email': 'guest@example.com' } }), config())).toBeNull();
  });

  it('rejects forged signatures and tokens without verified, allowed email claims', async () => {
    stubJwks();
    const attacker = await generateKeyPair('RS256');
    const forged = await new SignJWT({ email: 'guest@example.com' }).setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer).setAudience(audience).setSubject('forged').setIssuedAt(now).setExpirationTime(now + 300).sign(attacker.privateKey);
    expect(await authenticate(forged)).toBeNull();
    expect(await authenticate(await token({ email: 'outside@example.com' }))).toBeNull();
    const missingEmail = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer).setAudience(audience).setSubject('without-email').setIssuedAt(now).setExpirationTime(now + 300).sign(privateKey);
    expect(await authenticate(missingEmail)).toBeNull();
  });

  it('rejects expired and future-issued tokens', async () => {
    stubJwks();
    expect(await authenticate(await token({ iat: now - 600, exp: now - 1 }))).toBeNull();
    expect(await authenticate(await token({ iat: now + 60, exp: now + 300 }))).toBeNull();
  });

  it('rejects issuer and audience mismatches and malformed issuer configuration', async () => {
    stubJwks();
    expect(await authenticate(await token({ iss: 'https://attacker.cloudflareaccess.com' }))).toBeNull();
    expect(await authenticate(await token({ aud: 'other-audience' }))).toBeNull();
    for (const bad of [
      'http://trial-auth-tests.cloudflareaccess.com',
      'https://trial-auth-tests.cloudflareaccess.com.evil.test',
      'https://user@trial-auth-tests.cloudflareaccess.com',
      'https://trial-auth-tests.cloudflareaccess.com:443',
      'https://trial-auth-tests.cloudflareaccess.com/path',
      'https://cloudflareaccess.com',
    ]) expect(await authenticate(await token(), config({ TRIAL_ACCESS_ISSUER: bad }))).toBeNull();
    expect(await authenticate(await token(), config({ TRIAL_ACCESS_AUD: '' }))).toBeNull();
    expect(await authenticate(await token(), config({ TRIAL_ALLOWED_EMAILS: '' }))).toBeNull();
  });

  it('requires owners to remain on the allowed list', async () => {
    stubJwks();
    expect(await authenticate(await token({ email: 'owner@example.com' }), config({ TRIAL_ALLOWED_EMAILS: 'guest@example.com' }))).toBeNull();
  });
});
