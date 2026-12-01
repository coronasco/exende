// End-to-end: spawn the MCP server over stdio against a local mock of the Exende APIs.
// The mock issues real x402 v2 challenges and cryptographically verifies every payment.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { hashTypedData } from '../src/crypto/eip712.js';
import { recoverAddress } from '../src/crypto/secp256k1.js';
import { createWallet } from '../src/crypto/wallet.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const WALLET = createWallet(PRIVATE_KEY).address;
const PAY_TO = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const PRICES = {
  'GET /v1/jobs/search': 20000,
  'GET /v1/jobs/company': 50000,
  'GET /v1/jobs/signals': 90000,
  'GET /v1/jobs/report': 250000,
  'POST /v1/callbacks': 10000,
  'POST /v1/retries': 20000,
  'POST /v1/resolve': 10000,
  'POST /v1/inboxes': 20000,
};

const usedNonces = new Set();
const settled = [];
let resolvePolls = 0;

function json(status, body, headers = {}) {
  return { status, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

function verifyPayment(header, key, url) {
  const p = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  if (p.x402Version !== 2) return 'bad version';
  const a = p.accepted;
  if (a.scheme !== 'exact' || a.network !== 'eip155:8453' || a.asset !== USDC || a.payTo !== PAY_TO) return 'bad accepted';
  if (a.amount !== String(PRICES[key])) return 'bad amount';
  const auth = p.payload.authorization;
  if (auth.to !== PAY_TO || auth.value !== String(PRICES[key])) return 'bad authorization';
  const now = Math.floor(Date.now() / 1000);
  if (!(Number(auth.validAfter) <= now && Number(auth.validBefore) > now)) return 'bad validity window';
  if (!/^0x[0-9a-f]{64}$/.test(auth.nonce)) return 'bad nonce';
  const digest = hashTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: auth,
  });
  if (recoverAddress(digest, p.payload.signature) !== auth.from) return 'signature does not match from';
  if (auth.from !== WALLET) return 'unexpected payer';
  if (p.resource?.url !== url) return 'resource not echoed';
  if (!p.extensions?.bazaar) return 'extensions not echoed';
  if (key === 'POST /v1/retries' || key === 'POST /v1/resolve') {
    const id = p.extensions?.['payment-identifier']?.info?.id;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id || '')) return 'PAYMENT_IDENTIFIER_REQUIRED';
  }
  if (usedNonces.has(auth.nonce)) return 'PAYMENT_ALREADY_USED';
  usedNonces.add(auth.nonce);
  return null;
}

function challenge(key, url) {
  const c = {
    x402Version: 2,
    resource: { url, mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact', network: 'eip155:8453', amount: String(PRICES[key]), asset: USDC, payTo: PAY_TO,
      maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' },
    }],
    extensions: {
      bazaar: { routeTemplate: key.split(' ')[1] },
      ...(key === 'POST /v1/retries' || key === 'POST /v1/resolve'
        ? { 'payment-identifier': { info: { required: true }, schema: { type: 'object' } } }
        : {}),
    },
  };
  return Buffer.from(JSON.stringify(c)).toString('base64');
}

let dataServer, apiServer, dataUrl, apiUrl;

function mockDataApi(req) {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/v1/public/overview') return json(200, { data: { active_jobs: 50672, active_companies: 1830 } });
  if (u.pathname === '/v1/public/search') return json(200, { data: { query: u.searchParams.get('q'), sample_jobs: [] } });
  if (req.headers.authorization !== 'Bearer exd_live_testkey') return json(401, { error: { code: 'unauthorized', message: 'Key invalid' } });
  if (u.pathname === '/v1/jobs/search') {
    assert.equal(u.searchParams.get('q'), 'platform engineer');
    assert.equal(u.searchParams.get('workplaceType'), 'remote');
    return json(200, { data: [{ id: 'job_1', title: 'Platform Engineer' }], nextCursor: null });
  }
  if (u.pathname === '/v1/companies/stripe.com/hiring') return json(200, { data: { period_days: Number(u.searchParams.get('days')) } });
  return json(404, { error: { code: 'not_found', message: 'nope' } });
}

function mockAgentApi(req) {
  const u = new URL(req.url, 'http://x');
  const key = `${req.method} ${u.pathname}`;
  const body = req.body ? JSON.parse(req.body) : undefined;
  const fullUrl = `${apiUrl}${u.pathname}${u.search}`;

  if (PRICES[key]) {
    // Validation before payment, as the real API does.
    if (key === 'GET /v1/jobs/company' && !u.searchParams.get('company')) return json(400, { error: { code: 'INVALID_REQUEST', message: 'company required' } });
    for (const p of u.searchParams.keys()) {
      if (!['keyword', 'location', 'company', 'remote', 'employment_type', 'limit', 'role', 'department'].includes(p)) {
        return json(400, { error: { code: 'INVALID_REQUEST', message: `unknown parameter ${p}` } });
      }
    }
    const sig = req.headers['payment-signature'];
    if (!sig) return json(402, {}, { 'PAYMENT-REQUIRED': challenge(key, fullUrl) });
    const problem = verifyPayment(sig, key, fullUrl);
    if (problem) return json(problem === 'PAYMENT_ALREADY_USED' ? 409 : 402, { error: { code: problem, message: problem } });
    settled.push(key);
    const settle = { 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, transaction: '0xfeed' + settled.length, network: 'eip155:8453' })).toString('base64') };

    if (key === 'GET /v1/jobs/search') return json(200, { data: { jobs: [{ id: 'j1', title: 'Rust Engineer', remote_status: 'remote' }], returned_jobs: 1, limit: 10, echo: Object.fromEntries(u.searchParams) } }, settle);
    if (key.startsWith('GET /v1/jobs/')) return json(200, { data: { ok: key } }, settle);
    if (key === 'POST /v1/callbacks') return json(201, { id: 'cb_' + 'a'.repeat(24), callback_url: 'https://cb.exende.dev/hooks/cb_x', read_token: 'ex_cb_sk_test', expires_at: 'soon' }, settle);
    if (key === 'POST /v1/retries') {
      assert.equal(body.request.url, 'https://example.com/hook');
      assert.equal(body.retry.max_attempts, 3);
      return json(201, { id: 'retry_' + 'b'.repeat(32), status: 'pending', attempts: 0, read_token: 'ex_retry_read_test' }, settle);
    }
    if (key === 'POST /v1/resolve') return json(202, { id: 'resolve_' + 'c'.repeat(32), status: 'processing', read_token: 'ex_resolve_read_test' }, settle);
    if (key === 'POST /v1/inboxes') {
      assert.match(body.access_token, /^[a-f0-9]{64}$/);
      return json(201, { id: 'ib_' + 'd'.repeat(40), address: 'x@inbox.exende.dev', status: 'active' }, settle);
    }
  }

  if (key === `GET /v1/callbacks/cb_${'a'.repeat(24)}/wait`) {
    if (req.headers.authorization !== 'Bearer ex_cb_sk_test') return json(401, { error: { code: 'INVALID_TOKEN', message: 'bad token' } });
    return json(200, { received: true, timeout: false, event: { id: 'evt_' + '0'.repeat(32), body: { hello: 'world' } } });
  }
  if (key === `GET /v1/retries/retry_${'b'.repeat(32)}`) {
    if (req.headers.authorization !== 'Bearer ex_retry_read_test') return json(401, { error: { code: 'INVALID_STATUS_TOKEN', message: 'bad' } });
    return json(200, { id: 'retry_x', status: 'succeeded' });
  }
  if (key === `GET /v1/resolves/resolve_${'c'.repeat(32)}`) {
    if (req.headers.authorization !== 'Bearer ex_resolve_read_test') return json(401, { error: { code: 'INVALID_READ_TOKEN', message: 'bad' } });
    resolvePolls++;
    if (resolvePolls < 2) return json(200, { id: 'resolve_' + 'c'.repeat(32), status: 'processing' });
    return json(200, { id: 'resolve_' + 'c'.repeat(32), status: 'completed', resolved: { markdown: '# Title\n' + 'x'.repeat(5000), text: null } });
  }
  return json(404, { error: { code: 'NOT_FOUND', message: key } });
}

function serve(handler) {
  return createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const result = handler({ url: req.url, method: req.method, headers: req.headers, body });
    res.writeHead(result.status, result.headers);
    res.end(result.body);
  });
}

async function startOnLoopback(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

let useIpc = false;
before(async () => {
  dataServer = serve(mockDataApi);
  apiServer = serve(mockAgentApi);
  try {
    dataUrl = await startOnLoopback(dataServer);
    apiUrl = await startOnLoopback(apiServer);
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    if (dataServer.listening) dataServer.close();
    useIpc = true;
    dataUrl = 'http://data.example.test';
    apiUrl = 'http://api.example.test';
    console.log('Loopback listen unavailable. Running the same HTTP fixtures over test IPC.');
  }
});

after(() => {
  if (dataServer.listening) dataServer.close();
  if (apiServer.listening) apiServer.close();
});

const children = [];
after(() => children.forEach((c) => c.kill()));

function startMcp(env) {
  const preload = useIpc ? ['--require', './test/mock-fetch.cjs'] : [];
  const child = spawn(process.execPath, [...preload, 'src/index.js'], {
    env: {
      PATH: process.env.PATH,
      EXENDE_DATA_URL: dataUrl,
      EXENDE_API_URL: apiUrl,
      EXENDE_RETRY_URL: apiUrl,
      EXENDE_RESOLVE_URL: apiUrl,
      ...env,
    },
    stdio: useIpc ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
  });
  if (useIpc) {
    child.on('message', ({ id, request }) => {
      const url = new URL(request.url);
      const handler = url.origin === dataUrl ? mockDataApi : url.origin === apiUrl ? mockAgentApi : null;
      assert.ok(handler, `Unexpected fixture origin: ${url.origin}`);
      child.send({ id, response: handler(request) });
    });
  }
  children.push(child);
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result.content[0].text;
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { isError: !!r.result.isError, data, text };
  };
  return { child, rpc, call, stop: () => child.kill() };
}

test('MCP handshake and tool listing', async () => {
  const s = startMcp({});
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'exende');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  s.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await s.rpc('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.length >= 28, `got ${names.length} tools`);
  for (const t of list.result.tools) {
    assert.ok(t.description.length > 20, t.name);
    assert.equal(t.inputSchema.type, 'object');
  }
  const unknown = await s.rpc('foo/bar', {});
  assert.equal(unknown.error.code, -32601);
  s.stop();
});

test('free tools work with no configuration; paid tools explain what is missing', async () => {
  const s = startMcp({});
  await s.rpc('initialize', { protocolVersion: '2025-06-18' });
  const o = await s.call('exende_overview');
  assert.equal(o.isError, false);
  assert.equal(o.data.data.active_jobs, 50672);
  const q = await s.call('exende_quick_search', { q: 'data engineer' });
  assert.equal(q.data.data.query, 'data engineer');

  const noKey = await s.call('exende_search_jobs', { q: 'x' });
  assert.equal(noKey.isError, true);
  assert.match(noKey.text, /EXENDE_API_KEY/);
  const noWallet = await s.call('exende_intel_signals', { role: 'sales' });
  assert.equal(noWallet.isError, true);
  assert.match(noWallet.text, /EXENDE_WALLET_PRIVATE_KEY/);
  const bad = await s.call('exende_quick_search', { q: 'x' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /too short/);
  s.stop();
});

test('API-key tools send the bearer key and map filters', async () => {
  const s = startMcp({ EXENDE_API_KEY: 'exd_live_testkey' });
  await s.rpc('initialize', {});
  const r = await s.call('exende_search_jobs', { q: 'platform engineer', workplace_type: 'remote' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.data[0].title, 'Platform Engineer');
  const h = await s.call('exende_company_hiring', { domain: 'stripe.com', days: 14 });
  assert.equal(h.data.data.period_days, 14);
  s.stop();
});

test('x402 paid tools: verified payments, receipts, tokens, polling and budget limits', async () => {
  const s = startMcp({ EXENDE_WALLET_PRIVATE_KEY: PRIVATE_KEY, EXENDE_BUDGET_USD: '0.45', EXENDE_MAX_PRICE_USD: '0.25' });
  await s.rpc('initialize', {});

  const search = await s.call('exende_intel_search', { keyword: 'rust', remote: true, limit: 5 });
  assert.equal(search.isError, false, search.text);
  assert.equal(search.data.data.jobs[0].title, 'Rust Engineer');
  assert.equal(search.data.data.echo.remote, 'true');
  assert.equal(search.data._payment.usd, 0.02);
  assert.equal(search.data._payment.transaction, '0xfeed1');

  const cb = await s.call('exende_callback_create');
  assert.equal(cb.isError, false, cb.text);
  assert.equal(cb.data.read_token, 'ex_cb_sk_test');
  const ev = await s.call('exende_callback_wait', { id: cb.data.id, read_token: cb.data.read_token, timeout: 5 });
  assert.equal(ev.data.event.body.hello, 'world');

  const retry = await s.call('exende_retry_create', { method: 'POST', url: 'https://example.com/hook', body: { a: 1 }, max_attempts: 3 });
  assert.equal(retry.isError, false, retry.text);
  assert.equal(retry.data.paid_with, 'x402');
  const st = await s.call('exende_retry_status', { id: retry.data.id, read_token: retry.data.read_token });
  assert.equal(st.data.status.status, 'succeeded');

  const resolved = await s.call('exende_resolve_url', { url: 'https://example.com', max_chars: 1000 });
  assert.equal(resolved.isError, false, resolved.text);
  assert.equal(resolved.data.status, 'completed');
  assert.match(resolved.data.resolved.markdown, /truncated/);

  const inbox = await s.call('exende_inbox_create', { expected_from: 'no-reply@example.com' });
  assert.equal(inbox.isError, false, inbox.text);
  assert.match(inbox.data.access_token, /^[a-f0-9]{64}$/);

  // Spent so far: 0.02 + 0.01 + 0.02 + 0.01 + 0.02 = 0.08. Report costs 0.25 -> 0.33 (ok).
  const report = await s.call('exende_intel_report', { role: 'engineer' });
  assert.equal(report.isError, false, report.text);
  // Signals costs 0.09 -> 0.42 (ok); another one would exceed 0.45.
  assert.equal((await s.call('exende_intel_signals', { role: 'sales' })).isError, false);
  const over = await s.call('exende_intel_signals', { role: 'sales' });
  assert.equal(over.isError, true);
  assert.match(over.text, /budget/i);

  const status = await s.call('exende_wallet_status');
  assert.equal(status.data.wallet, WALLET);
  assert.equal(status.data.spent_usd, 0.42);
  assert.equal(status.data.payments.length, 7);
  assert.equal(settled.length, 7);

  // Validation errors from the server happen before any payment.
  const before = settled.length;
  const bad = await s.call('exende_intel_company', { company: 'stripe.com' });
  assert.equal(bad.isError, true); // budget left (0.03) < price (0.05)
  assert.equal(settled.length, before);
  s.stop();
});

test('per-request price cap blocks expensive calls', async () => {
  const s = startMcp({ EXENDE_WALLET_PRIVATE_KEY: PRIVATE_KEY, EXENDE_MAX_PRICE_USD: '0.10' });
  await s.rpc('initialize', {});
  const r = await s.call('exende_intel_report', { role: 'engineer' });
  assert.equal(r.isError, true);
  assert.match(r.text, /per-request limit/);
  s.stop();
});

test('toolsets filter', async () => {
  const s = startMcp({ EXENDE_TOOLSETS: 'public,intel' });
  const list = await s.rpc('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('exende_overview'));
  assert.ok(names.includes('exende_intel_signals'));
  assert.ok(names.includes('exende_wallet_status'));
  assert.ok(!names.includes('exende_search_jobs'));
  assert.ok(!names.includes('exende_callback_create'));
  s.stop();
});
