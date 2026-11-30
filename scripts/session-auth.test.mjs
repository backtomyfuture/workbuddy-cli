import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accessShouldRenew,
  apiAuthHeaders,
  apiOrigin,
  clientUserAgent,
  enterpriseHost,
  isApiKeySession,
  mergeRefreshedAuth,
  renewBackoff,
  shouldRefreshAccessToken
} from '../bin/session-auth.mjs';

test('enterprise sign-in uses the host named by the token', () => {
  const session = {
    endpoint: 'https://www.workbuddy.cn',
    auth: { domain: 'acme.sso.copilot.tencent.com', accessToken: 'access' }
  };
  assert.equal(enterpriseHost(session.auth.domain), 'acme.sso.copilot.tencent.com');
  assert.equal(apiOrigin(session), 'https://acme.sso.copilot.tencent.com');
});

test('personal and iOA sign-ins stay on the saved endpoint', () => {
  assert.equal(enterpriseHost('www.workbuddy.cn'), null);
  assert.equal(enterpriseHost('tencent.sso.copilot.tencent.com'), null);
  assert.equal(apiOrigin({ endpoint: 'https://www.workbuddy.cn', auth: { domain: 'www.workbuddy.cn' } }), 'https://www.workbuddy.cn');
});

test('browser auth sends the account domain and enterprise ids', () => {
  const headers = apiAuthHeaders({
    auth: { accessToken: 'access', domain: 'acme.sso.copilot.tencent.com' },
    account: { uid: 'u1', enterpriseId: 'ent-1' }
  }, { accept: 'application/json' });
  assert.equal(headers.Authorization, 'Bearer access');
  assert.equal(headers['X-Domain'], 'acme.sso.copilot.tencent.com');
  assert.equal(headers['X-Enterprise-Id'], 'ent-1');
  assert.equal(headers['X-Tenant-Id'], 'ent-1');
  assert.equal(headers['User-Agent'], 'WorkBuddy/5.9.3 WorkBuddy/5.9.3 CLI/2.165.0');
  assert.equal(headers['X-IDE-Name'], undefined);
});

test('an API key is sent as the caller key and is not refreshed', () => {
  const session = {
    auth: { source: 'api-key', accessToken: 'ck_example_key_12345678' },
    account: { uid: 'anonymous_12345678' }
  };
  assert.equal(isApiKeySession(session), true);
  const headers = apiAuthHeaders(session);
  assert.equal(headers['X-API-Key'], 'ck_example_key_12345678');
  assert.equal(headers['X-User-Id'], 'anonymous_12345678');
  assert.equal(headers['X-Domain'], undefined);
  assert.equal(headers['User-Agent'], clientUserAgent());
  const previous = process.env.WORKBUDDY_USER_AGENT;
  process.env.WORKBUDDY_USER_AGENT = 'WorkBuddy/9.9.9 WorkBuddy/9.9.9 CLI/9.9.9';
  try {
    assert.equal(clientUserAgent(), 'WorkBuddy/9.9.9 WorkBuddy/9.9.9 CLI/9.9.9');
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_USER_AGENT;
    else process.env.WORKBUDDY_USER_AGENT = previous;
  }
  assert.equal(shouldRefreshAccessToken(401, '', '{"code":14018,"msg":"credits"}'), false);
});

test('a day-old browser sign-in renews, an API key does not', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const browser = {
    auth: {
      refreshToken: 'refresh',
      accessToken: 'access',
      expiresAt: now + 20 * day,
      refreshExpiresAt: now + 21 * day,
      lastRefreshTime: now - day - 1000
    }
  };
  assert.equal(accessShouldRenew(browser, now), true);
  assert.equal(accessShouldRenew({
    ...browser,
    auth: { ...browser.auth, lastRefreshTime: now - 1000 }
  }, now), false);
  assert.equal(accessShouldRenew({
    auth: { source: 'api-key', accessToken: 'ck_example', refreshToken: 'nope', lastRefreshTime: 0 }
  }, now), false);
});

test('token expiry refreshes, a named product error does not', () => {
  assert.equal(shouldRefreshAccessToken(401, 'Bearer error="invalid_token"', ''), true);
  assert.equal(shouldRefreshAccessToken(401, '', ''), true);
  assert.equal(shouldRefreshAccessToken(401, '', '{"code":11128,"msg":"refused"}'), false);
  assert.equal(shouldRefreshAccessToken(403, '', ''), false);
});

const jwt = claims => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

test('a token renews a day after it was issued; a failed early renewal waits', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 10, 28);
  const auth = { refreshToken: 'refresh', lastRefreshTime: now - 1000, expiresAt: now + 20 * day };
  const young = { ...auth, accessToken: jwt({ iat: (now - 3600e3) / 1000, exp: (now + 20 * day) / 1000 }) };
  assert.equal(accessShouldRenew({ auth: young }, now), false);
  // the token's own iat wins over a recent local lastRefreshTime
  const old = { ...auth, accessToken: jwt({ iat: (now - day - 1000) / 1000, exp: (now + 20 * day) / 1000 }) };
  assert.equal(accessShouldRenew({ auth: old }, now), true);
  const waiting = { ...old, ...renewBackoff(old, now) };
  assert.equal(accessShouldRenew({ auth: waiting }, now + 30e3), false);
  assert.equal(accessShouldRenew({ auth: waiting }, now + 61e3), true);
  assert.equal(accessShouldRenew({ auth: { ...waiting, expiresAt: now + 30e3 } }, now + 1000), true, 'expiry beats the wait');
  assert.equal(renewBackoff(waiting, now).renewRetryAt, now + 120e3);
});

test('a refresh answer keeps what it leaves out and dates a new refresh token by its claims', () => {
  const now = Date.UTC(2026, 10, 28);
  const previous = { accessToken: 'old', refreshToken: 'keep', domain: 'www.workbuddy.cn', refreshExpiresAt: now + 5000, renewFailures: 3, renewRetryAt: now + 1 };
  const kept = mergeRefreshedAuth(previous, { accessToken: jwt({ iat: now / 1000, exp: now / 1000 + 3600 }) }, now);
  assert.equal(kept.refreshToken, 'keep');
  assert.equal(kept.domain, 'www.workbuddy.cn');
  assert.equal(kept.refreshExpiresAt, now + 5000);
  assert.equal(kept.expiresAt, now + 3600e3);
  assert.equal(kept.renewFailures, undefined);
  assert.equal(kept.renewRetryAt, undefined);
  const rotated = mergeRefreshedAuth(previous, { accessToken: 'new', refreshToken: jwt({ exp: now / 1000 + 86400 }), expiresIn: 60 }, now);
  assert.equal(rotated.refreshExpiresAt, now + 86400e3);
  assert.equal(rotated.expiresAt, now + 60e3);
  const opaque = mergeRefreshedAuth(previous, { accessToken: 'new', refreshToken: 'opaque' }, now);
  assert.equal(opaque.refreshExpiresAt, undefined);
});
