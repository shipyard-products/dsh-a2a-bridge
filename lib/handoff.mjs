import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSecrets } from './security.mjs'

const text = { type: 'string' }
const briefing = { summary: text, nextAction: text }
export const handoffOperations = {
  handoff_create: ['Start a shared handoff with a summary and next step.', briefing, Object.keys(briefing)],
  handoff_resume: ['Read a shared handoff by ID.', { handoffId: text }, ['handoffId']],
  handoff_update: ['Replace a briefing using the revision from handoff_resume.', {
    ...briefing, handoffId: text, revision: { type: 'integer', minimum: 1 },
  }, ['handoffId', 'revision', ...Object.keys(briefing)]],
}

export function createHandoffStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return (name, args) => {
    const id = name === 'handoff_create' ? randomUUID() : args.handoffId
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid handoff ID')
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
    if (args.summary.length > 8192 || args.nextAction.length > 2048) throw new Error('Briefing exceeds length limits')
    const result = {
      handoffId: id, revision: (previous?.revision ?? 0) + 1,
      summary: redactSecrets(args.summary), nextAction: redactSecrets(args.nextAction),
      updatedAt: new Date().toISOString(),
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
