import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const health = await (await fetch(mesh + '/healthz')).json()
  assert.deepEqual(health, { ok: true, service: 'dsh-a2a-mesh', handoffEnabled: false, agents: 1 })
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
  const initLegacy = await (await send('initialize', { protocolVersion: '2024-11-05' })).json()
  assert.equal(initLegacy.result.protocolVersion, '2024-11-05')
  assert.equal((await (await send('tools/list')).json()).result.tools.length, 5)
  assert.deepEqual(JSON.parse((await call('a2a_list_agents', null)).content[0].text), { agents: ['fixture'] })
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

test('a2a_agent_card falls back to /.well-known/agent.json on 404', async t => {
  const upstream = await listen(t, createServer((req, res) => {
    if (req.url === '/.well-known/agent.json') {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ name: 'LegacyCard' }))
    }
    res.writeHead(404)
    res.end()
  }))
  const mesh = await listen(t, createMeshServer({
    config: { legacy: { url: upstream + '/rpc' } },
    token: 'test-bridge',
  }))
  const res = await fetch(mesh + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-bridge' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'a2a_agent_card', arguments: { agent: 'legacy' } } }),
  })
  const envelope = await res.json()
  assert.equal(JSON.parse(envelope.result.content[0].text).name, 'LegacyCard')
})

test('mesh rejects unprotected remote binding and invalid peer URLs', () => {
  assert.throws(() => createMeshServer({ host: '0.0.0.0', config: {}, token: '' }), /requires/)
  assert.throws(() => createMeshServer({ config: { bad: { url: 'http://example.com' } } }), /HTTPS/)
})

test('three clients relay a briefing with metadata, list filtering, redaction, and restart persistence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-handoff-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const options = { config: {}, handoffDir: dir, token: 'test-handoff' }
  const endpoint = await listen(t, createMeshServer(options))
  const health = await (await fetch(endpoint + '/healthz')).json()
  assert.deepEqual(health, { ok: true, service: 'dsh-a2a-mesh', handoffEnabled: true, agents: 0 })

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

  const created = await codex('handoff_create', {
    title: 'Bridge relay token sk-1234567890abcdefghijklmnop',
    fromAgent: 'codex',
    targetAgent: 'agy',
    status: 'open',
    cwd: '/tmp/repo',
    branch: 'feature/relay',
    a2aTaskRef: { agent: 'go', taskId: 'task-42', contextId: 'ctx-42' },
    summary: 'Build passed',
    nextAction: 'Review',
  })
  assert.equal(created.revision, 1)
  assert.equal(created.title.includes('sk-1234567890'), false)
  assert.equal(created.a2aTaskRef.taskId, 'task-42')
  assert.equal(created.history.length, 1)

  const read = { handoffId: created.handoffId }
  const listed = await agy('handoff_list', { status: 'open', targetAgent: 'AGY', limit: 10 })
  assert.equal(listed.total, 1)
  assert.equal(listed.handoffs[0].handoffId, created.handoffId)
  assert.equal(listed.handoffs[0].summaryPreview, 'Build passed')
  assert.equal((await agy('handoff_list', null)).total, 1)

  const { revision } = await agy('handoff_resume', read)
  // Minimal update omits metadata; verify previous metadata is preserved.
  const updatedByAgy = await agy('handoff_update', {
    ...read, revision, summary: 'Review complete', nextAction: 'Verify build',
    fromAgent: 'agy', targetAgent: 'grok', status: 'in_progress',
  })
  assert.equal(updatedByAgy.revision, 2)
  assert.equal(updatedByAgy.branch, 'feature/relay')
  assert.equal(updatedByAgy.a2aTaskRef.agent, 'go')
  assert.match(await codex('handoff_update', { ...read, revision: 1, summary: 'stale', nextAction: 'fail' }), /Revision changed/)

  assert.equal((await grok('handoff_resume', read)).nextAction, 'Verify build')
  const updatedByGrok = await grok('handoff_update', {
    ...read, revision: 2, summary: 'Verified', nextAction: 'Return to Codex',
    fromAgent: 'grok', targetAgent: 'codex', status: 'done',
  })
  assert.equal(updatedByGrok.revision, 3)
  assert.equal(updatedByGrok.history.length, 3)
  assert.equal((await codex('handoff_resume', read)).nextAction, 'Return to Codex')

  const restarted = client(await listen(t, createMeshServer(options)), '2025-11-25')
  const afterRestart = await restarted('handoff_resume', read)
  assert.equal(afterRestart.revision, 3)
  assert.equal(afterRestart.status, 'done')
  assert.deepEqual(afterRestart.history.map(h => h.fromAgent), ['codex', 'agy', 'grok'])
  assert.throws(() => createMeshServer({ ...options, token: '' }), /requires/)
})
