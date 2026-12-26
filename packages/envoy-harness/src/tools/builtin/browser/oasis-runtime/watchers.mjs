import { isPlainObject, resolveWorkspacePath } from './util.mjs'
import { isSensitiveSceneNode } from './redact.mjs'

const ACTIONS = new Set(['record', 'extract', 'capture', 'click', 'type', 'select', 'hover', 'press', 'upload', 'finish'])
export const MUTATING_WATCH_ACTIONS = new Set(['click', 'type', 'select', 'hover', 'press', 'upload', 'capture'])

export function validateTarget(target, label = 'target') {
  if (typeof target === 'string') {
    if (!target.trim() || target.length > 1000) throw new Error(`${label} must be a non-empty string`)
    return target
  }
  if (!isPlainObject(target)) throw new Error(`${label} must be a string or matcher object`)
  const allowed = new Set(['kind', 'name', 'text', 'role', 'visible', 'disabled', 'checked', 'selector'])
  for (const [key, value] of Object.entries(target)) {
    if (!allowed.has(key)) throw new Error(`${label}: unknown field ${key}`)
    if (['visible', 'disabled', 'checked'].includes(key)) {
      if (typeof value !== 'boolean') throw new Error(`${label}.${key} must be boolean`)
    } else if (key === 'kind' && Array.isArray(value)) {
      if (!value.length || value.some(v => typeof v !== 'string')) throw new Error(`${label}.kind is invalid`)
    } else if (typeof value !== 'string' || value.length > 1000) {
      throw new Error(`${label}.${key} must be a string`)
    }
  }
  if (Object.keys(target).length === 0) throw new Error(`${label} must not be empty`)
  return target
}

export async function prepareWatchers(watchers, { cwd, allowOutside = false } = {}) {
  if (!Array.isArray(watchers) || watchers.length > 20) throw new Error('watchers must be an array of at most 20 rules')
  const ids = new Set()
  const out = []
  for (let i = 0; i < watchers.length; i++) {
    const w = watchers[i]
    if (!isPlainObject(w)) throw new Error(`watchers[${i}] must be an object`)
    for (const key of Object.keys(w)) {
      if (!['id', 'target', 'frame', 'on', 'do', 'maxRuns', 'immediate', 'lifetime'].includes(key)) {
        throw new Error(`watchers[${i}]: unknown field ${key}`)
      }
    }
    const id = w.id === undefined ? `watch-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}` : String(w.id)
    if (!/^[A-Za-z0-9._:-]{1,80}$/u.test(id)) throw new Error(`watchers[${i}]: invalid id`)
    if (ids.has(id)) throw new Error(`duplicate watcher id: ${id}`)
    ids.add(id)
    const on = w.on ?? 'appear'
    if (!['appear', 'change', 'disappear', 'ready', 'changed'].includes(on)) throw new Error(`watchers[${i}]: invalid on`)
    if (on === 'ready' || on === 'changed') {
      if (w.target !== undefined) throw new Error(`watchers[${i}]: ${on} watchers do not take a target`)
    } else validateTarget(w.target, `watchers[${i}].target`)
    if (w.frame !== undefined && typeof w.frame !== 'string' && !Number.isInteger(w.frame)) {
      throw new Error(`watchers[${i}].frame must be a frame name or index`)
    }
    const action = w.do ?? { action: 'record' }
    if (!isPlainObject(action) || !ACTIONS.has(action.action)) throw new Error(`watchers[${i}].do has an unsupported action`)
    for (const key of Object.keys(action)) {
      if (!['action', 'within', 'text', 'value', 'key', 'files', 'path'].includes(key)) throw new Error(`watchers[${i}].do: unknown field ${key}`)
    }
    const prepared = { ...action }
    if (action.within !== undefined) validateTarget(action.within, `watchers[${i}].do.within`)
    if (on === 'disappear' && !['record', 'finish'].includes(action.action)) {
      throw new Error(`watchers[${i}]: disappear watchers support record or finish`)
    }
    if ((on === 'ready' || on === 'changed') && !['record', 'finish', 'capture'].includes(action.action) && action.within === undefined) {
      throw new Error(`watchers[${i}]: ready action requires do.within`)
    }
    if (action.action === 'type' && typeof action.text !== 'string') throw new Error('type watcher requires do.text')
    if (action.action === 'select' && typeof action.value !== 'string' && typeof action.value !== 'number') throw new Error('select watcher requires do.value')
    if (action.action === 'press' && typeof action.key !== 'string') throw new Error('press watcher requires do.key')
    if (action.action === 'upload') {
      if (!Array.isArray(action.files) || !action.files.length) throw new Error('upload watcher requires do.files')
      prepared.files = []
      for (const file of action.files) {
        prepared.files.push(await resolveWorkspacePath(String(file), cwd, { allowOutside, mustExist: true, label: 'watcher upload' }))
      }
    }
    if (action.action === 'capture' && action.path !== undefined) {
      prepared.path = await resolveWorkspacePath(String(action.path), cwd, { allowOutside, label: 'watcher capture path' })
    }
    const mutating = MUTATING_WATCH_ACTIONS.has(action.action)
    const maxRuns = w.maxRuns ?? (mutating ? 1 : 20)
    if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100) throw new Error('maxRuns must be an integer from 1 to 100')
    const lifetime = w.lifetime ?? 'session'
    if (!['page', 'session'].includes(lifetime)) throw new Error('watcher lifetime must be page or session')
    out.push({
      id,
      ...(w.target === undefined ? {} : { target: w.target }),
      ...(w.frame === undefined ? {} : { frame: w.frame }),
      on,
      do: prepared,
      maxRuns,
      immediate: w.immediate ?? true,
      lifetime,
    })
  }
  return out
}

export function serializeElement(element) {
  if (!element) return null
  const sensitive = isSensitiveSceneNode({
    name: element.name,
    state: { inputType: element.inputType, placeholder: element.placeholder },
  })
  const out = {
    handle: element.handle,
    sourceId: element.sourceId,
    kind: element.kind,
    name: element.name,
    text: sensitive ? '[redacted]' : element.text,
    visible: element.visible,
    revision: element.revision,
  }
  for (const key of ['visibility', 'disabled', 'checked', 'selected', 'expanded', 'open', 'required', 'readonly', 'rect']) {
    if (element[key] !== undefined) out[key] = element[key]
  }
  if (!sensitive) {
    for (const key of ['value', 'placeholder', 'href']) {
      if (element[key] !== undefined) out[key] = element[key]
    }
  }
  return out
}
