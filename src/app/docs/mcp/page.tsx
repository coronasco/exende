import { CodeBlock } from "@/components/code-block";
import { DocsFrame } from "@/components/docs-frame";
import type { Metadata } from "next";
import Link from "next/link";

const title = "Use Exende with Codex, Claude or Cursor";
const description = "Connect your MCP client to Exende to search public job listings, check hiring data freshness and explore hiring signals.";
const sourceUrl = "https://github.com/coronasco/exende/tree/main/packages/exende-mcp";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "/docs/mcp" },
  openGraph: { title, description, url: "/docs/mcp" },
};

const toc = [
  { id: "get-server", label: "Install from npm" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "cursor", label: "Cursor" },
  { id: "first-call", label: "Try a free tool" },
  { id: "from-source", label: "Run from source" },
];

const setup = [
  "git clone --depth 1 https://github.com/coronasco/exende.git",
  "cd exende/packages/exende-mcp",
  "npm test",
  'node -p "require(\'node:path\').resolve(\'src/index.js\')"',
].join("\n");

const desktopConfig = JSON.stringify({
  mcpServers: {
    exende: {
      command: "npx",
      args: ["-y", "exende-mcp"],
      env: { EXENDE_TOOLSETS: "public" },
    },
  },
}, null, 2);

const section = "surface-rule mt-10 space-y-4 pt-7";
const heading = "font-display text-[1.7rem] text-white";
const detail = "max-w-prose text-sm leading-7 text-[var(--color-muted)]";

export default function McpGuide() {
  return (
    <DocsFrame currentHref="/docs/mcp" title={title}
      intro="Ask your agent which companies are hiring, where roles are open and when the data was last observed. Start with two public tools that need no account, wallet or API key."
      updatedAt="December 1, 2026" toc={toc}>
      <section id="get-server" className="space-y-4">
        <h2 className={heading}>Install from npm</h2>
        <p className={detail}>Install Node.js 24 with npm, then choose your client below. Your client runs <code>npx -y exende-mcp</code> to download and start the <a href="https://www.npmjs.com/package/exende-mcp" className="underline">Exende MCP server</a> over stdio.</p>
      </section>
      <section id="codex" className={section}>
        <h2 className={heading}>Codex</h2>
        <p className={detail}>Add Exende to the Codex CLI. Run <code>codex mcp list</code> to check that it is enabled, then open a session.</p>
        <CodeBlock language="Shell" code="codex mcp add exende --env EXENDE_TOOLSETS=public -- npx -y exende-mcp" />
      </section>
      <section id="claude" className={section}>
        <h2 className={heading}>Claude</h2>
        <p className={detail}>For Claude Code, add Exende with the command below. The user scope makes the server available from your other projects. Check it with <code>claude mcp list</code>.</p>
        <CodeBlock language="Shell" code="claude mcp add --env EXENDE_TOOLSETS=public --transport stdio --scope user exende -- npx -y exende-mcp" />
        <p className={detail}>For Claude Desktop, open Settings → Developer → Edit Config. Merge the <code>exende</code> entry below into <code>claude_desktop_config.json</code> and restart Claude.</p>
        <CodeBlock language="JSON" title="Claude Desktop" code={desktopConfig} />
      </section>
      <section id="cursor" className={section}>
        <h2 className={heading}>Cursor</h2>
        <p className={detail}>Merge this entry into your project’s <code>.cursor/mcp.json</code>. Open Cursor’s MCP settings to confirm that the Exende tools are available.</p>
        <CodeBlock language="JSON" title=".cursor/mcp.json" code={desktopConfig} />
      </section>
      <section id="first-call" className={section}>
        <h2 className={heading}>Try a free tool</h2>
        <p className={detail}>Ask “Use <code>exende_overview</code> to show the current job count and the latest observation time.” Then try “Use <code>exende_quick_search</code> to find platform engineering jobs in Berlin.” The search returns a summary and up to five sample listings.</p>
        <p className={detail}>For full job records, company hiring activity and listing history, enable the <code>data</code> toolset and supply <code>EXENDE_API_KEY</code> through your client’s private environment. <Link className="underline" href="/docs/jobs">Jobs Data guide</Link></p>
        <p className={detail}>The <code>intel</code> and <code>agent</code> toolsets add hiring reports, webhook receivers, retries and test inboxes. Paid calls use USDC on Base. The server defaults to a $0.25 per-call cap and a $1 session budget. <Link className="underline" href="/docs/x402">x402 payments guide</Link></p>
      </section>
      <section id="from-source" className={section}>
        <h2 className={heading}>Run from source</h2>
        <p className={detail}>To develop or inspect the server, clone the <a href={sourceUrl} className="underline">official repository</a> and run its offline tests. The last command prints the absolute path to the server.</p>
        <CodeBlock code={setup} language="Shell" />
        <p className={detail}>In the client command above, replace <code>npx -y exende-mcp</code> with <code>node &quot;/absolute/path/to/src/index.js&quot;</code> using the printed path. For a JSON configuration, use <code>node</code> as the command and supply the path as the only argument.</p>
      </section>
    </DocsFrame>
  );
}
