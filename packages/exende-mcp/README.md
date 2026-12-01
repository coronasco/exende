# Exende MCP server

Give Codex, Claude, Cursor and any MCP-compatible agent **live hiring intelligence** from company career pages, plus small pieces of **agent infrastructure** it usually lacks.

- **Who is hiring for what, right now.** ~50k active jobs from ~1,800 companies, normalized and timestamped.
- **Hiring signals.** Companies ramping up hiring for a role are buying signals for B2B sales and leads for recruiters.
- **Agent tools.** A temporary public webhook URL, durable HTTP retries, read any URL as clean Markdown, and a private test inbox that extracts OTP codes.

Zero dependencies. Works with no setup (free tools), with an API key, or pay-per-call with USDC via [x402](https://www.exende.dev/docs/x402), with hard spending limits.

## Quick start

The commands below run the [published npm package](https://www.npmjs.com/package/exende-mcp). See the [installation guide](https://www.exende.dev/docs/mcp) for client configuration and a source checkout option.

### Codex

```bash
codex mcp add exende -- npx -y exende-mcp
```

### Claude Code

```bash
claude mcp add exende -- npx -y exende-mcp
```

### Claude Desktop / Cursor / Windsurf

Add to your MCP config (`claude_desktop_config.json`, `.cursor/mcp.json`, …):

```json
{
  "mcpServers": {
    "exende": {
      "command": "npx",
      "args": ["-y", "exende-mcp"]
    }
  }
}
```

To run directly from a source checkout, replace `npx -y exende-mcp` with `node /absolute/path/to/exende-mcp/src/index.js`. For a JSON configuration, set `command` to `node` and `args` to an array containing the absolute path. Free tools work without credentials.

Then ask things like:

- *"Which companies in Berlin are ramping up hiring for data engineers?"*
- *"What skills are most requested for platform engineering roles this week?"*
- *"Give me a hiring report for stripe.com."*
- *"Create a webhook URL, register it with this service and wait for the event."*
- *"Sign up on staging with a test inbox and read me the verification code."*

## Three ways to use it

| Mode | Setup | Tools |
|---|---|---|
| **Free** | none | `exende_overview`, `exende_quick_search` |
| **API key** (credits) | `EXENDE_API_KEY` from [exende.dev](https://www.exende.dev/account?mode=signup); new organizations get free trial credits | full Jobs Data API: search, job details and history, companies, hiring velocity, skills, market metrics |
| **Pay per call** (x402) | `EXENDE_WALLET_PRIVATE_KEY` of a wallet with USDC on Base | Jobs Intelligence ($0.02–$0.25) and agent tools ($0.01–$0.02); no account needed |

## Tools

**Free**

| Tool | What it does |
|---|---|
| `exende_overview` | Dataset size and freshness |
| `exende_quick_search` | Summary + top companies/roles/locations + 5 sample jobs |

**Jobs Data (API key, credits)**

| Tool | Credits |
|---|---|
| `exende_search_jobs` — free text and filters (location, country, skill, remote, dates), paginated | 1 / record |
| `exende_get_job` — description, posting date, skills | 1 |
| `exende_job_history` — how a listing changed over time | 1 / record |
| `exende_recent_changes` — latest 100 job events | 1 / record |
| `exende_get_company` | 2 |
| `exende_company_jobs` | 1 / record |
| `exende_company_hiring` — hiring velocity and daily timeline | 5 |
| `exende_list_skills` | 1 / record |
| `exende_hiring_metrics` — market-wide activity | 5 |

**Jobs Intelligence (x402, USDC on Base)**

| Tool | Price |
|---|---|
| `exende_intel_search` | $0.02 |
| `exende_intel_changes` — 7-day catalogue change for a company | $0.04 |
| `exende_intel_company` — departments and skills a company hires for | $0.05 |
| `exende_intel_skills` | $0.05 |
| `exende_intel_signals` — top companies by hiring activity score | $0.09 |
| `exende_intel_trends` | $0.09 |
| `exende_intel_report` — full structured report | $0.25 |

**Agent infrastructure (x402)**

| Tool | Price |
|---|---|
| `exende_callback_create` / `_wait` / `_events` / `_delete` — temporary public webhook receiver (10 min, 10 events) | $0.01 |
| `exende_retry_create` / `_status` / `_cancel` — durable HTTPS request with backoff and terminal callback | $0.02 (or API key) |
| `exende_resolve_url` / `exende_resolve_get` — URL, PDF, JSON or CSV to clean text/Markdown/data | $0.01 |
| `exende_inbox_create` / `_wait` / `_messages` / `_lookup` / `_delete` — private 24 h inbox with OTP and link extraction | $0.02 |
| `exende_wallet_status` — wallet address, spend and remaining budget | free |

Only the creating call is paid; waiting, reading and deleting are free.

## Spending safety (x402)

- Use a **dedicated wallet** with a small USDC balance on Base. Never use your main wallet.
- `EXENDE_MAX_PRICE_USD` (default `0.25`): any single call above this is refused.
- `EXENDE_BUDGET_USD` (default `1.00`): total spend per server session; further paid calls are refused.
- `EXENDE_EXPECTED_PAY_TO` (optional): only pay this recipient address.
- Payments are only made for exact USDC on Base (`eip155:8453`, `0x8335…2913`); any other challenge is refused.
- The wallet status distinguishes confirmed spend, reservations for concurrent calls and unconfirmed payments. An uncertain payment continues to count toward the session limit.
- The private key never leaves your machine; it only signs EIP-3009 authorizations locally.

## Configuration

| Variable | Default | |
|---|---|---|
| `EXENDE_API_KEY` | – | Jobs Data key for credit-based tools |
| `EXENDE_RETRY_API_KEY` | – | Separate Retry service key, as an alternative to paying per call |
| `EXENDE_WALLET_PRIVATE_KEY` | – | Hex private key for x402 payments |
| `EXENDE_MAX_PRICE_USD` | `0.25` | Per-call price cap |
| `EXENDE_BUDGET_USD` | `1.00` | Per-session spend cap |
| `EXENDE_EXPECTED_PAY_TO` | – | Pin the payment recipient |
| `EXENDE_TOOLSETS` | `all` | Comma list of `public`, `data`, `intel`, `agent` to expose fewer tools |
| `EXENDE_TIMEOUT_MS` | `90000` | HTTP timeout |

## Development

```bash
npm test   # crypto test vectors + end-to-end MCP test against a mock API that verifies payments
node src/index.js   # run over stdio
npx @modelcontextprotocol/inspector node src/index.js   # interactive inspector
```

Docs: [exende.dev/docs](https://www.exende.dev/docs) · Support: support@exende.dev · License: MIT
