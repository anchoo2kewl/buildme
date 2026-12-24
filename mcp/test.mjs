import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const modern = '2026-07-28'
const writes = []
const temp = mkdtempSync(join(tmpdir(), 'buildme-mcp-'))
let metadata = ''
let api, server, port

before(async () => {
  api = http.createServer((req, res) => {
    if (req.headers.authorization !== 'ApiKey test-key') return res.writeHead(401).end('{}')
    if (req.method !== 'GET') {
      let body = ''
      req.on('data', part => { body += part }).on('end', () => writes.push(JSON.parse(body)))
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url.endsWith('/me') ? { id: 1, name: 'Test' } : { id: 7, name: 'p', metadata }))
  }).listen(0, '127.0.0.1')
  await once(api, 'listening')
  const free = net.createServer().listen(0, '127.0.0.1')
  await once(free, 'listening')
  port = free.address().port
  await new Promise(done => free.close(done))
  server = spawn(process.execPath, ['dist/index.js'], {
    env: { ...process.env, PORT: port, TMPDIR: temp, BUILDME_API_URL: `http://127.0.0.1:${api.address().port}` },
  })
  await Promise.race([once(server.stdout, 'data'),
    once(server, 'exit').then(() => { throw Error('The server stopped') })])
})
after(() => { server.kill(); api.close(); rmSync(temp, { recursive: true, force: true }) })

async function send(method, params, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { 'X-API-Key': 'test-key', 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  assert.equal(res.headers.get('mcp-session-id'), null)
  const text = await res.text()
  return JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text)
}
const stateless = (method, params = {}, client = { name: 'test', version: '1' }) => send(method, {
  ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': modern,
    'io.modelcontextprotocol/clientInfo': client, 'io.modelcontextprotocol/clientCapabilities': {} },
}, { 'MCP-Protocol-Version': modern, 'Mcp-Method': method, ...(params.name && { 'Mcp-Name': params.name }) })

test('serves stateless requests', async () => {
  assert.ok((await stateless('server/discover')).result.supportedVersions.includes(modern))
  assert.equal((await stateless('tools/list')).result.tools.length, 20)
  const { result } = await stateless('tools/call', { name: 'get_me', arguments: {} })
  assert.match(result.content[0].text, /Test/)
})

test('serves clients that use initialize', async () => {
  const { result } = await send('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'old', version: '1' } })
  assert.equal(result.protocolVersion, '2025-06-18')
  assert.equal((await send('tools/list')).result.tools.length, 20)
})

test('survives a malformed client name and invalid arguments', async () => {
  await stateless('tools/list', {}, { name: 123, version: '1' })
  const call = await stateless('tools/call', { name: 'get_project', arguments: { project_id: '7' } }, { name: '工具\n', version: '1' })
  assert.ok(!call.result.isError)
  const { result, error } = await stateless('tools/call', { name: 'get_project', arguments: {} })
  assert.ok(error || result.isError)
  assert.equal((await stateless('tools/list')).result.tools.length, 20)
})

test('does not overwrite project metadata that it cannot read', async () => {
  for (metadata of ['{broken', '[]', '{"custom_headers":[]}', '{"custom_headers":{"uat":{"Authorization":123}}}']) {
  const { result } = await stateless('tools/call', { name: 'update_project_headers',
    arguments: { project_id: '7', env: 'staging', headers: { a: 'b' } } })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not readable/)
  }
  assert.deepEqual(writes, [])
})

test('changes the headers of one environment only', async () => {
  metadata = '{"mcp_url":"https://mcp.example","custom_headers":{"uat":{"X-Key":"1"},"staging":{"old":"2"}}}'
  for (const headers of [{ a: 'b' }, {}]) {
    const { result } = await stateless('tools/call', { name: 'update_project_headers',
      arguments: { project_id: '7', env: 'staging', headers } })
    assert.ok(!result.isError)
  }
  const saved = writes.splice(0).map(body => JSON.parse(body.metadata))
  assert.deepEqual(saved, [
    { mcp_url: 'https://mcp.example', custom_headers: { uat: { 'X-Key': '1' }, staging: { a: 'b' } } },
    { mcp_url: 'https://mcp.example', custom_headers: { uat: { 'X-Key': '1' } } },
  ])
})
