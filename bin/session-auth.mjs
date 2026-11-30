// Account routing for a logged-in WorkBuddy session.
// Enterprise hosts come from the sign-in itself. The User-Agent is the one
// WorkBuddy's own CLI sends: copilot.tencent.com answers 10085 to anything else.

export const CLIENT_APP_VERSION = '5.9.3';
const CLIENT_CLI_VERSION = '2.165.0';

// WorkBuddy/<app> <appName>/<app> CLI/<cli>, read from WorkBuddy 5.9.3.
// WORKBUDDY_USER_AGENT replaces the whole value when a newer build is required.
export function clientUserAgent() {
  const override = process.env.WORKBUDDY_USER_AGENT?.trim();
  if (override) return override;
  const app = CLIENT_APP_VERSION;
  return `WorkBuddy/${app} WorkBuddy/${app} CLI/${CLIENT_CLI_VERSION}`;
}

const DEFAULT_ENDPOINT = 'https://www.workbuddy.cn';

const ENTERPRISE_HOST = /^(?:[a-z0-9-]+\.sso\.copilot\.tencent\.com|[a-z0-9-]+\.copilot\.qq\.com|[a-z0-9-]+\.sso\.codebuddy\.cn)$/i;
const IOA_HOSTS = new Set([
  'tencent.sso.copilot.tencent.com',
  'tencent.sso.codebuddy.cn'
]);

export function enterpriseHost(domain) {
  const host = String(domain || '').trim().toLowerCase();
  if (!host || IOA_HOSTS.has(host) || !ENTERPRISE_HOST.test(host)) return null;
  return host;
}

export function apiOrigin(session, fallback = DEFAULT_ENDPOINT) {
  const host = enterpriseHost(session?.auth?.domain);
  if (host) return `https://${host}`;
  return String(session?.endpoint || fallback).replace(/\/+$/, '');
}

export function isApiKeySession(session) {
  return session?.auth?.source === 'api-key';
}

const SDK_VERSION = '6.25.0';
const SDK_NODE = 'v22.21.1';
const SDK_OS = { darwin: 'MacOS', win32: 'Windows', linux: 'Linux', freebsd: 'FreeBSD', openbsd: 'OpenBSD', android: 'Android' };
const SDK_ARCH = { x64: 'x64', arm64: 'arm64', arm: 'arm', ia32: 'x32', x32: 'x32' };

// What the desktop CLI adds to a model request. The X-IDE / X-Agent group is
// what WorkBuddy's usage list shows as the client (使用端); the X-Stainless
// group comes from the OpenAI SDK the CLI sends through (openai 6.25.0 on
// Electron 37's Node, 1200s timeout, no retries).
export function chatClientHeaders() {
  return {
    'X-Requested-With': 'XMLHttpRequest',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': CLIENT_APP_VERSION,
    'X-Agent-Type': 'main',
    'X-Agent-Runtime': 'local-agent',
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': SDK_VERSION,
    'X-Stainless-OS': SDK_OS[process.platform] ?? `Other:${process.platform}`,
    'X-Stainless-Arch': SDK_ARCH[process.arch] ?? `other:${process.arch}`,
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': SDK_NODE
  };
}

export function apiAuthHeaders(session, { accept } = {}) {
  const headers = { 'User-Agent': clientUserAgent() };
  if (accept) headers.Accept = accept;
  const token = session?.auth?.accessToken;
  if (!token) return headers;
  headers.Authorization = `Bearer ${token}`;
  headers['X-Product'] = 'SaaS';
  headers['X-IDE-Type'] = 'WorkBuddy';
  if (isApiKeySession(session)) {
    headers['X-API-Key'] = token;
    headers['X-User-Id'] = session.account?.uid || `anonymous_${token.slice(-8)}`;
    return headers;
  }
  if (session.auth?.domain) headers['X-Domain'] = session.auth.domain;
  if (session.account?.uid) headers['X-User-Id'] = session.account.uid;
  if (session.account?.enterpriseId) {
    headers['X-Enterprise-Id'] = session.account.enterpriseId;
    headers['X-Tenant-Id'] = session.account.enterpriseId;
  }
  return headers;
}

const RENEW_AGE_MS = 24 * 60 * 60 * 1000;
const RENEW_LEAD_MS = 60 * 1000;
const RETRY_MS = 60 * 1000;
const RETRY_MOST_MS = 30 * 60 * 1000;

// A WorkBuddy token is an RS256 JWT. null when it is not one.
export function tokenClaims(token) {
  const segment = String(token ?? '').split('.')[1];
  if (!segment) return null;
  try {
    const claims = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

function issuedAt(auth) {
  const iat = Number(tokenClaims(auth?.accessToken)?.iat);
  if (iat > 0) return iat * 1000;
  return typeof auth?.lastRefreshTime === 'number' ? auth.lastRefreshTime : null;
}

// Refresh shortly before the access token ends. Like the desktop app, which
// renews on every start, also refresh once the token is a day old (by its own
// iat): each refresh hands out a new 30-day refresh token, so a sign-in in
// use never lapses. An early refresh that failed waits renewRetryAt. A
// refresh token that is itself about to end is left alone.
export function accessShouldRenew(session, now = Date.now()) {
  const auth = session?.auth;
  if (!auth?.refreshToken || isApiKeySession(session)) return false;
  if (auth.refreshExpiresAt && now >= auth.refreshExpiresAt - RENEW_LEAD_MS) return false;
  if (auth.expiresAt && now >= auth.expiresAt - RENEW_LEAD_MS) return true;
  if (auth.renewRetryAt && now < auth.renewRetryAt) return false;
  const issued = issuedAt(auth);
  return issued === null || now - issued >= RENEW_AGE_MS;
}

// The wait after an early refresh fails: a minute, doubled per failure in a
// row, at most half an hour. The current token keeps working meanwhile.
export function renewBackoff(auth, now = Date.now()) {
  const failures = (Number(auth?.renewFailures) || 0) + 1;
  return { renewFailures: failures, renewRetryAt: now + Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MOST_MS) };
}

// A refresh answer over the previous sign-in. Fields the answer leaves out
// keep their old value, except a new refresh token's end: that comes from
// the token's own claims, never from the old token.
export function mergeRefreshedAuth(previous, got, now = Date.now()) {
  const next = { ...(previous || {}), accessToken: got.accessToken, lastRefreshTime: now };
  delete next.renewFailures;
  delete next.renewRetryAt;
  if (got.refreshToken) next.refreshToken = got.refreshToken;
  if (got.tokenType) next.tokenType = got.tokenType;
  if (got.domain) next.domain = got.domain;
  const accessExp = Number(tokenClaims(got.accessToken)?.exp);
  if (got.expiresAt > 0) next.expiresAt = got.expiresAt;
  else if (got.expiresIn > 0) next.expiresAt = now + got.expiresIn * 1000;
  else if (accessExp > 0) next.expiresAt = accessExp * 1000;
  else delete next.expiresAt;
  if (got.refreshExpiresAt > 0) next.refreshExpiresAt = got.refreshExpiresAt;
  else if (got.refreshExpiresIn > 0) next.refreshExpiresAt = now + got.refreshExpiresIn * 1000;
  else if (got.refreshToken) {
    const exp = Number(tokenClaims(got.refreshToken)?.exp);
    if (exp > 0) next.refreshExpiresAt = exp * 1000;
    else delete next.refreshExpiresAt;
  }
  return next;
}

// A 401 refreshes the access token only when the body does not name some
// other product error. One refresh is shared by the caller.
export function shouldRefreshAccessToken(status, wwwAuthenticate, raw) {
  if (status !== 401) return false;
  if (/invalid_token/i.test(wwwAuthenticate || '')) return true;
  const text = String(raw || '');
  if (/invalid_token/i.test(text)) return true;
  if (!text.trim()) return true;
  let code;
  try {
    const body = JSON.parse(text);
    code = body?.code ?? body?.error?.code;
  } catch {
    return true;
  }
  if (code === undefined || code === null || code === '') return true;
  return Number(code) === 401;
}
