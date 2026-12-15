import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface TrialAuthConfig {
  TRIAL_ACCESS_ISSUER?: string;
  TRIAL_ACCESS_AUD?: string;
  TRIAL_ALLOWED_EMAILS?: string;
  TRIAL_OWNER_EMAILS?: string;
}

export type TrialIdentity = { actor: string; email: string; isOwner: boolean };

// Keep the cache bounded because issuer values come from deployment config.
const verifierCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const MAX_CACHED_VERIFIERS = 16;

function parseIssuer(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) return null;
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+cloudflareaccess\.com$/i.test(url.hostname)) return null;
    // Only accept the canonical issuer origin, with no hidden path/query/port.
    if (value !== url.origin && value !== `${url.origin}/`) return null;
    return url;
  } catch {
    return null;
  }
}

function emails(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean));
}

function verifierFor(issuer: URL): ReturnType<typeof createRemoteJWKSet> {
  const key = issuer.origin;
  const cached = verifierCache.get(key);
  if (cached) {
    verifierCache.delete(key);
    verifierCache.set(key, cached);
    return cached;
  }
  const verifier = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
  verifierCache.set(key, verifier);
  if (verifierCache.size > MAX_CACHED_VERIFIERS) verifierCache.delete(verifierCache.keys().next().value!);
  return verifier;
}

export async function authenticateTrial(request: Request, config: TrialAuthConfig): Promise<TrialIdentity | null> {
  const issuer = parseIssuer(config.TRIAL_ACCESS_ISSUER);
  const audience = config.TRIAL_ACCESS_AUD?.trim();
  const allowed = emails(config.TRIAL_ALLOWED_EMAILS);
  if (!issuer || !audience || allowed.size === 0) return null;

  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, verifierFor(issuer), {
      issuer: config.TRIAL_ACCESS_ISSUER!.replace(/\/$/, ''),
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'email'],
    });
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.iat !== 'number' || payload.iat > now || typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
    if (typeof payload.email !== 'string' || payload.email.length === 0 || payload.email.length > 320) return null;
    const email = payload.email.trim().toLowerCase();
    if (!allowed.has(email)) return null;
    const isOwner = emails(config.TRIAL_OWNER_EMAILS).has(email);
    return { actor: `trial:${payload.sub}`, email, isOwner };
  } catch {
    // Authentication failures intentionally reveal neither token details nor identity data.
    return null;
  }
}
