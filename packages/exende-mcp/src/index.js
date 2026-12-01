#!/usr/bin/env node
// Exende MCP server: hiring intelligence and agent infrastructure for AI agents.
// Speaks the Model Context Protocol over stdio (newline-delimited JSON-RPC 2.0). No dependencies.

import { createInterface } from 'node:readline';
import { ExendeClient, ToolError, loadConfig } from './client.js';
import { buildTools } from './tools.js';

const SERVER_INFO = { name: 'exende', title: 'Exende', version: '1.0.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_OUTPUT_CHARS = 200000;

const INSTRUCTIONS = `Exende gives agents live hiring data from company career pages plus small infrastructure helpers.
- Start with exende_overview or exende_quick_search (free) to explore.
- Credit-based tools (exende_search_jobs, exende_get_company, ...) need EXENDE_API_KEY.
- exende_intel_* tools and agent tools (callback, retry, resolve, inbox) are paid per call in USDC on Base via x402 and need EXENDE_WALLET_PRIVATE_KEY. Prices are in each tool description; spending is capped per request and per session. Check exende_wallet_status for spend.
- Hiring signals (exende_intel_signals) are useful as buying signals for B2B sales and recruiting.`;

const log = (...a) => process.stderr.write(`[exende-mcp] ${a.join(' ')}\n`);

const client = new ExendeClient(loadConfig());
const tools = buildTools(client);
const byName = new Map(tools.map((t) => [t.name, t]));

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function validateArgs(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const r of schema.required || []) {
    if (args[r] === undefined || args[r] === null || args[r] === '') return `missing required argument "${r}"`;
  }
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties?.[k];
    if (!p) return `unknown argument "${k}"`;
    if (v === undefined || v === null) continue;
    if (p.type === 'string' && typeof v !== 'string') return `"${k}" must be a string`;
    if (p.type === 'integer' && !Number.isInteger(v)) return `"${k}" must be an integer`;
    if (p.type === 'boolean' && typeof v !== 'boolean') return `"${k}" must be a boolean`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of: ${p.enum.join(', ')}`;
    if (p.minimum !== undefined && v < p.minimum) return `"${k}" must be >= ${p.minimum}`;
    if (p.maximum !== undefined && v > p.maximum) return `"${k}" must be <= ${p.maximum}`;
    if (p.minLength !== undefined && typeof v === 'string' && v.length < p.minLength) return `"${k}" is too short`;
    if (p.maxLength !== undefined && typeof v === 'string' && v.length > p.maxLength) return `"${k}" is too long`;
    if (p.pattern && typeof v === 'string' && !new RegExp(p.pattern).test(v)) return `"${k}" has an invalid format`;
  }
  return null;
}

function toText(data) {
  let text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + '\n…[output truncated]';
  return text;
}

async function callTool(params) {
  const tool = byName.get(params?.name);
  if (!tool) {
    return { content: [{ type: 'text', text: `Unknown tool: ${params?.name}` }], isError: true };
  }
  const args = params.arguments ?? {};
  const problem = validateArgs(tool.inputSchema, args);
  if (problem) return { content: [{ type: 'text', text: `Invalid arguments: ${problem}` }], isError: true };
  try {
    const result = await tool.run(args);
    return { content: [{ type: 'text', text: toText(result) }] };
  } catch (e) {
    if (!(e instanceof ToolError)) log('tool error', tool.name, e.stack || e.message);
    return { content: [{ type: 'text', text: e.message || String(e) }], isError: true };
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, {
        tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({
          name, title, description, inputSchema, annotations: { title, ...annotations },
        })),
      });
    case 'tools/call':
      return ok(id, await callTool(params));
    case 'resources/list':
      return ok(id, { resources: [] });
    case 'prompts/list':
      return ok(id, { prompts: [] });
    default:
      if (method?.startsWith('notifications/')) return; // initialized, cancelled, ...
      if (isRequest) return fail(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, 'Parse error');
  }
  const batch = Array.isArray(msg) ? msg : [msg];
  for (const m of batch) {
    handle(m).catch((e) => {
      log('internal error', e.stack || e.message);
      if (m.id !== undefined) fail(m.id, -32603, 'Internal error');
    });
  }
});
rl.on('close', () => process.exit(0));

log(
  `ready: ${tools.length} tools;`,
  `api key ${client.config.apiKey ? 'set' : 'not set'};`,
  client.payer ? `wallet ${client.payer.address} (max $${client.config.maxPriceUsd}/call, budget $${client.config.budgetUsd})` : 'no wallet',
);
