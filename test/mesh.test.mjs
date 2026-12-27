import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createMeshServer } from '../lib/mesh.mjs'

async function listen(t, server) {
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

test('remote MCP client discovers and controls a peer-owned A2A task', async t => {
  const calls = []
  const upstream = await listen(t, createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/.well-known/agent-card.json') {
      calls.push([req.url, req.headers.authorization])
      return res.end(JSON.stringify({ protocolVersion: '0.3.0', name: 'Fixture' }))
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { method, id, params } = JSON.parse(Buffer.concat(chunks))
    calls.push([method, params, req.headers.authorization])
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {
      kind: 'task', id: 'remote-task', contextId: 'remote-context',
      status: { state: method === 'tasks/cancel' ? 'canceled' : 'working' },
    } }))
  }))
  const mesh = await listen(t, createMeshServer({
    config: { fixture: { url: upstream + '/rpc', tokenEnv: 'FIXTURE' } },
    env: { FIXTURE: 'test-peer' }, token: 'test-bridge',
  }))
  const send = (method, params, headers = {}, id = 1) => fetch(mesh + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-bridge', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const call = async (name, args) => (await (await send('tools/call', { name, arguments: args })).json()).result
  assert.equal((await send('tools/list', {}, { authorization: '' })).status, 401)
  assert.equal((await send('tools/list', {}, { origin: 'https://example.com' })).status, 403)
  const init = await (await send('initialize', { protocolVersion: '2025-11-25' })).json()
  assert.equal(init.result.protocolVersion, '2025-11-25')
  assert.equal((await (await send('tools/list')).json()).result.tools.length, 5)
  assert.equal((await call('a2a_send', { agent: 'fixture', text: 'hello', url: upstream })).isError, true)
  const read = async (name, args) => JSON.parse((await call(name, { agent: 'fixture', ...args })).content[0].text)
  assert.equal((await read('a2a_agent_card')).name, 'Fixture')
  const task = await read('a2a_send', { text: 'hello', messageId: 'stable-id' })
  assert.equal((await read('a2a_task_get', { taskId: task.id })).status.state, 'working')
  assert.equal((await read('a2a_task_cancel', { taskId: task.id })).status.state, 'canceled')
  assert.deepEqual(calls, [
    ['/.well-known/agent-card.json', undefined],
    ['message/send', { message: { kind: 'message', messageId: 'stable-id', role: 'user',
      parts: [{ kind: 'text', text: 'hello' }] }, configuration: { blocking: false } }, 'Bearer test-peer'],
    ['tasks/get', { id: 'remote-task' }, 'Bearer test-peer'],
    ['tasks/cancel', { id: 'remote-task' }, 'Bearer test-peer'],
  ])
})

test('mesh rejects unprotected remote binding and invalid peer URLs', () => {
  assert.throws(() => createMeshServer({ host: '0.0.0.0', config: {}, token: '' }), /requires/)
  assert.throws(() => createMeshServer({ config: { bad: { url: 'http://example.com' } } }), /HTTPS/)
})

test('three clients relay a briefing and a restarted bridge preserves it', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'mesh-handoff-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const options = { config: {}, env: { A2A_HANDOFF_DIR: dir }, token: 'test-handoff' }
  const endpoint = await listen(t, createMeshServer(options))
  const client = (url, version) => async (name, args) => {
    const response = await fetch(url + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-handoff',
        'MCP-Protocol-Version': version },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const { result } = await response.json()
    return result.isError ? result.content[0].text : JSON.parse(result.content[0].text)
  }
  const codex = client(endpoint, '2025-11-25')
  const agy = client(endpoint, '2025-06-18')
  const grok = client(endpoint, '2025-03-26')
  const { handoffId } = await codex('handoff_create', { summary: 'Build passed', nextAction: 'Review' })
  const read = { handoffId }
  const { revision } = await agy('handoff_resume', read)
  const change = { ...read, revision, summary: 'Review complete', nextAction: 'Verify build' }
  assert.equal((await agy('handoff_update', change)).revision, 2)
  assert.match(await codex('handoff_update', change), /Revision changed/)
  assert.equal((await grok('handoff_resume', read)).nextAction, 'Verify build')
  assert.equal((await grok('handoff_update', { ...change, revision: 2, nextAction: 'Return to Codex' })).revision, 3)
  assert.equal((await codex('handoff_resume', read)).nextAction, 'Return to Codex')
  const restarted = client(await listen(t, createMeshServer(options)), '2025-11-25')
  assert.equal((await restarted('handoff_resume', read)).revision, 3)
  assert.throws(() => createMeshServer({ ...options, token: '' }), /requires/)
})
