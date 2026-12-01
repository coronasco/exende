import { spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = dirname(fileURLToPath(import.meta.url))
const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'exende-mcp-registry')
const keyFile = join(config, 'ed25519.jwk')

function signingKey() {
  mkdirSync(config, { recursive: true, mode: 0o700 })
  if (!lstatSync(keyFile, { throwIfNoEntry: false })) {
    const temporary = mkdtempSync(join(config, '.key-'))
    try {
      const { privateKey } = generateKeyPairSync('ed25519')
      const candidate = join(temporary, 'key')
      writeFileSync(candidate, JSON.stringify(privateKey.export({ format: 'jwk' })), { mode: 0o600 })
      try {
        linkSync(candidate, keyFile)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }
  const stat = lstatSync(keyFile)
  if (!stat.isFile() || (stat.mode & 0o077)) throw Error('Expected a private signing key file with permissions 0600.')
  try {
    const key = createPrivateKey({ key: JSON.parse(readFileSync(keyFile, 'utf8')), format: 'jwk' })
    if (key.asymmetricKeyType === 'ed25519') return key
  } catch {
    // Keep diagnostic output free of private key material.
  }
  throw Error('Could not load the Ed25519 signing key. Check your private key backup.')
}

function publisher(args, env = process.env) {
  const result = spawnSync('mcp-publisher', args, { cwd: project, env, stdio: 'inherit' })
  if (result.error?.code === 'ENOENT') throw Error('Install the official CLI with brew install mcp-publisher.')
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(`mcp-publisher ${args[0]} failed.`)
}

async function main() {
  const [mode = '--proof', ...extra] = process.argv.slice(2)
  if (extra.length || !['--proof', '--publish'].includes(mode)) throw Error('Use --proof or --publish.')
  if (mode === '--publish') {
    const { name, version } = JSON.parse(readFileSync(join(project, 'server.json'), 'utf8'))
    const endpoint = `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) })
    if (response.ok) {
      const result = await response.json()
      if (result.server?.name !== name || result.server?.version !== version) throw Error('Unexpected registry response.')
      console.log(`${name}@${version} is already listed.`)
      return
    }
    if (response.status !== 404) throw Error(`MCP Registry returned HTTP ${response.status}.`)
    publisher(['validate', 'server.json'])
  }

  const key = signingKey()
  const publicBytes = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url')
  console.log('Cloudflare > exende.dev > DNS > Records > Add record')
  console.log('Type: TXT    Name: @    TTL: Auto')
  console.log(`v=MCPv1; k=ed25519; p=${publicBytes.toString('base64')}`)
  if (mode === '--proof') {
    console.log('After saving the TXT record, run: node publish-registry.mjs --publish')
    return
  }

  const seed = Buffer.from(key.export({ format: 'jwk' }).d, 'base64url')
  publisher(['login', 'dns', '--domain', 'exende.dev'], { ...process.env, MCP_PRIVATE_KEY: seed.toString('hex') })
  publisher(['publish'])
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
