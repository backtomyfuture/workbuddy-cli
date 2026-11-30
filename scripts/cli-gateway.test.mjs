// Runs the CLI against a local stand-in for WorkBuddy's gateway, so the
// refresh lock, check-in, usage, and chat retries are checked end to end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'workbuddy.mjs');
const DAY = 86400e3;
const jwt = claims => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const ok = data => ({ status: 200, body: { code: 0, msg: 'OK', data } });
const sse = chunks => chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';

async function gateway(routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', part => parts.push(part)).on('end', async () => {
      let raw = Buffer.concat(parts);
      const gzipped = req.headers['content-encoding'] === 'gzip';
      if (gzipped) raw = gunzipSync(raw);
      let body = null;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {}
      const call = { path: req.url.split('?')[0], headers: req.headers, body, gzipped };
      calls.push(call);
      const route = routes[call.path];
      const out = route ? await route(call, calls) : { status: 404, body: {} };
      res.writeHead(out.status, { 'content-type': out.sse ? 'text/event-stream' : 'application/json', ...(out.headers || {}) });
      res.end(out.sse ?? (typeof out.body === 'string' ? out.body : JSON.stringify(out.body)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { calls, origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const made = [];
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function home(origin, auth) {
  const dir = tempDir('wb-cli-test-');
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ endpoint: origin, auth: { domain: 'www.workbuddy.cn', ...auth }, account: { uid: 'u1' } }));
  return dir;
}

const readAuth = dir => JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8')).auth;

function run(dir, args, cwd = dir) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, WORKBUDDY_CLI_HOME: dir } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', part => (stdout += part));
    child.stderr.on('data', part => (stderr += part));
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

const config = () => ok({ models: [{ id: 'm1', name: 'M1', supportsToolCall: true }], agents: [{ name: 'cli', models: ['m1'] }] });
const fresh = (now = Date.now()) => ({ accessToken: jwt({ iat: now / 1000 - 60, exp: now / 1000 + 20 * 86400 }), refreshToken: 'r1', expiresAt: now + 20 * DAY });

test('processes that find the token expiring spend the refresh token once', async () => {
  const now = Date.now();
  const gw = await gateway({
    '/v2/plugin/auth/token/refresh': () => new Promise(resolve => setTimeout(() => resolve(ok({ accessToken: jwt({ iat: Date.now() / 1000, exp: Date.now() / 1000 + 28 * 86400 }) })), 300)),
    '/v3/config': config
  });
  try {
    const dir = home(gw.origin, { accessToken: jwt({ iat: now / 1000 - 27 * 86400, exp: now / 1000 + 30 }), refreshToken: 'r1', expiresAt: now + 30e3 });
    const results = await Promise.all([1, 2, 3].map(() => run(dir, ['models', '--json'])));
    for (const result of results) assert.match(result.stdout, /"m1"/);
    assert.equal(gw.calls.filter(call => call.path === '/v2/plugin/auth/token/refresh').length, 1);
    assert.equal(readAuth(dir).refreshToken, 'r1', 'an answer without a refresh token keeps the old one');
    assert.equal(fs.existsSync(path.join(dir, 'auth.json.lock')), false);
  } finally {
    gw.close();
  }
});

test('a failed early refresh keeps the token and waits before trying again', async () => {
  const now = Date.now();
  const gw = await gateway({
    '/v2/plugin/auth/token/refresh': () => ({ status: 500, body: { code: 500, msg: 'boom' } }),
    '/v3/config': config
  });
  try {
    const dir = home(gw.origin, { accessToken: jwt({ iat: now / 1000 - 2 * 86400, exp: now / 1000 + 20 * 86400 }), refreshToken: 'r1', expiresAt: now + 20 * DAY });
    assert.match((await run(dir, ['models', '--json'])).stdout, /"m1"/);
    assert.equal(readAuth(dir).renewFailures, 1);
    assert.ok(readAuth(dir).renewRetryAt > now);
    assert.match((await run(dir, ['models', '--json'])).stdout, /"m1"/);
    assert.equal(gw.calls.filter(call => call.path === '/v2/plugin/auth/token/refresh').length, 1);
  } finally {
    gw.close();
  }
});

test('a refresh that hands back the same stale token does not refresh on every call', async () => {
  const now = Date.now();
  const stale = jwt({ iat: now / 1000 - 2 * 86400, exp: now / 1000 + 20 * 86400 });
  const gw = await gateway({
    '/v2/plugin/auth/token/refresh': () => ok({ accessToken: stale }),
    '/v3/config': config
  });
  try {
    const dir = home(gw.origin, { accessToken: stale, refreshToken: 'r1', expiresAt: now + 20 * DAY });
    await run(dir, ['models', '--json']);
    await run(dir, ['models', '--json']);
    assert.equal(gw.calls.filter(call => call.path === '/v2/plugin/auth/token/refresh').length, 1);
  } finally {
    gw.close();
  }
});

test('a bare 401 on the check-in claim is the desktop-only case, without a refresh', async () => {
  const gw = await gateway({
    '/v2/plugin/auth/token/refresh': () => ok({ accessToken: 'never' }),
    '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, today_checked_in: false, daily_credit: 100 }),
    '/v2/billing/meter/daily-checkin': () => ({ status: 401, body: '' }),
    '/billing/meter/get-user-resource-summary': () => ok({ Packages: [] })
  });
  try {
    const dir = home(gw.origin, fresh());
    const result = await run(dir, ['checkin', '--json']);
    assert.equal(JSON.parse(result.stdout).data.outcome, 'ineligible');
    assert.equal(gw.calls.some(call => call.path === '/v2/plugin/auth/token/refresh'), false);
    assert.equal(gw.calls.at(-1).path, '/billing/meter/get-user-resource-summary');
  } finally {
    gw.close();
  }
});

test('usage reads a summary that lists only packages, and a prepaid balance', async () => {
  const gw = await gateway({
    '/billing/meter/get-user-resource-summary': () => ok({
      IsPaidUser: true,
      Packages: [
        { PackageCode: 'p1', CycleTotalCapacity: '1000', CycleUsedCapacity: '250', CycleRemainCapacity: '750' },
        { PackageCode: 'p2', CycleTotalCapacity: '', CycleRemainCapacity: '40' }
      ]
    }),
    '/v2/billing/meter/checkin-activity-status': () => ok({ active: false })
  });
  try {
    const dir = home(gw.origin, fresh());
    const usage = JSON.parse((await run(dir, ['usage', '--json'])).stdout).data;
    assert.equal(usage.plan, 'Pro');
    assert.deepEqual(usage.groups.map(group => [group.kind, group.used, group.total, group.remain]), [['package', 250, 1000, 750], ['prepaid', 0, 0, 40]]);
    assert.equal(usage.remaining, 790);
  } finally {
    gw.close();
  }
});

test('a refused thinking signature is dropped from the retry and from the saved chat', async () => {
  let rejectGzip = false;
  const gw = await gateway({
    '/v3/config': config,
    '/v2/chat/completions': call => {
      if (rejectGzip && call.gzipped) return { status: 400, body: { code: 400, msg: "invalid character '\\x1f' looking for beginning of value" } };
      const signed = call.body.messages.some(message => message.extra_fields);
      if (signed && call.body.messages.at(-1).content.startsWith('second')) {
        return { status: 400, body: { error: { code: '400001', internal_code: '11159', message: 'Invalid `signature` in `thinking` block' } } };
      }
      return {
        status: 200,
        sse: sse([
          { choices: [{ index: 0, delta: { reasoning_content: 'r', extra_fields: { reasoning_detail: { content_signature: 'sig' } } } }] },
          { choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }] }
        ])
      };
    }
  });
  try {
    const dir = home(gw.origin, fresh());
    const cwd = tempDir('wb-cli-cwd-');
    assert.equal((await run(dir, ['-m', 'm1', 'first'], cwd)).code, 0);
    const chats = () => gw.calls.filter(call => call.path === '/v2/chat/completions');
    assert.equal(chats()[0].headers['x-ide-name'], 'WorkBuddy');
    assert.equal(chats()[0].headers['x-product'], 'SaaS');

    rejectGzip = true;
    const before = chats().length;
    const second = await run(dir, ['-c', `second ${'x'.repeat(10000)}`], cwd);
    assert.equal(second.code, 0, second.stderr);
    const tries = chats().slice(before);
    assert.deepEqual(tries.map(call => [call.gzipped, call.body.messages.some(message => message.extra_fields)]), [[true, true], [false, true], [false, false]]);

    const [saved] = fs.readdirSync(path.join(dir, 'sessions'));
    const messages = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', saved), 'utf8')).messages;
    const assistants = messages.filter(message => message.role === 'assistant');
    assert.deepEqual(assistants.map(message => Boolean(message.extra_fields)), [false, true], 'the refused signature is gone; the new reply keeps its own');
  } finally {
    gw.close();
  }
});
