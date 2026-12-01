import { X402Payer, PaymentError } from './x402.js';

export class ToolError extends Error {}

export function loadConfig(env = process.env) {
  const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
  const legacyRetryKey = /^ex_(?:live|test)_/.test(env.EXENDE_API_KEY || '') ? env.EXENDE_API_KEY : null;
  return {
    apiKey: legacyRetryKey ? null : env.EXENDE_API_KEY || null,
    retryApiKey: env.EXENDE_RETRY_API_KEY || legacyRetryKey,
    privateKey: env.EXENDE_WALLET_PRIVATE_KEY || null,
    maxPriceUsd: env.EXENDE_MAX_PRICE_USD ?? 0.25,
    budgetUsd: env.EXENDE_BUDGET_USD ?? 1,
    expectedPayTo: env.EXENDE_EXPECTED_PAY_TO || null,
    toolsets: (env.EXENDE_TOOLSETS || 'all')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    urls: {
      data: (env.EXENDE_DATA_URL || 'https://data.exende.dev').replace(/\/$/, ''),
      api: (env.EXENDE_API_URL || 'https://api.exende.dev').replace(/\/$/, ''),
      retry: (env.EXENDE_RETRY_URL || 'https://retry.exende.dev').replace(/\/$/, ''),
      resolve: (env.EXENDE_RESOLVE_URL || 'https://resolve.exende.dev').replace(/\/$/, ''),
    },
    timeoutMs: num(env.EXENDE_TIMEOUT_MS, 90000),
  };
}

export class ExendeClient {
  constructor(config) {
    this.config = config;
    this.payer = null;
    this.payerError = null;
    if (config.privateKey) {
      try {
        this.payer = new X402Payer({
          privateKey: config.privateKey,
          maxPerRequestUsd: config.maxPriceUsd,
          sessionBudgetUsd: config.budgetUsd,
          expectedPayTo: config.expectedPayTo,
        });
      } catch (e) {
        this.payerError = `Invalid payment wallet configuration: ${e.message}`;
      }
    }
  }

  requirePayer() {
    if (this.payer) return this.payer;
    throw new ToolError(
      this.payerError ||
        'This tool is paid per request with USDC on Base (x402). Set EXENDE_WALLET_PRIVATE_KEY to the private key of a dedicated, low-balance wallet to enable it. See https://www.exende.dev/docs/x402',
    );
  }

  requireRetryKey() {
    if (this.config.retryApiKey) return this.config.retryApiKey;
    throw new ToolError('Set EXENDE_RETRY_API_KEY to a Retry API key, or use a job read token for status.');
  }

  requireApiKey() {
    if (this.config.apiKey) return this.config.apiKey;
    throw new ToolError(
      'This tool needs an Exende API key. Create one at https://www.exende.dev/account?mode=signup (new organizations get free trial credits) and set EXENDE_API_KEY.',
    );
  }

  /**
   * @param {object} o
   * @param {'data'|'api'|'retry'|'resolve'} o.service
   * @param {string} o.path
   * @param {string} [o.method]
   * @param {object} [o.query]
   * @param {any} [o.body]
   * @param {'none'|'apiKey'|'x402'} [o.auth]
   * @param {string} [o.bearer]  explicit bearer token (read tokens)
   * @param {object} [o.headers]
   * @param {string} [o.paymentId]
   */
  async request({ service, path, method = 'GET', query, body, auth = 'none', bearer, headers = {}, paymentId }) {
    const url = new URL(this.config.urls[service] + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const h = new Headers({ Accept: 'application/json', 'User-Agent': 'exende-mcp/1.0', ...headers });
    if (auth === 'apiKey') h.set('Authorization', `Bearer ${service === 'retry' ? this.requireRetryKey() : this.requireApiKey()}`);
    if (bearer) h.set('Authorization', `Bearer ${bearer}`);
    const init = { method, headers: h, redirect: 'error', signal: AbortSignal.timeout(this.config.timeoutMs) };
    if (body !== undefined) {
      h.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }

    let res;
    let payment = null;
    try {
      if (auth === 'x402') {
        const payer = this.requirePayer();
        ({ res, payment } = await payer.fetch(url.toString(), init, { paymentId }));
      } else {
        res = await fetch(url, init);
      }
    } catch (e) {
      if (e instanceof PaymentError || e instanceof ToolError) throw new ToolError(e.message);
      if (e.name === 'TimeoutError') throw new ToolError(`Request to ${url.host} timed out.`);
      throw new ToolError(`Network error calling ${url.host}: ${e.message}`);
    }

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }

    if (!res.ok) {
      const err = data && typeof data === 'object' ? data.error : null;
      const code = (err && (err.code || err)) || res.statusText;
      const message = (err && err.message) || (typeof data === 'string' ? data.slice(0, 500) : '');
      const requestId = (err && err.request_id) || res.headers.get('x-request-id');
      let hint = '';
      if (res.status === 402 && auth === 'apiKey') hint = ' Your API key is out of credits.';
      if (res.status === 402 && auth === 'x402') hint = ' Payment was not accepted (check the wallet has USDC on Base).';
      if (res.status === 429) hint = ` Rate limited; retry after ${res.headers.get('retry-after') || 60}s.`;
      throw new ToolError(
        `Exende returned HTTP ${res.status} ${typeof code === 'string' ? code : ''}${message ? `: ${message}` : ''}.${hint}${requestId ? ` (request_id ${requestId})` : ''}`,
      );
    }
    return { status: res.status, data, payment };
  }
}
