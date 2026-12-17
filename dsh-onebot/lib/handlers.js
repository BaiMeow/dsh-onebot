/**
 * Hot-reloading loader for workspace message handlers.
 *
 * Every non-underscore `.mjs` file in the handlers directory is imported as an
 * ES module. A file may default-export one handler, an array of handlers, or
 * export a named `handlers` array. Handlers are re-evaluated when their file
 * content changes, so code written by a DSH session takes effect on the next
 * incoming message without restarting the plugin.
 */

import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Convert an unknown thrown value into a JSON-friendly error record.
 * @param {unknown} error thrown value.
 * @param {{ fullStack?: boolean }} options include a bounded stack when true.
 */
export function serializeError(error, { fullStack = false } = {}) {
  if (error === null || typeof error !== 'object') {
    return { name: 'Error', message: String(error) }
  }
  const record = {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error),
  }
  if (fullStack && typeof error.stack === 'string') {
    record.stack = error.stack.length > 4000 ? `${error.stack.slice(0, 4000)}\n…` : error.stack
  }
  return record
}

function moduleDisposer(mod) {
  if (mod !== null && typeof mod === 'object') {
    if (typeof mod.dispose === 'function') return mod.dispose
    if (typeof mod.onUnload === 'function') return mod.onUnload
  }
  return undefined
}

export class HandlerEngine {
  /**
   * @param {{ handlersDir: string, logger: { info: Function, warn: Function, error: Function } }} options engine options.
   */
  constructor({ handlersDir, logger }) {
    this.handlersDir = handlersDir
    this.logger = logger
    this.loading = undefined
    this.generation = 0
    this.cache = new Map()
    this.handlers = []
    this.errors = []
    this.files = []
    this.loadedAt = 0
  }

  /**
   * Scan, reload changed files, and return the current handler snapshot.
   * Concurrent callers share one scan.
   * @returns {Promise<{handlers: any[], errors: any[], files: string[], loadedAt: number}>}
   */
  async load() {
    if (this.loading === undefined) {
      this.loading = this.refresh().finally(() => { this.loading = undefined })
    }
    return this.loading
  }

  async refresh() {
    let entries
    try {
      entries = await readdir(this.handlersDir, { withFileTypes: true })
    } catch (error) {
      const missing = error?.code === 'ENOENT'
      if (!missing) this.logger.warn(`[onebot] cannot read handlers directory "${this.handlersDir}": ${error.message}`)
      await this.disposeAllCached()
      this.handlers = []
      this.errors = missing ? [] : [{ file: this.handlersDir, message: `cannot read handlers directory: ${error.message}`, stack: error?.stack }]
      this.files = []
      this.loadedAt = Date.now()
      return this.snapshot()
    }

    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort()
    const seen = new Set()
    const handlers = []
    const errors = []
    const files = []

    for (const name of names) {
      const file = path.join(this.handlersDir, name)
      seen.add(file)
      files.push(file)
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        await this.removeCached(file)
        errors.push({ file, message: `cannot read handler file: ${error.message}`, stack: error?.stack })
        continue
      }
      const hash = createHash('sha256').update(text).digest('hex').slice(0, 16)
      const cached = this.cache.get(file)
      if (cached !== undefined && cached.hash === hash) {
        handlers.push(...cached.handlers)
        errors.push(...cached.errors)
        continue
      }
      await this.removeCached(file)
      const next = await this.importFile(file, hash)
      this.cache.set(file, next)
      handlers.push(...next.handlers)
      errors.push(...next.errors)
    }

    for (const file of [...this.cache.keys()]) {
      if (!seen.has(file)) await this.removeCached(file)
    }

    this.handlers = handlers
    this.errors = errors
    this.files = files
    this.loadedAt = Date.now()
    return this.snapshot()
  }

  async importFile(file, hash) {
    this.generation += 1
    const url = `${pathToFileURL(file).href}?onebot=${hash}-${this.generation}`
    let mod
    try {
      mod = await import(url)
    } catch (error) {
      return {
        hash,
        handlers: [],
        errors: [{ file, message: error?.message ?? String(error), stack: error?.stack }],
        dispose: undefined,
      }
    }

    let exported = mod.default
    if (exported === undefined) exported = mod.handlers
    if (exported === undefined) exported = mod.handler
    const candidates = Array.isArray(exported) ? exported : exported === undefined ? [] : [exported]
    const handlers = []
    const errors = []
    const dispose = moduleDisposer(mod)

    if (candidates.length === 0) {
      errors.push({
        file,
        message: 'handler module must default-export a handler object or array, or export "handlers"',
      })
      return { hash, handlers, errors, dispose }
    }

    candidates.forEach((candidate, index) => {
      const base = `${path.basename(file, '.mjs')}#${index + 1}`
      if (candidate === null || typeof candidate !== 'object') {
        errors.push({ file, message: `handler ${base} must be an object` })
        return
      }
      if (typeof candidate.handle !== 'function') {
        errors.push({ file, message: `handler ${base} has no handle() function` })
        return
      }
      if (candidate.match !== undefined && typeof candidate.match !== 'function') {
        errors.push({ file, message: `handler ${base} match must be a function when present` })
        return
      }
      const name = typeof candidate.name === 'string' && candidate.name.trim() !== '' ? candidate.name.trim() : base
      handlers.push({
        name,
        description: typeof candidate.description === 'string' ? candidate.description : '',
        file,
        match: candidate.match,
        handle: candidate.handle,
      })
    })
    return { hash, handlers, errors, dispose }
  }

  async callDispose(cached, file) {
    if (typeof cached?.dispose !== 'function') return
    try {
      await cached.dispose()
    } catch (error) {
      this.logger.warn(`[onebot] dispose hook for "${file}" failed: ${error?.message ?? error}`)
    }
  }

  async removeCached(file) {
    const cached = this.cache.get(file)
    if (cached === undefined) return
    this.cache.delete(file)
    await this.callDispose(cached, file)
  }

  async disposeAllCached() {
    const files = [...this.cache.keys()]
    for (const file of files) await this.removeCached(file)
  }

  /** Release watcher-free loader resources and run optional module dispose hooks. */
  async dispose() {
    await this.disposeAllCached()
  }

  snapshot() {
    return {
      handlers: [...this.handlers],
      errors: [...this.errors],
      files: [...this.files],
      loadedAt: this.loadedAt,
    }
  }

  /** Bounded metadata for model-facing prompt context. */
  describe() {
    return this.handlers.map((handler) => ({
      name: handler.name,
      description: handler.description,
      file: handler.file,
    }))
  }

  /** Bounded status for the local health endpoint. */
  summary() {
    return {
      files: this.files.length,
      handlers: this.handlers.map((handler) => ({
        name: handler.name,
        description: handler.description,
        file: path.basename(handler.file),
      })),
      errors: this.errors.map((error) => ({
        file: path.basename(error.file),
        message: error.message,
      })),
      loadedAt: this.loadedAt,
    }
  }
}
