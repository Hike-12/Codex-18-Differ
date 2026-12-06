import type { Mode } from './parser.ts'

const storageKey = 'localdiff.workspace.v1'

interface Workspace {
  before: string
  after: string
  mode: Mode
  sortKeys: boolean
  collapse: boolean
  ignoreArrayOrder: boolean
  mask: boolean
}

export function readWorkspace(): Workspace | undefined {
  try {
    const saved: Partial<Workspace> | null = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (saved && typeof saved.before === 'string' && typeof saved.after === 'string' &&
      (saved.mode === 'auto' || saved.mode === 'json' || saved.mode === 'env' || saved.mode === 'text') &&
      typeof saved.sortKeys === 'boolean' && typeof saved.collapse === 'boolean' &&
      typeof saved.ignoreArrayOrder === 'boolean' && typeof saved.mask === 'boolean') {
      return { before: saved.before, after: saved.after, mode: saved.mode,
        sortKeys: saved.sortKeys, collapse: saved.collapse, ignoreArrayOrder: saved.ignoreArrayOrder, mask: saved.mask }
    }
  } catch {
    // Storage may be blocked or contain invalid data.
  }
}

export function saveWorkspace(workspace: Workspace): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(workspace))
    return true
  } catch {
    // Avoid reopening an old payload after a larger replacement fails to save.
    try { localStorage.removeItem(storageKey) } catch { /* storage is unavailable */ }
    return false
  }
}
