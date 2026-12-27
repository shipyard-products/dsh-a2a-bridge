import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from './security.mjs'

const HANDOFF_STATUSES = ['open', 'in_progress', 'blocked', 'done']
const MAX_SUMMARY = 8192
const MAX_NEXT_ACTION = 2048
const MAX_SHORT_FIELD = 256
const MAX_PATH_FIELD = 512
const MAX_HISTORY = 20
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const text = { type: 'string' }
const briefing = { summary: text, nextAction: text }
const a2aTaskRefSchema = {
  type: 'object',
  properties: {
    agent: text,
    taskId: text,
    contextId: text,
  },
  required: ['agent', 'taskId'],
  additionalProperties: false,
}
const metadataProperties = {
  title: text,
  fromAgent: text,
  targetAgent: text,
  status: { type: 'string', enum: HANDOFF_STATUSES },
  cwd: text,
  branch: text,
  a2aTaskRef: a2aTaskRefSchema,
}

export const handoffOperations = {
  handoff_create: [
    'Start a shared handoff with a summary, next step, and optional relay metadata.',
    { ...briefing, ...metadataProperties },
    Object.keys(briefing),
  ],
  handoff_list: [
    'List shared handoffs ordered by most recent update.',
    {
      status: { type: 'string', enum: HANDOFF_STATUSES },
      targetAgent: text,
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    [],
  ],
  handoff_resume: [
    'Read a shared handoff by ID.',
    { handoffId: text },
    ['handoffId'],
  ],
  handoff_update: [
    'Replace a briefing using the revision from handoff_resume, preserving omitted metadata.',
    {
      ...briefing,
      ...metadataProperties,
      handoffId: text,
      revision: { type: 'integer', minimum: 1 },
    },
    ['handoffId', 'revision', ...Object.keys(briefing)],
  ],
}

function cleanString(value, maxLength, label) {
  if (typeof value !== 'string') throw new Error(`Invalid ${label}`)
  if (value.length > maxLength) throw new Error(`${label} exceeds length limit (${maxLength})`)
  return redactSecrets(value)
}

function sanitizeTaskRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return undefined
  const out = {
    agent: cleanString(ref.agent, MAX_SHORT_FIELD, 'a2aTaskRef.agent'),
    taskId: cleanString(ref.taskId, MAX_SHORT_FIELD, 'a2aTaskRef.taskId'),
  }
  if (ref.contextId !== undefined) {
    out.contextId = cleanString(ref.contextId, MAX_SHORT_FIELD, 'a2aTaskRef.contextId')
  }
  return out
}

function listHandoffs(directory, args = {}) {
  let entries
  try {
    entries = readdirSync(directory)
  } catch {
    throw new Error('Handoff store unavailable')
  }
  const records = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const id = entry.slice(0, -5)
    if (!UUID_PATTERN.test(id)) continue
    try {
      const parsed = JSON.parse(readFileSync(join(directory, entry), 'utf8'))
      if (parsed && typeof parsed === 'object' && typeof parsed.handoffId === 'string' && typeof parsed.summary === 'string') {
        records.push(parsed)
      }
    } catch {
      // Skip unreadable or partially replaced record files.
    }
  }
  const targetFilter = args.targetAgent ? args.targetAgent.trim().toLowerCase() : null
  const filtered = records.filter(rec => {
    const status = rec.status ?? 'open'
    if (args.status && status !== args.status) return false
    if (targetFilter && String(rec.targetAgent ?? '').toLowerCase() !== targetFilter) return false
    return true
  })
  filtered.sort((a, b) => {
    const byTime = String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
    return byTime !== 0 ? byTime : String(a.handoffId).localeCompare(String(b.handoffId))
  })
  const limit = args.limit ?? 20
  return {
    total: filtered.length,
    handoffs: filtered.slice(0, limit).map(rec => ({
      handoffId: rec.handoffId,
      revision: rec.revision,
      status: rec.status ?? 'open',
      ...(rec.title ? { title: rec.title } : {}),
      ...(rec.fromAgent ? { fromAgent: rec.fromAgent } : {}),
      ...(rec.targetAgent ? { targetAgent: rec.targetAgent } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.branch ? { branch: rec.branch } : {}),
      ...(rec.a2aTaskRef ? { a2aTaskRef: rec.a2aTaskRef } : {}),
      summaryPreview: rec.summary.slice(0, 200),
      nextAction: rec.nextAction,
      updatedAt: rec.updatedAt,
    })),
  }
}

export function createHandoffStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return (name, args = {}) => {
    if (name === 'handoff_list') return listHandoffs(directory, args)

    const id = name === 'handoff_create' ? randomUUID() : args.handoffId
    if (!UUID_PATTERN.test(id)) throw new Error('Invalid handoff ID')
    const path = join(directory, id + '.json')
    let previous
    if (name !== 'handoff_create') {
      try {
        previous = JSON.parse(readFileSync(path, 'utf8'))
      } catch (error) {
        throw new Error(error.code === 'ENOENT' ? 'Handoff not found' : 'Handoff store unavailable')
      }
      if (name === 'handoff_resume') return previous
      if (args.revision !== previous.revision) throw new Error('Revision changed; resume before updating')
    }

    const summary = cleanString(args.summary, MAX_SUMMARY, 'summary')
    const nextAction = cleanString(args.nextAction, MAX_NEXT_ACTION, 'nextAction')
    const title = args.title !== undefined
      ? cleanString(args.title, MAX_SHORT_FIELD, 'title')
      : previous?.title
    const fromAgent = args.fromAgent !== undefined
      ? cleanString(args.fromAgent, MAX_SHORT_FIELD, 'fromAgent')
      : previous?.fromAgent
    const targetAgent = args.targetAgent !== undefined
      ? cleanString(args.targetAgent, MAX_SHORT_FIELD, 'targetAgent')
      : previous?.targetAgent
    const status = args.status ?? previous?.status ?? 'open'
    const cwd = args.cwd !== undefined
      ? cleanString(args.cwd, MAX_PATH_FIELD, 'cwd')
      : previous?.cwd
    const branch = args.branch !== undefined
      ? cleanString(args.branch, MAX_SHORT_FIELD, 'branch')
      : previous?.branch
    const a2aTaskRef = args.a2aTaskRef !== undefined
      ? sanitizeTaskRef(args.a2aTaskRef)
      : previous?.a2aTaskRef

    const now = new Date().toISOString()
    const revision = (previous?.revision ?? 0) + 1
    const hop = {
      revision,
      ...(fromAgent ? { fromAgent } : {}),
      ...(targetAgent ? { targetAgent } : {}),
      status,
      updatedAt: now,
    }
    const priorHistory = Array.isArray(previous?.history) ? previous.history : []
    const history = [...priorHistory, hop].slice(-MAX_HISTORY)

    const result = {
      handoffId: id,
      revision,
      status,
      ...(title ? { title } : {}),
      ...(fromAgent ? { fromAgent } : {}),
      ...(targetAgent ? { targetAgent } : {}),
      ...(cwd ? { cwd } : {}),
      ...(branch ? { branch } : {}),
      ...(a2aTaskRef ? { a2aTaskRef } : {}),
      summary,
      nextAction,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      history,
    }

    const temp = join(directory, randomUUID() + '.tmp')
    try {
      writeFileSync(temp, JSON.stringify(result), { flag: 'wx', mode: 0o600 })
      renameSync(temp, path)
    } catch {
      try { unlinkSync(temp) } catch { /* temporary file may not exist */ }
      throw new Error('Handoff store unavailable')
    }
    return result
  }
}
