import { randomBytes } from 'node:crypto';
import { newPaymentIdentifier } from './x402.js';
import { ToolError } from './client.js';

// ---------- schema helpers ----------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const obj = (properties, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const EMPLOYMENT = ['full_time', 'part_time', 'contract', 'temporary', 'internship', 'unknown'];
const domain = (d = 'Company domain, e.g. "stripe.com" (no scheme or path).') =>
  str(d, { maxLength: 253 });

const READ = { readOnlyHint: true, openWorldHint: true };
const PAID_READ = { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

function trimText(s, max) {
  if (typeof s !== 'string' || s.length <= max) return s;
  return s.slice(0, max) + `\n…[truncated ${s.length - max} characters; raise max_chars to see more]`;
}

function withPayment(result, payment) {
  if (!payment) return result;
  return { ...(result && typeof result === 'object' ? result : { result }), _payment: payment };
}

// ---------- tool definitions ----------
export function buildTools(client) {
  const tools = [];
  const add = (toolset, def) => tools.push({ toolset, ...def });

  // ===== Free, no key =====
  add('public', {
    name: 'exende_overview',
    title: 'Exende dataset overview',
    description:
      'Free. Current size and freshness of the Exende public hiring dataset: active jobs, companies, reviewed career-page sources and last update time. No key needed.',
    inputSchema: obj({}),
    annotations: READ,
    run: async () => (await client.request({ service: 'data', path: '/v1/public/overview' })).data,
  });

  add('public', {
    name: 'exende_quick_search',
    title: 'Quick hiring search (free preview)',
    description:
      'Free preview search over live job postings from company career pages. Returns a summary, top locations, countries, roles and companies, plus up to 5 sample jobs. Good first step before paid or credit-based tools. No key needed; rate limited.',
    inputSchema: obj({ q: str('Search query, e.g. "rust engineer" (2-80 chars, max 6 terms).', { minLength: 2, maxLength: 80 }) }, ['q']),
    annotations: READ,
    run: async ({ q }) => (await client.request({ service: 'data', path: '/v1/public/search', query: { q } })).data,
  });

  // ===== Jobs Data API (API key, credits) =====
  const jobFilters = {
    location: str('Case-insensitive substring of the location text.', { maxLength: 100 }),
    country: str('ISO 3166-1 alpha-2 country code, e.g. "DE".', { maxLength: 2 }),
    title: str('Case-insensitive substring of the job title.', { maxLength: 100 }),
    skill: str('Skill name, e.g. "kubernetes".', { maxLength: 100 }),
    employment_type: str('Employment type.', { enum: EMPLOYMENT }),
    workplace_type: str('Workplace type.', { enum: ['remote', 'hybrid', 'on_site', 'unknown'] }),
    status: str('Listing status (default: all).', { enum: ['active', 'closed'] }),
    first_seen_after: str('ISO date-time; only jobs first observed on/after this time.'),
    published_after: str('ISO date-time; only jobs the source says were posted on/after this time.'),
    limit: int('Records per page, 1-100 (default 20). Each record costs 1 credit.', { minimum: 1, maximum: 100 }),
    cursor: str('nextCursor from a previous page; keep other filters unchanged.', { maxLength: 500 }),
  };
  const filterQuery = (a) => ({
    location: a.location,
    country: a.country,
    title: a.title,
    skill: a.skill,
    employmentType: a.employment_type,
    workplaceType: a.workplace_type,
    status: a.status,
    firstSeenAfter: a.first_seen_after,
    publishedAfter: a.published_after,
    limit: a.limit ?? 20,
    cursor: a.cursor,
  });

  add('data', {
    name: 'exende_search_jobs',
    title: 'Search jobs',
    description:
      'Search normalized job postings observed on company career pages. Use q for free text (title, department, description) and/or structured filters. Paginated with cursor. Costs 1 credit per returned record (API key).',
    inputSchema: obj({
      q: str('Free-text query over title, department and description.', { maxLength: 160 }),
      domain: domain('Restrict to one company domain.'),
      ...jobFilters,
    }),
    annotations: PAID_READ,
    run: async (a) => {
      const query = { ...filterQuery(a), domain: a.domain };
      if (a.q) query.q = a.q;
      const path = a.q ? '/v1/jobs/search' : '/v1/jobs';
      return (await client.request({ service: 'data', path, query, auth: 'apiKey' })).data;
    },
  });

  add('data', {
    name: 'exende_get_job',
    title: 'Get job details',
    description: 'Full job record including description text, posting date and extracted skills. 1 credit (API key).',
    inputSchema: obj({ id: str('Job id from a search result.') }, ['id']),
    annotations: PAID_READ,
    run: async ({ id }) =>
      (await client.request({ service: 'data', path: `/v1/jobs/${encodeURIComponent(id)}`, auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_job_history',
    title: 'Job change history',
    description: 'Timestamped observations of one job: when it was first seen, how it changed, when it closed. 1 credit per record (API key).',
    inputSchema: obj({ id: str('Job id.'), limit: int('Max records, 1-100 (default 50).', { minimum: 1, maximum: 100 }) }, ['id']),
    annotations: PAID_READ,
    run: async ({ id, limit }) =>
      (await client.request({ service: 'data', path: `/v1/jobs/${encodeURIComponent(id)}/history`, query: { limit }, auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_recent_changes',
    title: 'Latest job changes feed',
    description: 'The latest 100 job events across the dataset (new, changed, closed). 1 credit per record (API key).',
    inputSchema: obj({}),
    annotations: PAID_READ,
    run: async () => (await client.request({ service: 'data', path: '/v1/history', auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_get_company',
    title: 'Company profile',
    description: 'Company record: canonical name and domain, website, active job count, first/last seen. 2 credits (API key).',
    inputSchema: obj({ domain: domain('Company domain or company UUID.') }, ['domain']),
    annotations: PAID_READ,
    run: async ({ domain: d }) =>
      (await client.request({ service: 'data', path: `/v1/companies/${encodeURIComponent(d)}`, auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_company_jobs',
    title: 'Company job listings',
    description: 'Job postings of one company with the same filters as search. 1 credit per record (API key).',
    inputSchema: obj({ domain: domain('Company domain or company UUID.'), ...jobFilters }, ['domain']),
    annotations: PAID_READ,
    run: async (a) =>
      (await client.request({ service: 'data', path: `/v1/companies/${encodeURIComponent(a.domain)}/jobs`, query: filterQuery(a), auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_company_hiring',
    title: 'Company hiring velocity',
    description: 'Hiring velocity, acceleration and a daily timeline of job events for one company. 5 credits (API key).',
    inputSchema: obj({ domain: domain('Company domain or company UUID.'), days: int('Window in days, 7-90 (default 30).', { minimum: 7, maximum: 90 }) }, ['domain']),
    annotations: PAID_READ,
    run: async ({ domain: d, days }) =>
      (await client.request({ service: 'data', path: `/v1/companies/${encodeURIComponent(d)}/hiring`, query: { days }, auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_list_skills',
    title: 'Skills taxonomy',
    description: 'Up to 100 normalized skills with category and number of active jobs requesting them. 1 credit per record (API key).',
    inputSchema: obj({}),
    annotations: PAID_READ,
    run: async () => (await client.request({ service: 'data', path: '/v1/skills', auth: 'apiKey' })).data,
  });

  add('data', {
    name: 'exende_hiring_metrics',
    title: 'Market hiring metrics',
    description: 'Aggregate hiring activity over a window: summary, timeline, top companies, locations and countries. 5 credits (API key).',
    inputSchema: obj({ days: int('Window in days, 7-90 (default 30).', { minimum: 7, maximum: 90 }) }),
    annotations: PAID_READ,
    run: async ({ days }) =>
      (await client.request({ service: 'data', path: '/v1/metrics/hiring', query: { days }, auth: 'apiKey' })).data,
  });

  // ===== Jobs Intelligence (x402) =====
  const intel = (name, title, path, price, description, properties, required = [], toQuery = (a) => a) =>
    add('intel', {
      name,
      title,
      description: `${description} Paid per call: $${price} USDC on Base via x402 (wallet required). No account needed.`,
      inputSchema: obj(properties, required),
      annotations: PAID_READ,
      run: async (a) => {
        const r = await client.request({ service: 'api', path, query: toQuery(a), auth: 'x402' });
        return withPayment(r.data, r.payment);
      },
    });

  const role = str('Substring of the job title, e.g. "data engineer" (2-80 chars).', { minLength: 2, maxLength: 80 });
  const loc = str('Location text as written by the source, e.g. "Berlin" (2-80 chars).', { minLength: 2, maxLength: 80 });

  intel('exende_intel_search', 'Paid job search', '/v1/jobs/search', '0.02',
    'Up to 10 recently observed jobs matching a keyword, location, company, remote flag or employment type, with coverage and freshness metadata.',
    {
      keyword: str('Keyword(s), case-insensitive (2-120 chars).', { minLength: 2, maxLength: 120 }),
      location: loc,
      company: domain(),
      remote: { type: 'boolean', description: 'Only remote (true) or only non-remote (false) jobs.' },
      employment_type: str('Employment type.', { enum: EMPLOYMENT }),
      limit: int('1-10 (default 10).', { minimum: 1, maximum: 10 }),
    },
    [],
    (a) => ({ ...a, remote: a.remote === undefined ? undefined : String(a.remote) }),
  );

  intel('exende_intel_company', 'Company hiring intelligence', '/v1/jobs/company', '0.05',
    "One company's hiring activity over the last 7 days: active jobs, engineering share, top hiring departments and top requested skills.",
    { company: domain() }, ['company']);

  intel('exende_intel_signals', 'Hiring signals (lead generation)', '/v1/jobs/signals', '0.09',
    'Up to 5 companies showing hiring activity for a role, location or department, each with a 0-100 hiring activity score and supporting evidence. Useful as buying signals for B2B sales.',
    {
      role,
      location: loc,
      department: str('Department, exact match, case-insensitive (e.g. "Engineering").', { minLength: 2, maxLength: 80 }),
      limit: int('1-5 (default 5).', { minimum: 1, maximum: 5 }),
    });

  intel('exende_intel_changes', 'Company job changes (7 days)', '/v1/jobs/changes', '0.04',
    "Seven-day comparison of a company's job catalogue: newly observed jobs, jobs no longer observed and net change.",
    { company: domain() }, ['company']);

  intel('exende_intel_skills', 'Skills in demand', '/v1/jobs/skills', '0.05',
    'Top skills requested in matching jobs (by role, location or company), with counts and freshness.',
    { role, location: loc, company: domain() });

  intel('exende_intel_trends', 'Hiring market trends', '/v1/jobs/trends', '0.09',
    'Aggregate hiring trends for a role, location or department: matching jobs, companies, top roles, top skills and 7-day changes.',
    { role, location: loc, department: str('Department, exact match (e.g. "Sales").', { minLength: 2, maxLength: 80 }) });

  intel('exende_intel_report', 'Hiring intelligence report', '/v1/jobs/report', '0.25',
    'Structured hiring report for a role, location and/or company: job counts, activity score, company and skill statistics, top roles, historical changes, methodology and limitations.',
    { role, location: loc, company: domain() });

  // ===== Agent infrastructure (x402) =====
  add('agent', {
    name: 'exende_callback_create',
    title: 'Create temporary webhook receiver',
    description:
      'Create a public webhook URL that stores up to 10 incoming POST/PUT/PATCH requests for 10 minutes, so an agent without a public server can receive webhooks. Returns callback_url (give this to the third-party service) and read_token (keep it for exende_callback_wait). $0.01 USDC via x402.',
    inputSchema: obj({}),
    annotations: WRITE,
    run: async () => {
      const r = await client.request({ service: 'api', path: '/v1/callbacks', method: 'POST', body: {}, auth: 'x402' });
      return withPayment(r.data, r.payment);
    },
  });

  const cbId = str('Callback id (cb_...).', { pattern: '^cb_[A-Za-z0-9]{24}$' });
  const cbToken = str('read_token returned by exende_callback_create (ex_cb_sk_...).');

  add('agent', {
    name: 'exende_callback_wait',
    title: 'Wait for a webhook event',
    description: 'Block up to 30 seconds for the next webhook event on a callback. Pass after=<last event id> to wait for the following event. Free.',
    inputSchema: obj({ id: cbId, read_token: cbToken, timeout: int('Seconds to wait, 1-30 (default 30).', { minimum: 1, maximum: 30 }), after: str('Event id (evt_...) to wait after.') }, ['id', 'read_token']),
    annotations: READ,
    run: async ({ id, read_token, timeout, after }) =>
      (await client.request({ service: 'api', path: `/v1/callbacks/${id}/wait`, query: { timeout, after }, bearer: read_token })).data,
  });

  add('agent', {
    name: 'exende_callback_events',
    title: 'Read webhook events',
    description: 'All events stored on a callback so far, in receipt order. Free.',
    inputSchema: obj({ id: cbId, read_token: cbToken }, ['id', 'read_token']),
    annotations: READ,
    run: async ({ id, read_token }) =>
      (await client.request({ service: 'api', path: `/v1/callbacks/${id}/events`, bearer: read_token })).data,
  });

  add('agent', {
    name: 'exende_callback_delete',
    title: 'Delete a webhook receiver',
    description: 'Delete a callback and its stored events before it expires. Free.',
    inputSchema: obj({ id: cbId, read_token: cbToken }, ['id', 'read_token']),
    annotations: DELETE,
    run: async ({ id, read_token }) =>
      (await client.request({ service: 'api', path: `/v1/callbacks/${id}`, method: 'DELETE', bearer: read_token })).data,
  });

  add('agent', {
    name: 'exende_retry_create',
    title: 'Schedule a durable HTTPS request with retries',
    description:
      'Hand an HTTPS request to Exende, which retries it on temporary failures (exponential or fixed backoff) and can POST the final result to a callback_url. Public HTTPS destinations only. $0.02 USDC per job via x402 (up to 8 attempts), or with an API key (up to 20 attempts).',
    inputSchema: obj(
      {
        method: str('HTTP method.', { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }),
        url: str('Public HTTPS URL to call.', { maxLength: 2048 }),
        headers: { type: 'object', description: 'Request headers (max 32).', additionalProperties: { type: 'string' } },
        body: { description: 'JSON value or string body (not allowed for GET; max 256 KiB).' },
        max_attempts: int('1-8 with x402, 1-20 with API key (default 8).', { minimum: 1, maximum: 20 }),
        strategy: str('Backoff strategy (default exponential).', { enum: ['exponential', 'fixed'] }),
        initial_delay_seconds: int('2-3600 (default 5).', { minimum: 2, maximum: 3600 }),
        max_delay_seconds: int('2-3600 (default 300).', { minimum: 2, maximum: 3600 }),
        success_codes: { type: 'array', items: { type: 'integer' }, description: 'Status codes treated as success.' },
        retry_status_codes: { type: 'array', items: { type: 'integer' }, description: 'Status codes that trigger a retry.' },
        callback_url: str('Where to POST the terminal result (e.g. an exende_callback_create URL).'),
        callback_secret: str('Secret (32-512 chars) used to sign the terminal callback.', { minLength: 32, maxLength: 512 }),
        pay_with: str('auto (API key if configured, else x402), api_key or x402.', { enum: ['auto', 'api_key', 'x402'] }),
      },
      ['method', 'url'],
    ),
    annotations: WRITE,
    run: async (a) => {
      const retry = {};
      for (const k of ['max_attempts', 'strategy', 'initial_delay_seconds', 'max_delay_seconds']) if (a[k] !== undefined) retry[k] = a[k];
      const body = {
        request: { method: a.method, url: a.url, ...(a.headers ? { headers: a.headers } : {}), ...(a.body !== undefined ? { body: a.body } : {}) },
        ...(Object.keys(retry).length ? { retry } : {}),
        ...(a.success_codes ? { success_codes: a.success_codes } : {}),
        ...(a.retry_status_codes ? { retry_status_codes: a.retry_status_codes } : {}),
        ...(a.callback_url ? { callback_url: a.callback_url } : {}),
        ...(a.callback_secret ? { callback_secret: a.callback_secret } : {}),
      };
      const mode = a.pay_with || 'auto';
      const useKey = mode === 'api_key' || (mode === 'auto' && client.config.retryApiKey);
      if (useKey) {
        const r = await client.request({
          service: 'retry', path: '/v1/retries', method: 'POST', body, auth: 'apiKey',
          headers: { 'Idempotency-Key': 'mcp_' + randomBytes(12).toString('hex') },
        });
        return { ...r.data, paid_with: 'api_key' };
      }
      const paymentId = newPaymentIdentifier();
      const r = await client.request({ service: 'retry', path: '/v1/retries', method: 'POST', body, auth: 'x402', paymentId });
      return withPayment({ ...r.data, paid_with: 'x402', payment_identifier: paymentId }, r.payment);
    },
  });

  const retryId = str('Retry job id (retry_...).', { pattern: '^retry_[a-f0-9]{32}$' });
  const retryToken = str('read_token from exende_retry_create (x402 jobs). Omit for API-key jobs.');
  const retryBearer = (t) => t || client.requireRetryKey();

  add('agent', {
    name: 'exende_retry_status',
    title: 'Retry job status',
    description: 'Status of a Retry job (pending, running, retrying, succeeded, failed, cancelled, expired), optionally with the attempt history and callback delivery status. Free.',
    inputSchema: obj({ id: retryId, read_token: retryToken, include_attempts: { type: 'boolean', description: 'Also return each attempt.' }, include_callback: { type: 'boolean', description: 'Also return terminal callback delivery status.' } }, ['id']),
    annotations: READ,
    run: async ({ id, read_token, include_attempts, include_callback }) => {
      const bearer = retryBearer(read_token);
      const out = { status: (await client.request({ service: 'retry', path: `/v1/retries/${id}`, bearer })).data };
      if (include_attempts) out.attempts = (await client.request({ service: 'retry', path: `/v1/retries/${id}/attempts`, bearer })).data;
      if (include_callback) out.callback = (await client.request({ service: 'retry', path: `/v1/retries/${id}/callback`, bearer })).data;
      return out;
    },
  });

  add('agent', {
    name: 'exende_retry_cancel',
    title: 'Cancel a Retry job',
    description: 'Cancel a pending Retry job created with an API key. A request already sent cannot be recalled. Free.',
    inputSchema: obj({ id: retryId }, ['id']),
    annotations: DELETE,
    run: async ({ id }) =>
      (await client.request({ service: 'retry', path: `/v1/retries/${id}/cancel`, method: 'POST', auth: 'apiKey' })).data,
  });

  add('agent', {
    name: 'exende_resolve_url',
    title: 'Read a URL as clean text/Markdown/JSON',
    description:
      'Fetch a public URL (HTML, client-rendered pages, PDF, JSON, CSV, XML, images metadata) and return bounded text, Markdown or structured data plus metadata and links. Renders JavaScript when needed. $0.01 USDC via x402.',
    inputSchema: obj({
      url: str('Public http(s) URL.'),
      output: str('Output format (default auto).', { enum: ['auto', 'markdown', 'text', 'json'] }),
      render: str('Browser rendering (default auto).', { enum: ['auto', 'always', 'never'] }),
      max_chars: int('Truncate text/markdown in the response to this many characters (default 20000).', { minimum: 500, maximum: 500000 }),
    }, ['url']),
    annotations: PAID_READ,
    run: async ({ url, output, render, max_chars = 20000 }) => {
      const paymentId = newPaymentIdentifier();
      const r = await client.request({
        service: 'resolve', path: '/v1/resolve', method: 'POST',
        body: { url, ...(output ? { output } : {}), ...(render ? { render } : {}) },
        auth: 'x402', paymentId,
      });
      let data = r.data;
      // 202: still processing; poll with the job-scoped read token.
      if (r.status === 202 && data?.id && data?.read_token) {
        const token = data.read_token;
        for (let i = 0; i < 12 && data?.status !== 'completed' && data?.status !== 'failed'; i++) {
          await new Promise((res) => setTimeout(res, 2500));
          data = { ...(await client.request({ service: 'resolve', path: `/v1/resolves/${data.id}`, bearer: token })).data, read_token: token };
        }
      }
      if (data?.resolved) {
        data = { ...data, resolved: { ...data.resolved, text: trimText(data.resolved.text, max_chars), markdown: trimText(data.resolved.markdown, max_chars) } };
      }
      return withPayment(data, r.payment);
    },
  });

  add('agent', {
    name: 'exende_resolve_get',
    title: 'Read a Resolve result',
    description: 'Read a previous Resolve job (kept 72 hours) with its read_token. Free.',
    inputSchema: obj({
      id: str('Resolve id (resolve_...).', { pattern: '^resolve_[a-f0-9]{32}$' }),
      read_token: str('read_token from exende_resolve_url (ex_resolve_read_...).'),
      max_chars: int('Truncate text/markdown (default 20000).', { minimum: 500, maximum: 500000 }),
    }, ['id', 'read_token']),
    annotations: READ,
    run: async ({ id, read_token, max_chars = 20000 }) => {
      const data = (await client.request({ service: 'resolve', path: `/v1/resolves/${id}`, bearer: read_token })).data;
      if (data?.resolved) {
        data.resolved.text = trimText(data.resolved.text, max_chars);
        data.resolved.markdown = trimText(data.resolved.markdown, max_chars);
      }
      return data;
    },
  });

  const ibToken = str('access_token returned by exende_inbox_create.', { pattern: '^[a-f0-9]{64}$' });

  add('agent', {
    name: 'exende_inbox_create',
    title: 'Create a private test email inbox',
    description:
      'Create a private email address for 24 hours that accepts up to 3 messages from one expected sender and extracts the one-time code (OTP) and verification link. For testing sign-up and login flows. Returns address and access_token (keep it for the other inbox tools). $0.02 USDC via x402.',
    inputSchema: obj({
      access_token: str('Optional fresh 32-byte cryptographic secret, saved before purchasing for recovery. Use 64 lowercase hex characters.', { pattern: '^[a-f0-9]{64}$' }),
      expected_from: str('Sender address that is allowed to deliver (e.g. "no-reply@service.com").', { maxLength: 254 }),
      subject_contains: str('Only accept messages whose subject contains this text.', { minLength: 1, maxLength: 120 }),
      otp_length: int('Digits in the expected code, 4-8 (default 6).', { minimum: 4, maximum: 8 }),
      link_host: str('Host of the verification link to extract, e.g. "auth.service.com".', { maxLength: 253 }),
    }, ['expected_from']),
    annotations: WRITE,
    run: async (a) => {
      const access_token = a.access_token ?? randomBytes(32).toString('hex');
      try {
        const r = await client.request({
          service: 'api', path: '/v1/inboxes', method: 'POST', auth: 'x402',
          body: { access_token, expected_from: a.expected_from, ...(a.subject_contains ? { subject_contains: a.subject_contains } : {}), ...(a.otp_length ? { otp_length: a.otp_length } : {}), ...(a.link_host ? { link_host: a.link_host } : {}) },
        });
        return withPayment({ ...r.data, access_token }, r.payment);
      } catch (error) {
        throw new ToolError(`${error.message} If the purchase reached Exende, use exende_inbox_lookup with this private access token: ${access_token}`);
      }
    },
  });

  const ibId = str('Inbox id (ib_...).', { pattern: '^ib_[a-f0-9]{40}$' });

  add('agent', {
    name: 'exende_inbox_lookup',
    title: 'Recover a test inbox',
    description: 'Recover the inbox associated with a saved private access token after an interrupted creation response. Free.',
    inputSchema: obj({ access_token: ibToken }, ['access_token']),
    annotations: READ,
    run: async ({ access_token }) => (await client.request({ service: 'api', path: '/v1/inboxes/lookup', bearer: access_token })).data,
  });

  add('agent', {
    name: 'exende_inbox_wait',
    title: 'Wait for an email',
    description: 'Block up to 60 seconds for the next accepted email; returns the message with extracted otp and verification_url. Pass after=<next_after> to wait for a later message. Free.',
    inputSchema: obj({ id: ibId, access_token: ibToken, timeout: int('Seconds, 0-60 (default 60).', { minimum: 0, maximum: 60 }), after: str('Message id (im_...) to wait after.') }, ['id', 'access_token']),
    annotations: READ,
    run: async ({ id, access_token, timeout, after }) =>
      (await client.request({ service: 'api', path: `/v1/inboxes/${id}/wait`, query: { timeout, after }, bearer: access_token })).data,
  });

  add('agent', {
    name: 'exende_inbox_messages',
    title: 'Read inbox messages',
    description: 'All accepted messages in the inbox with extracted OTP codes and verification links. Free.',
    inputSchema: obj({ id: ibId, access_token: ibToken }, ['id', 'access_token']),
    annotations: READ,
    run: async ({ id, access_token }) =>
      (await client.request({ service: 'api', path: `/v1/inboxes/${id}/messages`, bearer: access_token })).data,
  });

  add('agent', {
    name: 'exende_inbox_delete',
    title: 'Delete a test inbox',
    description: 'Revoke inbox access and erase its messages. Free.',
    inputSchema: obj({ id: ibId, access_token: ibToken }, ['id', 'access_token']),
    annotations: DELETE,
    run: async ({ id, access_token }) =>
      (await client.request({ service: 'api', path: `/v1/inboxes/${id}`, method: 'DELETE', bearer: access_token })).data,
  });

  // ===== Wallet =====
  add('wallet', {
    name: 'exende_wallet_status',
    title: 'Payment wallet and spending',
    description: 'Shows the x402 wallet address, how much this session has spent, the remaining budget and per-request limit, and recent payments. Makes no network calls.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async () => {
      if (!client.payer) {
        return { configured: false, message: client.payerError || 'No wallet configured. Set EXENDE_WALLET_PRIVATE_KEY to enable paid tools.' };
      }
      return { configured: true, ...client.payer.status() };
    },
  });

  // ---------- filter by toolsets ----------
  const wanted = client.config.toolsets;
  if (wanted.includes('all')) return tools;
  return tools.filter((t) => wanted.includes(t.toolset) || (t.toolset === 'wallet' && (wanted.includes('intel') || wanted.includes('agent'))));
}

export { ToolError };
